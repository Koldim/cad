/**
 * MIDAS 2.0 private balance WS — W0/W1/W2 (Bybit+OKX+Gate).
 * BingX stays REST. Live REST for WS venues = safety snapshot when fresh.
 */
import { createHmac } from "node:crypto";
import { RedisKeys, type ExchangeBalances, type ExchangeId } from "@cad/shared";
import type { Redis } from "ioredis";
import WebSocket from "ws";
import type { Creds } from "./credentials.js";
import { enrichBalances, type RawBalance } from "./enrich.js";
import { fetchLiveBalances } from "./live.js";

const BYBIT_WS = "wss://stream.bybit.com/v5/private";
const OKX_WS = "wss://ws.okx.com:8443/ws/v5/private";
const GATE_WS = "wss://api.gateio.ws/ws/v4/";
const DIFF_MS = 60_000;
const WRITE_DEBOUNCE_MS = 400;
const REENRICH_MS = 2_000;
const PING_MS = 20_000;
const RECONNECT_MS = 5_000;
/** Consider WS fresh if we wrote within this window. */
const FRESH_MS = 90_000;

export const WS_CORE_VENUES: ExchangeId[] = ["bybit", "okx", "gate"];

export type VenueWsStatus = {
  connected: boolean;
  last_msg_at: number | null;
  last_write_at: number | null;
  last_diff_usdt: number | null;
  last_error: string | null;
  source: "ws" | "ws_shadow" | "rest_safety" | null;
};

export type WsShadowStatus = {
  enabled: boolean;
  live: boolean;
  bybit: VenueWsStatus;
  okx: VenueWsStatus;
  gate: VenueWsStatus;
};

type RatesFn = () => Promise<Record<string, number>>;

function shadowKey(ex: ExchangeId): string {
  return `balances:ws:${ex}`;
}

function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

function hmacSha512Hex(secret: string, payload: string): string {
  return createHmac("sha512", secret).update(payload).digest("hex");
}

function mergeRaw(map: Map<string, RawBalance>, rows: RawBalance[]): void {
  for (const r of rows) {
    const asset = r.asset.toUpperCase();
    if (!asset) continue;
    if (r.free + r.locked <= 0) {
      map.delete(asset);
      continue;
    }
    map.set(asset, { asset, free: r.free, locked: r.locked });
  }
}

function replaceRaw(map: Map<string, RawBalance>, rows: RawBalance[]): void {
  map.clear();
  mergeRaw(map, rows);
}

async function writeBalances(params: {
  redis: Redis;
  exchange: ExchangeId;
  raw: Map<string, RawBalance>;
  rates: Record<string, number>;
  dustUsdt: number;
  status: VenueWsStatus;
  liveWrite: boolean;
  tag: "ws" | "ws_shadow" | "rest_safety";
}): Promise<ExchangeBalances> {
  const enriched = enrichBalances(
    params.exchange,
    [...params.raw.values()],
    params.rates,
    { dustUsdt: params.dustUsdt, mode: "live", staleMs: 60_000 },
  );
  (enriched as ExchangeBalances & { source?: string }).source = params.tag;
  const body = JSON.stringify(enriched);
  await params.redis.set(shadowKey(params.exchange), body);
  if (params.liveWrite) {
    await params.redis.set(RedisKeys.balances(params.exchange), body);
  }
  params.status.last_write_at = Date.now();
  params.status.source = params.tag;
  return enriched;
}

async function logEq(
  exchange: ExchangeId,
  shadow: ExchangeBalances,
  status: VenueWsStatus,
): Promise<void> {
  status.last_diff_usdt = 0;
  console.log(
    `[balance-ws] eq ${exchange}=$${shadow.equity_usdt.toFixed(2)} src=${(shadow as { source?: string }).source ?? "?"}`,
  );
}

function scheduleReconnect(label: string, fn: () => void): void {
  console.warn(`[balance-ws] ${label} reconnect in ${RECONNECT_MS}ms`);
  setTimeout(fn, RECONNECT_MS);
}

type VenueCtl = {
  raw: Map<string, RawBalance>;
  status: VenueWsStatus;
  flush: (tag?: "ws" | "ws_shadow" | "rest_safety") => void;
  publishNow: () => Promise<ExchangeBalances | null>;
  applyRestSeed: (rows: RawBalance[]) => Promise<ExchangeBalances | null>;
  stop: () => void;
};

function startBybit(params: {
  creds: Creds;
  redis: Redis;
  getRates: RatesFn;
  dustUsdt: number;
  liveWrite: boolean;
  status: VenueWsStatus;
}): VenueCtl {
  const { creds, redis, getRates, dustUsdt, liveWrite, status } = params;
  const rawMap = new Map<string, RawBalance>();
  let ws: WebSocket | null = null;
  let stopped = false;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reenrichTimer: ReturnType<typeof setInterval> | null = null;
  let diffTimer: ReturnType<typeof setInterval> | null = null;

  const doWrite = async (tag: "ws" | "ws_shadow" | "rest_safety") => {
    const rates = await getRates();
    return writeBalances({
      redis,
      exchange: "bybit",
      raw: rawMap,
      rates,
      dustUsdt,
      status,
      liveWrite,
      tag: liveWrite ? (tag === "ws_shadow" ? "ws" : tag) : "ws_shadow",
    });
  };

  const flush = (tag: "ws" | "ws_shadow" | "rest_safety" = "ws") => {
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      void doWrite(tag).catch((err) => {
        status.last_error = err instanceof Error ? err.message : String(err);
      });
    }, WRITE_DEBOUNCE_MS);
  };

  const publishNow = async () => {
    try {
      return await doWrite(liveWrite ? "ws" : "ws_shadow");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const applyRestSeed = async (rows: RawBalance[]) => {
    replaceRaw(rawMap, rows);
    try {
      return await doWrite("rest_safety");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(BYBIT_WS);
    ws.on("open", () => {
      status.connected = true;
      status.last_error = null;
      const expires = Date.now() + 10_000;
      const signature = hmacSha256Hex(
        creds.apiSecret,
        `GET/realtime${expires}`,
      );
      ws?.send(
        JSON.stringify({
          op: "auth",
          args: [creds.apiKey, expires, signature],
        }),
      );
    });
    ws.on("message", (buf) => {
      status.last_msg_at = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(buf.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.op === "auth") {
        if (msg.success === true) {
          console.log("[balance-ws] bybit auth ok");
          ws?.send(JSON.stringify({ op: "subscribe", args: ["wallet"] }));
          void (async () => {
            try {
              const seed = await fetchLiveBalances("bybit", creds);
              replaceRaw(rawMap, seed);
              flush(liveWrite ? "ws" : "ws_shadow");
              console.log(
                `[balance-ws] bybit REST seed ${seed.length} assets`,
              );
            } catch (err) {
              status.last_error =
                err instanceof Error ? err.message : String(err);
              console.warn("[balance-ws] bybit seed failed", status.last_error);
            }
          })();
        } else {
          status.last_error = String(msg.ret_msg ?? "auth failed");
          console.warn("[balance-ws] bybit auth fail", status.last_error);
        }
        return;
      }
      if (msg.op === "pong" || msg.ret_msg === "pong") return;
      if (msg.topic !== "wallet" || !Array.isArray(msg.data)) return;
      for (const acct of msg.data as Array<{
        coin?: Array<{
          coin?: string;
          walletBalance?: string;
          locked?: string;
          availableToWithdraw?: string;
          equity?: string;
        }>;
      }>) {
        const rows: RawBalance[] = [];
        for (const c of acct.coin ?? []) {
          const asset = String(c.coin ?? "").toUpperCase();
          if (!asset) continue;
          const free = Number(
            c.availableToWithdraw ?? c.walletBalance ?? c.equity ?? 0,
          );
          const locked = Number(c.locked ?? 0);
          rows.push({ asset, free, locked });
        }
        mergeRaw(rawMap, rows);
      }
      flush("ws");
    });
    ws.on("close", () => {
      status.connected = false;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (!stopped) scheduleReconnect("bybit", connect);
    });
    ws.on("error", (err) => {
      status.last_error = err.message;
      console.warn("[balance-ws] bybit error", err.message);
    });
    pingTimer = setInterval(() => {
      try {
        ws?.send(JSON.stringify({ op: "ping" }));
      } catch {
        /* ignore */
      }
    }, PING_MS);
  };

  reenrichTimer = setInterval(() => {
    if (!status.connected || rawMap.size === 0) return;
    void publishNow();
  }, REENRICH_MS);

  diffTimer = setInterval(() => {
    void (async () => {
      const raw = await redis.get(shadowKey("bybit"));
      if (!raw) return;
      try {
        await logEq("bybit", JSON.parse(raw) as ExchangeBalances, status);
      } catch {
        /* ignore */
      }
    })();
  }, DIFF_MS);

  connect();

  return {
    raw: rawMap,
    status,
    flush,
    publishNow,
    applyRestSeed,
    stop: () => {
      stopped = true;
      if (writeTimer) clearTimeout(writeTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (reenrichTimer) clearInterval(reenrichTimer);
      if (diffTimer) clearInterval(diffTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function startOkx(params: {
  creds: Creds;
  redis: Redis;
  getRates: RatesFn;
  dustUsdt: number;
  liveWrite: boolean;
  status: VenueWsStatus;
}): VenueCtl | null {
  const { creds, redis, getRates, dustUsdt, liveWrite, status } = params;
  if (!creds.passphrase) {
    status.last_error = "okx passphrase required";
    console.warn("[balance-ws] okx skipped: no passphrase");
    return null;
  }
  const passphrase = creds.passphrase;
  const rawMap = new Map<string, RawBalance>();
  let ws: WebSocket | null = null;
  let stopped = false;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reenrichTimer: ReturnType<typeof setInterval> | null = null;
  let diffTimer: ReturnType<typeof setInterval> | null = null;

  const doWrite = async (tag: "ws" | "ws_shadow" | "rest_safety") => {
    const rates = await getRates();
    return writeBalances({
      redis,
      exchange: "okx",
      raw: rawMap,
      rates,
      dustUsdt,
      status,
      liveWrite,
      tag: liveWrite ? (tag === "ws_shadow" ? "ws" : tag) : "ws_shadow",
    });
  };

  const flush = (tag: "ws" | "ws_shadow" | "rest_safety" = "ws") => {
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      void doWrite(tag).catch((err) => {
        status.last_error = err instanceof Error ? err.message : String(err);
      });
    }, WRITE_DEBOUNCE_MS);
  };

  const publishNow = async () => {
    try {
      return await doWrite(liveWrite ? "ws" : "ws_shadow");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const applyRestSeed = async (rows: RawBalance[]) => {
    replaceRaw(rawMap, rows);
    try {
      return await doWrite("rest_safety");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(OKX_WS);
    ws.on("open", () => {
      status.connected = true;
      status.last_error = null;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const sign = hmacSha256Base64(
        creds.apiSecret,
        `${timestamp}GET/users/self/verify`,
      );
      ws?.send(
        JSON.stringify({
          op: "login",
          args: [
            {
              apiKey: creds.apiKey,
              passphrase,
              timestamp,
              sign,
            },
          ],
        }),
      );
    });
    ws.on("message", (buf) => {
      status.last_msg_at = Date.now();
      const text = buf.toString();
      if (text === "pong") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.event === "login") {
        if (String(msg.code ?? "0") === "0") {
          console.log("[balance-ws] okx login ok");
          ws?.send(
            JSON.stringify({
              op: "subscribe",
              args: [{ channel: "account" }],
            }),
          );
        } else {
          status.last_error = String(msg.msg ?? "login failed");
          console.warn("[balance-ws] okx login fail", status.last_error);
        }
        return;
      }
      if (msg.event === "subscribe") {
        console.log("[balance-ws] okx subscribed account");
        return;
      }
      if (msg.event === "error") {
        status.last_error = String(msg.msg ?? msg.code ?? "error");
        return;
      }
      const arg = msg.arg as { channel?: string } | undefined;
      if (arg?.channel !== "account" || !Array.isArray(msg.data)) return;
      const rows: RawBalance[] = [];
      for (const block of msg.data as Array<{
        details?: Array<{
          ccy?: string;
          availBal?: string;
          frozenBal?: string;
        }>;
      }>) {
        for (const d of block.details ?? []) {
          const asset = String(d.ccy ?? "").toUpperCase();
          if (!asset) continue;
          rows.push({
            asset,
            free: Number(d.availBal ?? 0),
            locked: Number(d.frozenBal ?? 0),
          });
        }
      }
      if (msg.action === "snapshot" || rawMap.size === 0) {
        rawMap.clear();
      }
      mergeRaw(rawMap, rows);
      flush("ws");
    });
    ws.on("close", () => {
      status.connected = false;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (!stopped) scheduleReconnect("okx", connect);
    });
    ws.on("error", (err) => {
      status.last_error = err.message;
      console.warn("[balance-ws] okx error", err.message);
    });
    pingTimer = setInterval(() => {
      try {
        ws?.send("ping");
      } catch {
        /* ignore */
      }
    }, PING_MS);
  };

  reenrichTimer = setInterval(() => {
    if (!status.connected || rawMap.size === 0) return;
    void publishNow();
  }, REENRICH_MS);

  diffTimer = setInterval(() => {
    void (async () => {
      const raw = await redis.get(shadowKey("okx"));
      if (!raw) return;
      try {
        await logEq("okx", JSON.parse(raw) as ExchangeBalances, status);
      } catch {
        /* ignore */
      }
    })();
  }, DIFF_MS);

  connect();

  return {
    raw: rawMap,
    status,
    flush,
    publishNow,
    applyRestSeed,
    stop: () => {
      stopped = true;
      if (writeTimer) clearTimeout(writeTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (reenrichTimer) clearInterval(reenrichTimer);
      if (diffTimer) clearInterval(diffTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function startGate(params: {
  creds: Creds;
  redis: Redis;
  getRates: RatesFn;
  dustUsdt: number;
  liveWrite: boolean;
  status: VenueWsStatus;
}): VenueCtl {
  const { creds, redis, getRates, dustUsdt, liveWrite, status } = params;
  const rawMap = new Map<string, RawBalance>();
  let ws: WebSocket | null = null;
  let stopped = false;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reenrichTimer: ReturnType<typeof setInterval> | null = null;
  let diffTimer: ReturnType<typeof setInterval> | null = null;

  const doWrite = async (tag: "ws" | "ws_shadow" | "rest_safety") => {
    const rates = await getRates();
    return writeBalances({
      redis,
      exchange: "gate",
      raw: rawMap,
      rates,
      dustUsdt,
      status,
      liveWrite,
      tag: liveWrite ? (tag === "ws_shadow" ? "ws" : tag) : "ws_shadow",
    });
  };

  const flush = (tag: "ws" | "ws_shadow" | "rest_safety" = "ws") => {
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      void doWrite(tag).catch((err) => {
        status.last_error = err instanceof Error ? err.message : String(err);
      });
    }, WRITE_DEBOUNCE_MS);
  };

  const publishNow = async () => {
    try {
      return await doWrite(liveWrite ? "ws" : "ws_shadow");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const applyRestSeed = async (rows: RawBalance[]) => {
    replaceRaw(rawMap, rows);
    try {
      return await doWrite("rest_safety");
    } catch (err) {
      status.last_error = err instanceof Error ? err.message : String(err);
      return null;
    }
  };

  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(GATE_WS);
    ws.on("open", () => {
      status.connected = true;
      status.last_error = null;
      const time = Math.floor(Date.now() / 1000);
      const channel = "spot.balances";
      const event = "subscribe";
      const sign = hmacSha512Hex(
        creds.apiSecret,
        `channel=${channel}&event=${event}&time=${time}`,
      );
      ws?.send(
        JSON.stringify({
          time,
          channel,
          event,
          auth: {
            method: "api_key",
            KEY: creds.apiKey,
            SIGN: sign,
          },
        }),
      );
    });
    ws.on("message", (buf) => {
      status.last_msg_at = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(buf.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      const channel = String(msg.channel ?? "");
      if (channel === "spot.pong" || channel.endsWith(".pong")) return;

      if (channel === "spot.balances" && msg.event === "subscribe") {
        const err = msg.error as { message?: string } | undefined;
        if (err?.message) {
          status.last_error = err.message;
          console.warn("[balance-ws] gate subscribe fail", err.message);
          return;
        }
        console.log("[balance-ws] gate subscribed spot.balances");
        void (async () => {
          try {
            const seed = await fetchLiveBalances("gate", creds);
            replaceRaw(rawMap, seed);
            flush(liveWrite ? "ws" : "ws_shadow");
            console.log(`[balance-ws] gate REST seed ${seed.length} assets`);
          } catch (e) {
            status.last_error = e instanceof Error ? e.message : String(e);
            console.warn("[balance-ws] gate seed failed", status.last_error);
          }
        })();
        return;
      }

      if (channel !== "spot.balances" || msg.event !== "update") return;
      const rows: RawBalance[] = [];
      const result = msg.result;
      const list = Array.isArray(result)
        ? result
        : result
          ? [result]
          : [];
      for (const r of list as Array<{
        currency?: string;
        available?: string;
        freeze?: string;
        locked?: string;
        total?: string;
      }>) {
        const asset = String(r.currency ?? "").toUpperCase();
        if (!asset) continue;
        const free = Number(r.available ?? 0);
        const locked = Number(r.freeze ?? r.locked ?? 0);
        rows.push({ asset, free, locked });
      }
      mergeRaw(rawMap, rows);
      flush("ws");
    });
    ws.on("close", () => {
      status.connected = false;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (!stopped) scheduleReconnect("gate", connect);
    });
    ws.on("error", (err) => {
      status.last_error = err.message;
      console.warn("[balance-ws] gate error", err.message);
    });
    pingTimer = setInterval(() => {
      try {
        ws?.send(
          JSON.stringify({
            time: Math.floor(Date.now() / 1000),
            channel: "spot.ping",
          }),
        );
      } catch {
        /* ignore */
      }
    }, PING_MS);
  };

  reenrichTimer = setInterval(() => {
    if (!status.connected || rawMap.size === 0) return;
    void publishNow();
  }, REENRICH_MS);

  diffTimer = setInterval(() => {
    void (async () => {
      const raw = await redis.get(shadowKey("gate"));
      if (!raw) return;
      try {
        await logEq("gate", JSON.parse(raw) as ExchangeBalances, status);
      } catch {
        /* ignore */
      }
    })();
  }, DIFF_MS);

  connect();

  return {
    raw: rawMap,
    status,
    flush,
    publishNow,
    applyRestSeed,
    stop: () => {
      stopped = true;
      if (writeTimer) clearTimeout(writeTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (reenrichTimer) clearInterval(reenrichTimer);
      if (diffTimer) clearInterval(diffTimer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

export type BalanceWsHub = {
  stop: () => void;
  status: () => WsShadowStatus;
  isFresh: (ex: ExchangeId) => boolean;
  publishNow: (ex: ExchangeId) => Promise<ExchangeBalances | null>;
  applyRestSeed: (
    ex: ExchangeId,
    rows: RawBalance[],
  ) => Promise<ExchangeBalances | null>;
};

function emptyVenue(): VenueWsStatus {
  return {
    connected: false,
    last_msg_at: null,
    last_write_at: null,
    last_diff_usdt: null,
    last_error: null,
    source: null,
  };
}

function venueStatus(
  status: WsShadowStatus,
  ex: ExchangeId,
): VenueWsStatus | null {
  if (ex === "bybit") return status.bybit;
  if (ex === "okx") return status.okx;
  if (ex === "gate") return status.gate;
  return null;
}

/** Start Bybit+OKX+Gate private WS. liveWrite=true → also write balances:{ex}. */
export function startBalanceWsShadow(params: {
  redis: Redis;
  getCreds: () => Promise<Map<ExchangeId, Creds>>;
  getRates: RatesFn;
  dustUsdt: number;
  liveWrite?: boolean;
}): BalanceWsHub {
  const liveWrite = params.liveWrite === true;
  const status: WsShadowStatus = {
    enabled: true,
    live: liveWrite,
    bybit: emptyVenue(),
    okx: emptyVenue(),
    gate: emptyVenue(),
  };

  const ctls = new Map<ExchangeId, VenueCtl>();
  const stops: Array<() => void> = [];
  let started = false;

  const boot = async () => {
    if (started) return;
    const creds = await params.getCreds();
    const bybit = creds.get("bybit");
    const okx = creds.get("okx");
    const gate = creds.get("gate");
    if (bybit) {
      const ctl = startBybit({
        creds: bybit,
        redis: params.redis,
        getRates: params.getRates,
        dustUsdt: params.dustUsdt,
        liveWrite,
        status: status.bybit,
      });
      ctls.set("bybit", ctl);
      stops.push(ctl.stop);
    } else {
      status.bybit.last_error = "no credentials";
    }
    if (okx) {
      const ctl = startOkx({
        creds: okx,
        redis: params.redis,
        getRates: params.getRates,
        dustUsdt: params.dustUsdt,
        liveWrite,
        status: status.okx,
      });
      if (ctl) {
        ctls.set("okx", ctl);
        stops.push(ctl.stop);
      }
    } else {
      status.okx.last_error = "no credentials";
    }
    if (gate) {
      const ctl = startGate({
        creds: gate,
        redis: params.redis,
        getRates: params.getRates,
        dustUsdt: params.dustUsdt,
        liveWrite,
        status: status.gate,
      });
      ctls.set("gate", ctl);
      stops.push(ctl.stop);
    } else {
      status.gate.last_error = "no credentials";
    }
    started = true;
    console.log(
      `[balance-ws] ${liveWrite ? "W2 live" : "W0 shadow"} started (bybit+okx+gate; bingx=REST)`,
    );
  };

  void boot().catch((err) => {
    console.warn(
      "[balance-ws] boot failed",
      err instanceof Error ? err.message : err,
    );
  });

  return {
    stop: () => {
      for (const s of stops) s();
    },
    status: () => status,
    isFresh: (ex) => {
      const st = venueStatus(status, ex);
      if (!st?.connected || st.last_write_at == null) return false;
      return Date.now() - st.last_write_at < FRESH_MS;
    },
    publishNow: async (ex) => ctls.get(ex)?.publishNow() ?? null,
    applyRestSeed: async (ex, rows) =>
      ctls.get(ex)?.applyRestSeed(rows) ?? null,
  };
}

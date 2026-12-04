import {
  normalizeSymbol,
  type ExchangeStatus,
  type OrderBook,
} from "@cad/shared";
import WebSocket from "ws";
import {
  backoffMs,
  parseLevels,
  type BookHandler,
  type ExchangeAdapter,
  type HeartbeatHandler,
  type StatusHandler,
} from "./types.js";

export interface KucoinAdapterOptions {
  /** Public REST base, default https://api.kucoin.com */
  restBase?: string;
  symbols: string[]; // BTC-USDT
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

const SUBSCRIBE_CHUNK = 20;

type BulletData = {
  token?: string;
  instanceServers?: Array<{
    endpoint?: string;
    pingInterval?: number;
    pingTimeout?: number;
  }>;
};

/**
 * KuCoin public spot books via bullet-public token + level2Depth50 snapshots.
 */
export class KucoinAdapter implements ExchangeAdapter {
  readonly id = "kucoin" as const;
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectStartedAt = 0;
  private staleKickInFlight = false;
  private pingIntervalMs = 20_000;

  constructor(private readonly opts: KucoinAdapterOptions) {}

  start(): void {
    this.stopped = false;
    void this.connect();
    this.heartbeatTimer = setInterval(() => {
      void this.opts.onHeartbeat(this.id);
      void this.emitStatus(this.deriveHealth());
    }, this.opts.heartbeatMs);
    this.staleTimer = setInterval(() => {
      this.maybeKickStale();
      void this.emitStatus(this.deriveHealth());
    }, 2000);
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.staleTimer) clearInterval(this.staleTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }

  private deriveHealth(): ExchangeStatus["health"] {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return this.attempt > 0 ? "reconnecting" : "down";
    }
    if (
      this.lastTickAt != null &&
      Date.now() - this.lastTickAt > this.opts.staleMs
    ) {
      return "degraded";
    }
    return "online";
  }

  private async emitStatus(
    health: ExchangeStatus["health"],
    lastError: string | null = null,
  ): Promise<void> {
    await this.opts.onStatus({
      id: this.id,
      health,
      ping_ms: this.pingMs,
      last_tick_at: this.lastTickAt,
      last_error: lastError,
      mode: "live",
    });
  }

  private maybeKickStale(): void {
    if (this.stopped || this.staleKickInFlight || this.reconnectTimer) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const ref = this.lastTickAt ?? this.connectStartedAt;
    if (!ref || Date.now() - ref <= this.opts.staleMs) return;
    this.staleKickInFlight = true;
    const ageSec = Math.round((Date.now() - ref) / 1000);
    console.warn(`[kucoin] stale feed (${ageSec}s) — forcing reconnect`);
    void this.emitStatus("degraded", "stale feed");
    const ws = this.ws;
    this.ws = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    ws.removeAllListeners();
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    this.scheduleReconnect("stale");
  }

  private async fetchBullet(): Promise<{ url: string; pingInterval: number }> {
    const base = this.opts.restBase ?? "https://api.kucoin.com";
    const res = await fetch(`${base}/api/v1/bullet-public`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json()) as {
      code?: string;
      msg?: string;
      data?: BulletData;
    };
    if (!res.ok || json.code !== "200000" || !json.data?.token) {
      throw new Error(
        `bullet-public ${json.code ?? res.status}: ${json.msg ?? "no token"}`,
      );
    }
    const ep = json.data.instanceServers?.[0]?.endpoint;
    const token = json.data.token;
    if (!ep || !token) throw new Error("bullet-public missing endpoint/token");
    const pingInterval = Number(
      json.data.instanceServers?.[0]?.pingInterval ?? 20_000,
    );
    return {
      url: `${ep}?token=${encodeURIComponent(token)}`,
      pingInterval: Number.isFinite(pingInterval) ? pingInterval : 20_000,
    };
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.connectStartedAt = Date.now();
    this.staleKickInFlight = false;
    void this.emitStatus("reconnecting");
    let url: string;
    try {
      const bullet = await this.fetchBullet();
      url = bullet.url;
      this.pingIntervalMs = Math.max(5_000, bullet.pingInterval - 2_000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[kucoin] bullet failed", msg);
      void this.emitStatus("down", msg);
      this.scheduleReconnect("bullet");
      return;
    }

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on("open", () => {
      this.attempt = 0;
      this.staleKickInFlight = false;
      this.pingMs = Date.now() - this.connectStartedAt;
      const topics = this.opts.symbols.map(
        (sym) => `/spotMarket/level2Depth50:${sym}`,
      );
      for (let i = 0; i < topics.length; i += SUBSCRIBE_CHUNK) {
        for (const topic of topics.slice(i, i + SUBSCRIBE_CHUNK)) {
          ws.send(
            JSON.stringify({
              id: `${Date.now()}-${i}`,
              type: "subscribe",
              topic,
              privateChannel: false,
              response: true,
            }),
          );
        }
      }
      console.log(`[kucoin] subscribed ${topics.length} depth topics`);
      void this.emitStatus("online");
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              id: String(Date.now()),
              type: "ping",
            }),
          );
        }
      }, this.pingIntervalMs);
    });

    ws.on("message", (raw) => {
      void this.handleMessage(raw.toString());
    });

    ws.on("close", () => void this.scheduleReconnect("closed"));
    ws.on("error", (err) => {
      console.error("[kucoin] ws error", err.message);
      void this.emitStatus("down", err.message);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.attempt += 1;
    const delay = backoffMs(this.attempt);
    console.warn(`[kucoin] reconnect in ${delay}ms (${reason})`);
    void this.emitStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async handleMessage(text: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const typ = String(msg.type ?? "");
    if (typ === "pong" || typ === "welcome" || typ === "ack") return;
    if (typ === "error") {
      console.warn("[kucoin] ws error frame", msg);
      return;
    }
    if (typ !== "message") return;

    const topic = String(msg.topic ?? "");
    const m = topic.match(/level2Depth50:(.+)$/);
    if (!m) return;
    const instId = m[1]!;
    const data = msg.data as
      | {
          bids?: [string, string][];
          asks?: [string, string][];
        }
      | undefined;
    if (!data) return;

    const bids = parseLevels(data.bids, "bid").slice(
      0,
      Math.max(5, this.opts.depth),
    );
    const asks = parseLevels(data.asks, "ask").slice(
      0,
      Math.max(5, this.opts.depth),
    );
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: normalizeSymbol(instId),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}

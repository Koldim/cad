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

export interface BybitAdapterOptions {
  url: string;
  symbols: string[]; // BTCUSDT
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/** Bybit caps args per subscribe frame; larger batches get silent drop / disconnect. */
const BYBIT_SUBSCRIBE_CHUNK = 10;

export class BybitAdapter implements ExchangeAdapter {
  readonly id = "bybit" as const;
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
  /** Prevents stacked stale kicks while a reconnect is already scheduled. */
  private staleKickInFlight = false;
  /** Local merged books so orderbook deltas do not wipe the other side. */
  private books = new Map<string, OrderBook>();

  constructor(private readonly opts: BybitAdapterOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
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

  /** Open-but-silent sockets never fire `close` — force a fresh subscribe. */
  private maybeKickStale(): void {
    if (this.stopped || this.staleKickInFlight || this.reconnectTimer) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const ref = this.lastTickAt ?? this.connectStartedAt;
    if (!ref || Date.now() - ref <= this.opts.staleMs) return;
    this.staleKickInFlight = true;
    const ageSec = Math.round((Date.now() - ref) / 1000);
    console.warn(`[bybit] stale feed (${ageSec}s) — forcing reconnect`);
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

  private connect(): void {
    if (this.stopped) return;
    this.connectStartedAt = Date.now();
    this.staleKickInFlight = false;
    void this.emitStatus("reconnecting");
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;

    ws.on("open", () => {
      this.attempt = 0;
      this.staleKickInFlight = false;
      this.pingMs = Date.now() - this.connectStartedAt;
      // Spot public orderbook topics allow only 1 / 50 / 200 (not 20).
      const depth =
        this.opts.depth >= 200 ? 200 : this.opts.depth >= 50 ? 50 : this.opts.depth >= 20 ? 50 : 1;
      const args = this.opts.symbols.map((s) => `orderbook.${depth}.${s}`);
      for (let i = 0; i < args.length; i += BYBIT_SUBSCRIBE_CHUNK) {
        ws.send(
          JSON.stringify({
            op: "subscribe",
            args: args.slice(i, i + BYBIT_SUBSCRIBE_CHUNK),
          }),
        );
      }
      console.log(
        `[bybit] subscribed ${args.length} topics in chunks of ${BYBIT_SUBSCRIBE_CHUNK}`,
      );
      void this.emitStatus("online");
      if (this.pingTimer) clearInterval(this.pingTimer);
      // Bybit drops idle sockets ~20s without client ping.
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: "ping" }));
        }
      }, 15_000);
    });

    ws.on("message", (raw) => {
      void this.handleMessage(raw.toString());
    });

    ws.on("close", () => void this.scheduleReconnect("closed"));
    ws.on("error", (err) => {
      console.error("[bybit] ws error", err.message);
      void this.emitStatus("down", err.message);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.attempt += 1;
    const delay = backoffMs(this.attempt);
    console.warn(`[bybit] reconnect in ${delay}ms (${reason})`);
    void this.emitStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private mergeSide(
    prev: { price: number; qty: number }[],
    rawPatch: Array<[string | number, string | number]> | undefined,
    side: "bid" | "ask",
  ): { price: number; qty: number }[] {
    const map = new Map(prev.map((l) => [l.price, l.qty]));
    for (const [p, q] of rawPatch ?? []) {
      const price = Number(p);
      const qty = Number(q);
      if (!Number.isFinite(price)) continue;
      if (!Number.isFinite(qty) || qty <= 0) map.delete(price);
      else map.set(price, qty);
    }
    const levels = [...map.entries()].map(([price, qty]) => ({ price, qty }));
    levels.sort((a, b) =>
      side === "bid" ? b.price - a.price : a.price - b.price,
    );
    return levels.slice(0, Math.max(20, this.opts.depth));
  }

  private async handleMessage(text: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.op === "pong" || msg.ret_msg === "pong") return;
    if (
      !(typeof msg.topic === "string") ||
      !msg.topic.startsWith("orderbook.")
    ) {
      return;
    }
    const data = msg.data as
      | {
          s?: string;
          b?: [string, string][];
          a?: [string, string][];
        }
      | undefined;
    if (!data?.s) return;
    const symbol = normalizeSymbol(data.s);
    const type = typeof msg.type === "string" ? msg.type : "snapshot";
    let bids: { price: number; qty: number }[];
    let asks: { price: number; qty: number }[];
    if (type === "delta") {
      const prev = this.books.get(symbol);
      if (!prev) return;
      bids = this.mergeSide(prev.bids, data.b, "bid");
      asks = this.mergeSide(prev.asks, data.a, "ask");
    } else {
      bids = parseLevels(data.b, "bid");
      asks = parseLevels(data.a, "ask");
    }
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol,
      bids,
      asks,
      ts: Date.now(),
    };
    this.books.set(symbol, book);
    await this.opts.onBook(book);
  }
}

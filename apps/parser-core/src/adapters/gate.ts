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

export interface GateAdapterOptions {
  url: string;
  symbols: string[]; // BTC_USDT
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/** Gate.io spot public order book (WS v4). */
export class GateAdapter implements ExchangeAdapter {
  readonly id = "gate" as const;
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

  constructor(private readonly opts: GateAdapterOptions) {}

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
    console.warn(`[gate] stale feed (${ageSec}s) — forcing reconnect`);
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
      const levels = String(Math.min(20, Math.max(5, this.opts.depth)));
      for (const symbol of this.opts.symbols) {
        ws.send(
          JSON.stringify({
            time: Math.floor(Date.now() / 1000),
            channel: "spot.order_book",
            event: "subscribe",
            payload: [symbol, levels, "100ms"],
          }),
        );
      }
      console.log(`[gate] subscribed ${this.opts.symbols.join(", ")}`);
      void this.emitStatus("online");
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              time: Math.floor(Date.now() / 1000),
              channel: "spot.ping",
            }),
          );
        }
      }, 15_000);
    });

    ws.on("message", (raw) => {
      void this.handleMessage(raw.toString());
    });
    ws.on("close", () => void this.scheduleReconnect("closed"));
    ws.on("error", (err) => {
      console.error("[gate] ws error", err.message);
      void this.emitStatus("down", err.message);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.attempt += 1;
    const delay = backoffMs(this.attempt);
    console.warn(`[gate] reconnect in ${delay}ms (${reason})`);
    void this.emitStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async handleMessage(text: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.channel !== "spot.order_book" || msg.event !== "update") return;
    const result = msg.result as
      | {
          s?: string;
          bids?: [string, string][];
          asks?: [string, string][];
          t?: number;
        }
      | undefined;
    if (!result?.s) return;
    const bids = parseLevels(result.bids, "bid");
    const asks = parseLevels(result.asks, "ask");
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const book: OrderBook = {
      exchange: this.id,
      symbol: normalizeSymbol(result.s),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}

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

export interface OkxAdapterOptions {
  url: string;
  symbols: string[]; // BTC-USDT
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/** OKX caps subscribe args per frame; keep batches modest. */
const OKX_SUBSCRIBE_CHUNK = 20;

export class OkxAdapter implements ExchangeAdapter {
  readonly id = "okx" as const;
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

  constructor(private readonly opts: OkxAdapterOptions) {}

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

  private maybeKickStale(): void {
    if (this.stopped || this.staleKickInFlight || this.reconnectTimer) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const ref = this.lastTickAt ?? this.connectStartedAt;
    if (!ref || Date.now() - ref <= this.opts.staleMs) return;
    this.staleKickInFlight = true;
    const ageSec = Math.round((Date.now() - ref) / 1000);
    console.warn(`[okx] stale feed (${ageSec}s) — forcing reconnect`);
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
      // books5: full top-5 snapshot every ~100ms (no incremental merge needed).
      const args = this.opts.symbols.map((instId) => ({
        channel: "books5",
        instId,
      }));
      for (let i = 0; i < args.length; i += OKX_SUBSCRIBE_CHUNK) {
        ws.send(
          JSON.stringify({
            op: "subscribe",
            args: args.slice(i, i + OKX_SUBSCRIBE_CHUNK),
          }),
        );
      }
      console.log(
        `[okx] subscribed ${args.length} topics in chunks of ${OKX_SUBSCRIBE_CHUNK}`,
      );
      void this.emitStatus("online");
      if (this.pingTimer) clearInterval(this.pingTimer);
      // OKX requires plain-text "ping" ~every 30s; reply is "pong".
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send("ping");
        }
      }, 25_000);
    });

    ws.on("message", (raw) => {
      void this.handleMessage(raw.toString());
    });

    ws.on("close", () => void this.scheduleReconnect("closed"));
    ws.on("error", (err) => {
      console.error("[okx] ws error", err.message);
      void this.emitStatus("down", err.message);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.attempt += 1;
    const delay = backoffMs(this.attempt);
    console.warn(`[okx] reconnect in ${delay}ms (${reason})`);
    void this.emitStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async handleMessage(text: string): Promise<void> {
    if (text === "pong" || text === "ping") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.event === "pong" || msg.op === "pong") return;
    if (msg.event === "subscribe" || msg.event === "error") {
      if (msg.event === "error") {
        console.warn("[okx] subscribe error", msg);
      }
      return;
    }

    const arg = msg.arg as { channel?: string; instId?: string } | undefined;
    if (!arg?.channel?.startsWith("books") || !arg.instId) return;

    const rows = msg.data as
      | Array<{
          bids?: [string, string][];
          asks?: [string, string][];
        }>
      | undefined;
    const data = rows?.[0];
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
      symbol: normalizeSymbol(arg.instId),
      bids,
      asks,
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}

import { gunzipSync } from "node:zlib";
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

export interface BingxAdapterOptions {
  url: string;
  symbols: string[]; // BTC-USDT
  depth: number;
  heartbeatMs: number;
  staleMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
}

/**
 * BingX public market WS. Frames are often gzip-compressed binary.
 */
export class BingxAdapter implements ExchangeAdapter {
  readonly id = "bingx" as const;
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private lastTickAt: number | null = null;
  private pingMs: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectStartedAt = 0;
  /** Prevents stacked stale kicks while a reconnect is already scheduled. */
  private staleKickInFlight = false;
  /** Stay "reconnecting" until the first depth tick after open. */
  private gotBookThisConnect = false;

  constructor(private readonly opts: BingxAdapterOptions) {}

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
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }

  private deriveHealth(): ExchangeStatus["health"] {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return this.attempt > 0 || this.reconnectTimer ? "reconnecting" : "down";
    }
    if (!this.gotBookThisConnect) return "reconnecting";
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
    const ref = this.gotBookThisConnect
      ? this.lastTickAt
      : this.connectStartedAt;
    if (!ref || Date.now() - ref <= this.opts.staleMs) return;
    this.staleKickInFlight = true;
    const ageSec = Math.round((Date.now() - ref) / 1000);
    console.warn(`[bingx] stale feed (${ageSec}s) — forcing reconnect`);
    void this.emitStatus("degraded", "stale feed");
    this.dropSocket();
    this.scheduleReconnect("stale");
  }

  private dropSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.gotBookThisConnect = false;
    if (!ws) return;
    ws.removeAllListeners();
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.connectStartedAt = Date.now();
    this.staleKickInFlight = false;
    this.gotBookThisConnect = false;
    void this.emitStatus("reconnecting");
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;

    ws.on("open", () => {
      this.attempt = 0;
      this.staleKickInFlight = false;
      this.pingMs = Date.now() - this.connectStartedAt;
      // Spot depth topic is `{SYMBOL}@depth{5|10|20|50|100}` — interval suffix is rejected.
      const depth = [5, 10, 20, 50, 100].includes(this.opts.depth)
        ? this.opts.depth
        : 20;
      // Stagger subs — flooding ~50 frames at once often drops the socket.
      this.opts.symbols.forEach((symbol, i) => {
        setTimeout(() => {
          if (this.stopped || ws.readyState !== WebSocket.OPEN) return;
          const dataType = `${symbol}@depth${depth}`;
          ws.send(
            JSON.stringify({
              id: `cad-${symbol}`,
              reqType: "sub",
              dataType,
            }),
          );
        }, i * 80);
      });
      console.log(
        `[bingx] subscribing ${this.opts.symbols.length} × depth${depth} (staggered)`,
      );
      // Do not claim "online" until depth arrives — open≠live feed.
      void this.emitStatus("reconnecting");
    });

    ws.on("message", (raw) => {
      void this.handleRaw(raw);
    });
    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf?.toString?.() || "";
      console.warn(`[bingx] ws closed code=${code} reason=${reason || "—"}`);
      if (this.ws === ws) this.ws = null;
      this.gotBookThisConnect = false;
      void this.scheduleReconnect(`closed:${code}`);
    });
    ws.on("error", (err) => {
      console.error("[bingx] ws error", err.message);
      void this.emitStatus("down", err.message);
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    this.attempt += 1;
    const delay = backoffMs(this.attempt);
    console.warn(`[bingx] reconnect in ${delay}ms (${reason})`);
    void this.emitStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private decode(raw: WebSocket.RawData): string {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw as ArrayBuffer);
    // gzip magic
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      return gunzipSync(buf).toString("utf8");
    }
    return buf.toString("utf8");
  }

  private async handleRaw(raw: WebSocket.RawData): Promise<void> {
    let text: string;
    try {
      text = this.decode(raw);
    } catch {
      return;
    }
    if (text === "Ping" || text === "ping") {
      this.ws?.send("Pong");
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.ping != null || msg.dataType === undefined) {
      if (msg.ping != null) {
        this.ws?.send(JSON.stringify({ pong: msg.ping }));
      }
      return;
    }
    const dataType = String(msg.dataType);
    if (!dataType.includes("@depth")) return;
    const data = msg.data as
      | {
          bids?: [string, string][];
          asks?: [string, string][];
          T?: number;
        }
      | undefined;
    if (!data) return;
    const symbolPart = dataType.split("@")[0] ?? "";
    const bids = parseLevels(data.bids, "bid");
    const asks = parseLevels(data.asks, "ask");
    if (!bids.length || !asks.length) return;
    this.lastTickAt = Date.now();
    const firstBook = !this.gotBookThisConnect;
    this.gotBookThisConnect = true;
    if (firstBook) {
      void this.emitStatus("online");
      console.log(`[bingx] live depth ok (${symbolPart})`);
    }
    const book: OrderBook = {
      exchange: this.id,
      symbol: normalizeSymbol(symbolPart),
      bids,
      asks,
      // Prefer local receive time — exchange T can be skewed/stale and
      // would keep dead books "fresh" in the spread engine.
      ts: Date.now(),
    };
    await this.opts.onBook(book);
  }
}

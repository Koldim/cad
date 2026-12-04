import type {
  ExchangeId,
  OrderBook,
} from "@cad/shared";
import type {
  BookHandler,
  ExchangeAdapter,
  HeartbeatHandler,
  StatusHandler,
} from "./types.js";

export interface MultiMockOptions {
  exchanges: ExchangeId[];
  symbols: string[]; // BASE/QUOTE
  heartbeatMs: number;
  onBook: BookHandler;
  onStatus: StatusHandler;
  onHeartbeat: HeartbeatHandler;
  /** intentional cross-exchange skew so spreads appear */
  skewBps?: Partial<Record<ExchangeId, number>>;
}

/** Synthetic multi-CEX books for offline / fallback demos. */
export class MultiMockAdapter implements ExchangeAdapter {
  readonly id = "bybit" as const; // orchestrator treats this as a bundle
  private timer: ReturnType<typeof setInterval> | null = null;
  private hb: ReturnType<typeof setInterval> | null = null;
  private readonly mids = new Map<string, number>();

  constructor(private readonly opts: MultiMockOptions) {
    for (const s of opts.symbols) {
      const base = s.split("/")[0] ?? s;
      this.mids.set(s, seedMid(base));
    }
  }

  start(): void {
    for (const ex of this.opts.exchanges) {
      void this.opts.onStatus({
        id: ex,
        health: "online",
        ping_ms: 10 + Math.floor(Math.random() * 15),
        last_tick_at: Date.now(),
        last_error: null,
        mode: "mock",
      });
    }

    this.hb = setInterval(() => {
      for (const ex of this.opts.exchanges) {
        void this.opts.onHeartbeat(ex);
        void this.opts.onStatus({
          id: ex,
          health: "online",
          ping_ms: 8 + Math.floor(Math.random() * 25),
          last_tick_at: Date.now(),
          last_error: null,
          mode: "mock",
        });
      }
    }, this.opts.heartbeatMs);

    this.timer = setInterval(() => this.tick(), 350);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.hb) clearInterval(this.hb);
  }

  private tick(): void {
    const skew = this.opts.skewBps ?? {
      bybit: 0,
      gate: 25,
      bingx: -30,
    };
    for (const symbol of this.opts.symbols) {
      const mid = this.mids.get(symbol) ?? 100;
      const next = mid * (1 + (Math.random() - 0.5) * 0.0008);
      this.mids.set(symbol, next);
      for (const ex of this.opts.exchanges) {
        const bps = (skew[ex] ?? 0) / 10_000;
        const center = next * (1 + bps);
        const half = center * 0.00015;
        const book: OrderBook = {
          exchange: ex,
          symbol,
          bids: buildSide(center - half, false),
          asks: buildSide(center + half, true),
          ts: Date.now(),
        };
        void this.opts.onBook(book);
      }
    }
  }
}

const SEED_MID: Record<string, number> = {
  BTC: 85000,
  ETH: 2700,
  SOL: 150,
  BNB: 580,
  XRP: 0.55,
  ADA: 0.45,
  AVAX: 28,
  DOT: 6.5,
  LINK: 14,
  LTC: 85,
  TRX: 0.16,
  ATOM: 7,
  NEAR: 4.2,
  APT: 8,
  SUI: 2.5,
  TON: 5.2,
  ARB: 0.7,
  OP: 1.6,
  FIL: 4.5,
  ICP: 9,
  UNI: 8,
  AAVE: 180,
  INJ: 20,
  SEI: 0.4,
  TIA: 6,
  RENDER: 6,
  FET: 1.2,
  WLD: 2.2,
  STX: 1.5,
  IMX: 1.3,
  HBAR: 0.18,
  ALGO: 0.22,
  VET: 0.03,
  GRT: 0.2,
  ENS: 18,
  SAND: 0.4,
  MANA: 0.35,
  AXS: 5,
  CRV: 0.5,
  LDO: 1.4,
  MKR: 1400,
  DOGE: 0.15,
  SHIB: 0.000018,
  PEPE: 0.000009,
  FLOKI: 0.00014,
  BONK: 0.00002,
  WIF: 2.2,
  MEME: 0.015,
  ORDI: 35,
  BOME: 0.008,
  PEOPLE: 0.05,
};

function seedMid(base: string): number {
  return SEED_MID[base] ?? 1 + (hash(base) % 900) / 100;
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function buildSide(best: number, isAsk: boolean): OrderBook["bids"] {
  const levels = [];
  for (let i = 0; i < 10; i++) {
    const price = isAsk ? best * (1 + i * 0.00008) : best * (1 - i * 0.00008);
    const qty = (0.4 + Math.random() * 1.2) * (1 + i * 0.15);
    levels.push({ price, qty });
  }
  return levels;
}

export function isBundleAdapter(
  a: ExchangeAdapter,
): a is MultiMockAdapter {
  return a instanceof MultiMockAdapter;
}

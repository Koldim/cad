import { randomUUID } from "node:crypto";
import {
  DEFAULT_FEE_TABLE,
  DEFAULT_ROUTE_MAX_FEE_USDT,
  RedisKeys,
  applyWithdrawFeeToSpread,
  pickTransferRoute,
  quoteSpreadAtNotional,
  tokenBaseFromSymbol,
  walletKey,
  type AnalyticsConfig,
  type AnalyticsRunMeta,
  type BookLevel,
  type EpisodeDepthPoint,
  type EpisodeEndReason,
  type ExchangeId,
  type ExchangeStatus,
  type FeeTable,
  type OrderBook,
  type SpreadRow,
  type WalletAssetStatus,
} from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import {
  closeEpisode,
  closeOrphanOpenEpisodes,
  insertOpenEpisode,
  loadAnalyticsConfig,
  updateOpenEpisode,
} from "./episodesStore.js";

const SAMPLE_CAP = 64;
const PERSIST_EVERY_MS = 15_000;
const DEPTH_EVERY_MS = 30_000;
const TICK_MS = 2_000;

type OpenState = {
  dbId: string;
  spreadId: string;
  symbol: string;
  asset: string;
  buy: ExchangeId;
  sell: ExchangeId;
  network: string | null;
  networkLabel: string | null;
  startedAt: number;
  peakNet: number;
  samples: number[];
  lastNet: number;
  executable: boolean;
  routeOk: boolean;
  feeKnown: boolean;
  withdrawFeeUsdt: number | null;
  depth: EpisodeDepthPoint[];
  lastPersistAt: number;
  lastDepthAt: number;
};

type EnrichedView = {
  row: SpreadRow;
  net: number;
  asset: string;
  network: string | null;
  networkLabel: string | null;
  executable: boolean;
  routeOk: boolean;
  feeKnown: boolean;
  withdrawFeeUsdt: number | null;
  endHint: EpisodeEndReason | null;
};

function fingerprint(cfg: AnalyticsConfig): string {
  return `min=${cfg.min_net_pct}|n=${cfg.notional_usdt}|d=${cfg.depth_notionals.join(",")}`;
}

async function loadFees(redis: Redis): Promise<FeeTable> {
  try {
    const raw = await redis.get(RedisKeys.fees);
    if (!raw) {
      return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
    }
    const parsed = JSON.parse(raw) as FeeTable;
    return {
      taker: {
        bybit: Number(parsed.taker?.bybit ?? DEFAULT_FEE_TABLE.taker.bybit),
        gate: Number(parsed.taker?.gate ?? DEFAULT_FEE_TABLE.taker.gate),
        bingx: Number(parsed.taker?.bingx ?? DEFAULT_FEE_TABLE.taker.bingx),
        okx: Number(parsed.taker?.okx ?? DEFAULT_FEE_TABLE.taker.okx),
        kucoin: Number(parsed.taker?.kucoin ?? DEFAULT_FEE_TABLE.taker.kucoin),
        bitunix: Number(
          parsed.taker?.bitunix ?? DEFAULT_FEE_TABLE.taker.bitunix,
        ),
        coinw: Number(parsed.taker?.coinw ?? DEFAULT_FEE_TABLE.taker.coinw),
        phemex: Number(
          parsed.taker?.phemex ?? DEFAULT_FEE_TABLE.taker.phemex,
        ),
        xt: Number(parsed.taker?.xt ?? DEFAULT_FEE_TABLE.taker.xt),
        blofin: Number(parsed.taker?.blofin ?? DEFAULT_FEE_TABLE.taker.blofin),
      },
      withdraw_pct: Number(
        parsed.withdraw_pct ?? DEFAULT_FEE_TABLE.withdraw_pct,
      ),
    };
  } catch {
    return { ...DEFAULT_FEE_TABLE, taker: { ...DEFAULT_FEE_TABLE.taker } };
  }
}

async function loadBook(
  redis: Redis,
  exchange: ExchangeId,
  symbol: string,
): Promise<OrderBook | null> {
  const raw = await redis.get(RedisKeys.book(exchange, symbol));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      bids?: BookLevel[];
      asks?: BookLevel[];
      ts?: number;
    };
    if (!parsed.bids?.length || !parsed.asks?.length) return null;
    return {
      exchange,
      symbol,
      bids: parsed.bids,
      asks: parsed.asks,
      ts: parsed.ts ?? Date.now(),
    };
  } catch {
    return null;
  }
}

export class EpisodeTracker {
  private open = new Map<string, OpenState>();
  private cfg: AnalyticsConfig = {
    min_net_pct: 0.6,
    notional_usdt: 5000,
    depth_notionals: [100, 500, 2000, 5000, 10_000],
    max_plausible_net_pct: 1.5,
  };
  private run: AnalyticsRunMeta | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(
    private readonly db: pg.Pool,
    private readonly redis: Redis,
    private readonly getSpreads: () => Map<string, SpreadRow>,
    private readonly getWallets: () => Map<string, WalletAssetStatus>,
    private readonly getExchanges: () => Map<string, ExchangeStatus> = () =>
      new Map(),
  ) {}

  /** Live books only — stale / reconnecting legs must not open episodes. */
  private feedOk(row: SpreadRow): boolean {
    if (row.stale) return false;
    const ex = this.getExchanges();
    for (const id of [row.buy_exchange, row.sell_exchange]) {
      const st = ex.get(id);
      if (!st || st.health !== "online") return false;
    }
    return true;
  }

  async start(): Promise<void> {
    const n = await closeOrphanOpenEpisodes(this.db);
    if (n) console.log(`[analytics] closed ${n} orphan open episode(s)`);
    this.cfg = await loadAnalyticsConfig(this.db);
    this.beginRun();
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    console.log(
      `[analytics] episode tracker on · minNet=${this.cfg.min_net_pct}% · maxNet=${this.cfg.max_plausible_net_pct}% · notional=$${this.cfg.notional_usdt} · run=${this.run?.run_id}`,
    );
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.closeAll("shutdown");
  }

  getConfig(): AnalyticsConfig {
    return { ...this.cfg, depth_notionals: [...this.cfg.depth_notionals] };
  }

  getRun(): AnalyticsRunMeta | null {
    return this.run;
  }

  openCount(): number {
    return this.open.size;
  }

  async applyConfig(next: {
    min_net_pct: number;
    notional_usdt: number;
  }): Promise<AnalyticsConfig> {
    const thresholdChanged =
      Math.abs(next.min_net_pct - this.cfg.min_net_pct) > 1e-9;
    this.cfg = {
      ...this.cfg,
      min_net_pct: next.min_net_pct,
      notional_usdt: next.notional_usdt,
    };
    if (thresholdChanged) {
      await this.closeAll("threshold_changed");
      this.beginRun();
    } else if (this.run) {
      this.run = {
        ...this.run,
        notional_usdt: next.notional_usdt,
        config_fingerprint: fingerprint(this.cfg),
      };
    }
    return this.getConfig();
  }

  private beginRun(): void {
    const now = Date.now();
    this.run = {
      run_id: randomUUID(),
      min_net_pct: this.cfg.min_net_pct,
      notional_usdt: this.cfg.notional_usdt,
      started_at: now,
      config_fingerprint: fingerprint(this.cfg),
    };
  }

  private enrich(row: SpreadRow): EnrichedView {
    const asset = tokenBaseFromSymbol(row.symbol);
    const wallets = this.getWallets();
    const transfer = pickTransferRoute({
      asset,
      buyExchange: row.buy_exchange,
      sellExchange: row.sell_exchange,
      buyWallet: wallets.get(walletKey(row.buy_exchange, asset)),
      sellWallet: wallets.get(walletKey(row.sell_exchange, asset)),
      priceUsdt: row.buy_vwap,
      notionalUsdt: row.notional_usdt || this.cfg.notional_usdt,
      maxFeeUsdt: DEFAULT_ROUTE_MAX_FEE_USDT,
    });
    const feeAdj = applyWithdrawFeeToSpread({
      netPct: row.net_pct,
      feesPct: row.fees_pct,
      notionalUsdt: row.notional_usdt || this.cfg.notional_usdt,
      withdrawFeeUsdt: transfer.ok ? transfer.fee_usdt : null,
    });
    const routeOk = transfer.ok;
    const feeKnown = transfer.ok && transfer.fee_usdt != null;
    /** Executable ≈ can move coin buy→sell on a live route (fee may still be unknown). */
    const executable = routeOk;
    let endHint: EpisodeEndReason | null = null;
    if (transfer.reason === "withdraw_closed" || transfer.reason === "deposit_closed") {
      endHint = "wallet_closed";
    } else if (transfer.reason === "no_common_network") {
      endHint = "no_route";
    }
    return {
      row,
      net: feeAdj.net_pct,
      asset,
      network: transfer.network || null,
      networkLabel: transfer.network_label || null,
      executable,
      routeOk,
      feeKnown,
      withdrawFeeUsdt: feeAdj.withdraw_fee_usdt,
      endHint,
    };
  }

  private async tick(): Promise<void> {
    if (this.busy || !this.run) return;
    this.busy = true;
    try {
      const now = Date.now();
      const thr = this.cfg.min_net_pct;
      const alive = new Set<string>();
      const views: EnrichedView[] = [];

      const maxNet = this.cfg.max_plausible_net_pct;
      for (const row of this.getSpreads().values()) {
        const v = this.enrich(row);
        views.push(v);
        if (!this.feedOk(row)) {
          const st = this.open.get(row.id);
          if (st) {
            await this.finish(st, now, v.net, "left_feed");
          }
          continue;
        }
        if (v.net > maxNet + 1e-12) {
          const st = this.open.get(row.id);
          if (st) {
            await this.finish(st, now, v.net, "implausible_net");
          }
          continue;
        }
        alive.add(row.id);
        if (v.net + 1e-12 >= thr) {
          await this.ensureOpen(v, now);
        } else {
          const st = this.open.get(row.id);
          if (st) {
            await this.finish(st, now, v.net, v.endHint ?? "below_threshold");
          }
        }
      }

      for (const [spreadId, st] of [...this.open.entries()]) {
        if (!alive.has(spreadId)) {
          await this.finish(st, now, st.lastNet, "left_feed");
        }
      }

      // periodic depth for open episodes (cap work)
      const needDepth = [...this.open.values()]
        .filter((s) => now - s.lastDepthAt >= DEPTH_EVERY_MS)
        .sort((a, b) => b.peakNet - a.peakNet)
        .slice(0, 25);
      if (needDepth.length) {
        const fees = await loadFees(this.redis);
        for (const st of needDepth) {
          await this.sampleDepth(st, fees, now);
          st.lastDepthAt = now;
        }
      }

      for (const st of this.open.values()) {
        if (now - st.lastPersistAt >= PERSIST_EVERY_MS) {
          await updateOpenEpisode(this.db, st.dbId, {
            peak_net_pct: st.peakNet,
            samples: st.samples,
            executable: st.executable,
            route_ok: st.routeOk,
            fee_known: st.feeKnown,
            withdraw_fee_usdt: st.withdrawFeeUsdt,
            network: st.network,
            network_label: st.networkLabel,
            depth: st.depth,
            duration_ms: Math.max(0, now - st.startedAt),
          });
          st.lastPersistAt = now;
        }
      }
    } catch (err) {
      console.error("[analytics] tick error", err);
    } finally {
      this.busy = false;
    }
  }

  private async ensureOpen(v: EnrichedView, now: number): Promise<void> {
    if (!this.run) return;
    const existing = this.open.get(v.row.id);
    if (existing) {
      existing.peakNet = Math.max(existing.peakNet, v.net);
      existing.lastNet = v.net;
      existing.samples.push(v.net);
      if (existing.samples.length > SAMPLE_CAP) {
        existing.samples = existing.samples.slice(-SAMPLE_CAP);
      }
      existing.executable = v.executable;
      existing.routeOk = v.routeOk;
      existing.feeKnown = v.feeKnown;
      existing.withdrawFeeUsdt = v.withdrawFeeUsdt;
      existing.network = v.network;
      existing.networkLabel = v.networkLabel;
      return;
    }

    const dbId = await insertOpenEpisode(this.db, {
      spread_id: v.row.id,
      symbol: v.row.symbol,
      asset: v.asset,
      buy_exchange: v.row.buy_exchange,
      sell_exchange: v.row.sell_exchange,
      network: v.network,
      network_label: v.networkLabel,
      threshold_pct: this.cfg.min_net_pct,
      started_at: now,
      peak_net_pct: v.net,
      executable: v.executable,
      route_ok: v.routeOk,
      fee_known: v.feeKnown,
      withdraw_fee_usdt: v.withdrawFeeUsdt,
      run: this.run,
      sample: v.net,
    });

    this.open.set(v.row.id, {
      dbId,
      spreadId: v.row.id,
      symbol: v.row.symbol,
      asset: v.asset,
      buy: v.row.buy_exchange,
      sell: v.row.sell_exchange,
      network: v.network,
      networkLabel: v.networkLabel,
      startedAt: now,
      peakNet: v.net,
      samples: [v.net],
      lastNet: v.net,
      executable: v.executable,
      routeOk: v.routeOk,
      feeKnown: v.feeKnown,
      withdrawFeeUsdt: v.withdrawFeeUsdt,
      depth: [],
      lastPersistAt: now,
      lastDepthAt: 0,
    });
  }

  private async finish(
    st: OpenState,
    now: number,
    finalNet: number,
    reason: EpisodeEndReason,
  ): Promise<void> {
    this.open.delete(st.spreadId);
    await closeEpisode(this.db, st.dbId, {
      ended_at: now,
      duration_ms: Math.max(0, now - st.startedAt),
      peak_net_pct: Math.max(st.peakNet, finalNet),
      samples: st.samples.length ? st.samples : [finalNet],
      final_net_pct: finalNet,
      executable: st.executable,
      route_ok: st.routeOk,
      fee_known: st.feeKnown,
      withdraw_fee_usdt: st.withdrawFeeUsdt,
      network: st.network,
      network_label: st.networkLabel,
      depth: st.depth,
      end_reason: reason,
    });
  }

  private async closeAll(reason: EpisodeEndReason): Promise<void> {
    const now = Date.now();
    const list = [...this.open.values()];
    for (const st of list) {
      await this.finish(st, now, st.lastNet, reason);
    }
  }

  private async sampleDepth(
    st: OpenState,
    fees: FeeTable,
    now: number,
  ): Promise<void> {
    const [buyBook, sellBook] = await Promise.all([
      loadBook(this.redis, st.buy, st.symbol),
      loadBook(this.redis, st.sell, st.symbol),
    ]);
    if (!buyBook || !sellBook) return;

    const points: EpisodeDepthPoint[] = [];
    for (const n of this.cfg.depth_notionals) {
      const q = quoteSpreadAtNotional({
        buyAsks: buyBook.asks,
        sellBids: sellBook.bids,
        notionalUsdt: n,
        buyFee: fees.taker[st.buy],
        sellFee: fees.taker[st.sell],
        withdrawFeeUsdt: st.withdrawFeeUsdt,
        withdrawPct: st.feeKnown ? 0 : fees.withdraw_pct,
      });
      points.push({
        notional_usdt: n,
        net_pct: q.net_pct,
        thin: q.thin,
        sampled_at: now,
      });
    }
    // keep latest snapshot per notional
    const byN = new Map<number, EpisodeDepthPoint>();
    for (const p of st.depth) byN.set(p.notional_usdt, p);
    for (const p of points) byN.set(p.notional_usdt, p);
    st.depth = [...byN.values()].sort(
      (a, b) => a.notional_usdt - b.notional_usdt,
    );
  }
}

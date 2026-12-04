import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import type { Creds } from "./credentials.js";
import {
  fetchBingxDeposits,
  fetchBingxFills,
  fetchBingxWithdrawals,
} from "./exchanges/bingx.js";
import {
  fetchBybitDeposits,
  fetchBybitFills,
  fetchBybitWithdrawals,
} from "./exchanges/bybit.js";
import {
  fetchGateDeposits,
  fetchGateFills,
  fetchGateWithdrawals,
} from "./exchanges/gate.js";
import {
  fetchOkxDeposits,
  fetchOkxFills,
  fetchOkxWithdrawals,
} from "./exchanges/okx.js";
import {
  fetchKucoinDeposits,
  fetchKucoinFills,
  fetchKucoinWithdrawals,
} from "./exchanges/kucoin.js";
import {
  fetchBitunixDeposits,
  fetchBitunixFills,
  fetchBitunixWithdrawals,
} from "./exchanges/bitunix.js";
import {
  fetchCoinwDeposits,
  fetchCoinwFills,
  fetchCoinwWithdrawals,
} from "./exchanges/coinw.js";
import {
  fetchPhemexDeposits,
  fetchPhemexFills,
  fetchPhemexWithdrawals,
} from "./exchanges/phemex.js";
import {
  fetchXtDeposits,
  fetchXtFills,
  fetchXtWithdrawals,
} from "./exchanges/xt.js";
import {
  fetchBlofinDeposits,
  fetchBlofinFills,
  fetchBlofinWithdrawals,
} from "./exchanges/blofin.js";
import {
  loadPollState,
  savePollState,
  upsertDeposits,
  upsertFills,
  upsertWithdrawals,
  type PollKind,
} from "./store.js";

function windowMs(
  lookbackDays: number,
  cursor: Record<string, unknown>,
  maxSpanDays: number,
): { fromMs: number; toMs: number } {
  const toMs = Date.now();
  const overlapMs = 2 * 60 * 60 * 1000; // 2h overlap to catch late updates
  const defaultFrom = toMs - lookbackDays * 24 * 60 * 60 * 1000;
  const cursorFrom = Number(cursor.fromMs);
  let fromMs =
    Number.isFinite(cursorFrom) && cursorFrom > 0
      ? Math.max(defaultFrom, cursorFrom - overlapMs)
      : defaultFrom;
  const maxSpan = maxSpanDays * 24 * 60 * 60 * 1000;
  if (toMs - fromMs > maxSpan) fromMs = toMs - maxSpan;
  return { fromMs, toMs };
}

async function runKind(
  db: pg.Pool,
  exchange: ExchangeId,
  kind: PollKind,
  lookbackDays: number,
  maxSpanDays: number,
  fetch: (fromMs: number, toMs: number) => Promise<number>,
): Promise<void> {
  const state = await loadPollState(db, exchange, kind);
  const { fromMs, toMs } = windowMs(lookbackDays, state.cursor, maxSpanDays);
  try {
    const n = await fetch(fromMs, toMs);
    await savePollState(db, exchange, kind, {
      cursor: { fromMs: toMs - 60_000, toMs },
      error: null,
      rowsDelta: n,
    });
    console.log(
      `[outcome] ${exchange}/${kind} upserted≈${n} window=${new Date(fromMs).toISOString()}..${new Date(toMs).toISOString()}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[outcome] ${exchange}/${kind} failed: ${msg}`);
    await savePollState(db, exchange, kind, { error: msg.slice(0, 500) });
  }
}

export async function pollExchange(
  db: pg.Pool,
  exchange: ExchangeId,
  creds: Creds,
  lookbackDays: number,
  symbols: string[],
): Promise<void> {
  switch (exchange) {
    case "bybit":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchBybitFills(creds, from, to);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBybitWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBybitDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "gate":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchGateFills(creds, from, to);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchGateWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchGateDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "bingx":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchBingxFills(creds, symbols, from, to);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBingxWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBingxDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "okx":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchOkxFills(creds, from, to);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchOkxWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchOkxDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "kucoin":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchKucoinFills(creds, from, to);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchKucoinWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchKucoinDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "bitunix":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchBitunixFills(creds, from, to, symbols);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBitunixWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBitunixDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "coinw":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchCoinwFills(creds, from, to, symbols);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchCoinwWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchCoinwDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "phemex":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchPhemexFills(creds, from, to, symbols);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchPhemexWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchPhemexDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "xt":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchXtFills(creds, from, to, symbols);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchXtWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchXtDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
    case "blofin":
      await runKind(db, exchange, "fills", lookbackDays, 7, async (from, to) => {
        const legs = await fetchBlofinFills(creds, from, to, symbols);
        return upsertFills(db, legs);
      });
      await runKind(db, exchange, "withdrawals", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBlofinWithdrawals(creds, from, to);
        return upsertWithdrawals(db, legs);
      });
      await runKind(db, exchange, "deposits", lookbackDays, 30, async (from, to) => {
        const legs = await fetchBlofinDeposits(creds, from, to);
        return upsertDeposits(db, legs);
      });
      break;
  }
}

import type { ExchangeId } from "@cad/shared";
import type pg from "pg";
import { loadWalletCredentials } from "./credentials.js";
import * as bybit from "./bybit.js";
import * as gate from "./gate.js";
import * as bingx from "./bingx.js";
import * as okx from "./okx.js";
import * as kucoin from "./kucoin.js";
import * as bitunix from "./bitunix.js";
import * as coinw from "./coinw.js";
import * as phemex from "./phemex.js";
import * as xt from "./xt.js";
import * as blofin from "./blofin.js";
import type {
  DepositAddress,
  WalletCreds,
  WithdrawRequest,
  WithdrawResult,
  WithdrawStatus,
} from "./types.js";
import { WalletApiError } from "./types.js";

export { WalletApiError, type DepositAddress, type WithdrawResult, type WithdrawStatus } from "./types.js";

async function requireCreds(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
): Promise<WalletCreds> {
  const creds = await loadWalletCredentials(db, masterKey, exchange);
  if (!creds) throw new WalletApiError(`Нет ключей для ${exchange}`);
  return creds;
}

export async function walletGetDepositAddress(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  asset: string,
  network: string,
): Promise<DepositAddress> {
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.getDepositAddress(creds, asset, network);
    case "gate":
      return gate.getDepositAddress(creds, asset, network);
    case "bingx":
      return bingx.getDepositAddress(creds, asset, network);
    case "okx":
      return okx.getDepositAddress(creds, asset, network);
    case "kucoin":
      return kucoin.getDepositAddress(creds, asset, network);
    case "bitunix":
      return bitunix.getDepositAddress(creds, asset, network);
    case "coinw":
      return coinw.getDepositAddress(creds, asset, network);
    case "phemex":
      return phemex.getDepositAddress(creds, asset, network);
    case "xt":
      return xt.getDepositAddress(creds, asset, network);
    case "blofin":
      return blofin.getDepositAddress(creds, asset, network);
  }
}

export async function walletWithdrawUsdt(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  req: WithdrawRequest,
): Promise<WithdrawResult> {
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.withdrawUsdt(creds, req);
    case "gate":
      return gate.withdrawUsdt(creds, req);
    case "bingx":
      return bingx.withdrawUsdt(creds, req);
    case "okx":
      return okx.withdrawUsdt(creds, req);
    case "kucoin":
      return kucoin.withdrawUsdt(creds, req);
    case "bitunix":
      return bitunix.withdrawUsdt(creds, req);
    case "coinw":
      return coinw.withdrawUsdt(creds, req);
    case "phemex":
      return phemex.withdrawUsdt(creds, req);
    case "xt":
      return xt.withdrawUsdt(creds, req);
    case "blofin":
      return blofin.withdrawUsdt(creds, req);
  }
}

export async function walletGetWithdrawStatus(
  db: pg.Pool,
  masterKey: string,
  exchange: ExchangeId,
  withdrawId: string,
): Promise<WithdrawStatus> {
  const creds = await requireCreds(db, masterKey, exchange);
  switch (exchange) {
    case "bybit":
      return bybit.getWithdrawStatus(creds, withdrawId);
    case "gate":
      return gate.getWithdrawStatus(creds, withdrawId);
    case "bingx":
      return bingx.getWithdrawStatus(creds, withdrawId);
    case "okx":
      return okx.getWithdrawStatus(creds, withdrawId);
    case "kucoin":
      return kucoin.getWithdrawStatus(creds, withdrawId);
    case "bitunix":
      return bitunix.getWithdrawStatus(creds, withdrawId);
    case "coinw":
      return coinw.getWithdrawStatus(creds, withdrawId);
    case "phemex":
      return phemex.getWithdrawStatus(creds, withdrawId);
    case "xt":
      return xt.getWithdrawStatus(creds, withdrawId);
    case "blofin":
      return blofin.getWithdrawStatus(creds, withdrawId);
  }
}

export function makeRebalanceClientId(tradeId: string, exchange: ExchangeId): string {
  const hex = tradeId.replace(/-/g, "").slice(0, 20);
  return `rb${exchange.slice(0, 2)}${hex}`.slice(0, 32);
}

/** BingX: pull Fund → Spot when Spot USDT is short for a live buy. */
export async function walletEnsureBingxSpotUsdt(
  db: pg.Pool,
  masterKey: string,
  needUsdt: number,
): Promise<{ spotFree: number; transferred: number }> {
  const creds = await requireCreds(db, masterKey, "bingx");
  return bingx.ensureBingxSpotUsdt(creds, needUsdt);
}

/** BingX: pull any asset Fund → Spot (sell venue after deposit → Fund). */
export async function walletEnsureBingxSpotAsset(
  db: pg.Pool,
  masterKey: string,
  asset: string,
  needQty: number,
): Promise<{ spotFree: number; transferred: number }> {
  const creds = await requireCreds(db, masterKey, "bingx");
  return bingx.ensureBingxSpotAsset(creds, asset, needQty);
}

/** BloFin: pull Funding → Spot when Spot USDT is short for a live buy. */
export async function walletEnsureBlofinSpotUsdt(
  db: pg.Pool,
  masterKey: string,
  needUsdt: number,
): Promise<{ spotFree: number; transferred: number }> {
  const creds = await requireCreds(db, masterKey, "blofin");
  return blofin.ensureSpotUsdt(creds, needUsdt);
}

/** BloFin: pull Funding → Spot (sell venue after deposit → Funding). */
export async function walletEnsureBlofinSpotAsset(
  db: pg.Pool,
  masterKey: string,
  asset: string,
  needQty: number,
): Promise<{ spotFree: number; transferred: number }> {
  const creds = await requireCreds(db, masterKey, "blofin");
  return blofin.ensureSpotForTrade(creds, asset, needQty);
}

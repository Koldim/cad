import type { ExchangeId } from "@cad/shared";

export type WalletCreds = {
  exchange: ExchangeId;
  apiKey: string;
  apiSecret: string;
  passphrase: string | null;
};

export type DepositAddress = {
  exchange: ExchangeId;
  asset: string;
  network: string;
  networkRaw: string;
  address: string;
  tag: string | null;
};

export type WithdrawRequest = {
  asset: string;
  network: string;
  networkRaw: string;
  address: string;
  tag?: string | null;
  amount: number;
  /** Idempotency key where supported */
  clientRequestId?: string;
};

export type WithdrawResult = {
  exchange: ExchangeId;
  withdrawId: string;
  status: string;
  amount: number;
  fee: number | null;
  txId: string | null;
};

export type WithdrawStatus = {
  withdrawId: string;
  status: "pending" | "success" | "failed" | "unknown";
  rawStatus: string;
  txId: string | null;
};

export class WalletApiError extends Error {
  constructor(
    message: string,
    readonly code?: string | number,
  ) {
    super(message);
    this.name = "WalletApiError";
  }
}

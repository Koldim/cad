/** Avoid circular import with index.ts — mirror ExchangeId. */
export type WalletExchangeId =
  | "bybit"
  | "gate"
  | "bingx"
  | "okx"
  | "kucoin"
  | "bitunix"
  | "coinw"
  | "phemex"
  | "xt"
  | "blofin";

/** Normalized chain id used for matching buy→sell routes. */
export type NetworkId = string;

/** Default hard cap on network withdraw fee (USDT) for micro-budget routes. */
export const DEFAULT_ROUTE_MAX_FEE_USDT = 0.5;

export interface WalletNetworkStatus {
  /** Normalized id (e.g. arbitrum, bsc, erc20). */
  network: NetworkId;
  /** Raw CEX chain code. */
  network_raw: string;
  /** Operator-facing label. */
  network_label: string;
  deposit_enabled: boolean;
  withdraw_enabled: boolean;
  /** Withdraw fee in coin units (null if unknown). */
  withdraw_fee: number | null;
  withdraw_min: number | null;
}

export interface WalletAssetStatus {
  exchange: WalletExchangeId;
  asset: string;
  networks: WalletNetworkStatus[];
  ts: number;
  ttl_ms: number;
  stale: boolean;
  mode: "live" | "mock";
}

export type TransferRouteReason =
  | "ok"
  | "withdraw_closed"
  | "deposit_closed"
  | "no_common_network"
  | "fee_too_high"
  | "below_withdraw_min"
  | "stale"
  | "unknown";

export interface TransferRoute {
  asset: string;
  network: NetworkId;
  network_label: string;
  network_raw_buy?: string;
  network_raw_sell?: string;
  buy_exchange: WalletExchangeId;
  sell_exchange: WalletExchangeId;
  ok: boolean;
  reason: TransferRouteReason;
  withdraw_fee: number | null;
  fee_usdt: number | null;
  /** Min withdraw in coin units on buy exchange (null if unknown). */
  withdraw_min: number | null;
}

/** Map noisy CEX chain codes → normalized id + RU/EN label. */
const NETWORK_ALIASES: Array<{
  id: NetworkId;
  label: string;
  aliases: string[];
}> = [
  {
    id: "arbitrum",
    label: "Arbitrum One",
    aliases: [
      "ARBITRUM",
      "ARBITRUMONE",
      "ARBITRUM_ONE",
      "ARB",
      "ARBI",
      "ARBEVM",
      "ARBONE",
    ],
  },
  {
    id: "optimism",
    label: "Optimism",
    aliases: ["OPTIMISM", "OP", "OPETH", "OVM"],
  },
  {
    id: "base",
    label: "Base",
    aliases: ["BASE", "BASEETH"],
  },
  {
    id: "bsc",
    label: "BNB Smart Chain",
    aliases: ["BSC", "BNB", "BEP20", "BINANCESMARTCHAIN", "BNBBSC"],
  },
  {
    id: "polygon",
    label: "Polygon",
    aliases: ["POLYGON", "MATIC", "MATICPOS", "POL"],
  },
  {
    id: "erc20",
    label: "Ethereum (ERC-20)",
    aliases: ["ETH", "ERC20", "ETHEREUM", "ETHER"],
  },
  {
    id: "trc20",
    label: "Tron (TRC-20)",
    aliases: ["TRX", "TRC20", "TRON"],
  },
  {
    id: "solana",
    label: "Solana",
    aliases: ["SOL", "SOLANA", "SPL"],
  },
  {
    id: "ton",
    label: "TON",
    aliases: ["TON", "TONCOIN", "TONV2"],
  },
  {
    id: "avalanche",
    label: "Avalanche C-Chain",
    aliases: [
      "AVAX",
      "AVAXC",
      "AVALANCHE",
      "CCHAIN",
      "AVAX_C",
      "CAVAX",
      "AVALANCHEC",
      "AVALANCHECCHAIN",
      "AVAXAVALANCHECCHAIN",
    ],
  },
  {
    id: "avalanche_x",
    label: "Avalanche X-Chain",
    aliases: ["XAVAX", "AVALANCHEX", "AVAXAVALANCHEXCHAIN"],
  },
  {
    id: "bitcoin",
    label: "Bitcoin",
    aliases: ["BTC", "BITCOIN"],
  },
  {
    id: "lightning",
    label: "Lightning",
    aliases: ["BTCLN", "LIGHTNING", "LN"],
  },
  {
    id: "near",
    label: "NEAR",
    aliases: ["NEAR"],
  },
  {
    id: "aptos",
    label: "Aptos",
    aliases: ["APT", "APTOS"],
  },
  {
    id: "sui",
    label: "Sui",
    aliases: ["SUI"],
  },
  {
    id: "cosmos",
    label: "Cosmos",
    aliases: ["ATOM", "COSMOS"],
  },
  // Native / L1 assets — CEX codes diverge (OKX long name vs Bybit ticker).
  {
    id: "hedera",
    label: "Hedera",
    aliases: ["HBAR", "HEDERA", "HBARHEDERA"],
  },
  {
    id: "ada",
    label: "Cardano",
    aliases: ["ADA", "CARDANO", "ADACARDANO"],
  },
  {
    id: "algo",
    label: "Algorand",
    aliases: ["ALGO", "ALGORAND", "ALGOALGORAND"],
  },
  {
    id: "doge",
    label: "Dogecoin",
    aliases: ["DOGE", "DOGECOIN", "DOGEDOGECOIN"],
  },
  {
    id: "ltc",
    label: "Litecoin",
    aliases: ["LTC", "LITECOIN", "LTCLITECOIN"],
  },
  {
    id: "fil",
    label: "Filecoin",
    // Native Filecoin only — do NOT fold FEVM here (0x addrs ≠ Bybit FIL chain).
    aliases: ["FIL", "FILECOIN", "FILFILECOIN"],
  },
  {
    id: "fevm",
    label: "Filecoin EVM",
    aliases: ["FEVM", "FILEVM", "FILFEVM", "FIL-FEVM"],
  },
  {
    id: "icp",
    label: "Internet Computer",
    aliases: ["ICP", "DFINITY", "ICPDFINITY"],
  },
  {
    id: "inj",
    label: "Injective",
    aliases: ["INJ", "INJINJ"],
  },
  {
    id: "polkadot_assethub",
    label: "Polkadot Asset Hub",
    aliases: [
      "DOTAH",
      "DOTSM",
      "DOTASSETHUB",
      "ASSETHUBPOLKADOT",
      "DOTASSETHUBPOLKADOT",
    ],
  },
  {
    id: "brc20",
    label: "BRC-20",
    aliases: ["BRC20", "BTCBRC", "ORDIBRC20"],
  },
  {
    id: "celestia",
    label: "Celestia",
    aliases: ["TIA", "CELESTIA"],
  },
  {
    id: "stx",
    label: "Stacks",
    aliases: ["STX", "STACKS"],
  },
  {
    id: "xrp",
    label: "XRP Ledger",
    aliases: ["XRP", "RIPPLE", "XRPL"],
  },
];

function stripNoise(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/NETWORK$/g, "")
    .replace(/CHAIN$/g, "");
}

export function normalizeNetwork(raw: string): {
  network: NetworkId;
  network_label: string;
} {
  const key = stripNoise(raw);
  for (const row of NETWORK_ALIASES) {
    if (row.aliases.some((a) => stripNoise(a) === key) || stripNoise(row.id) === key) {
      return { network: row.id, network_label: row.label };
    }
  }
  // CEX often prefixes asset: "UNI-ERC20", "WLD-Optimism", "HBAR-Hedera".
  // Match longest known alias/id as a suffix of the stripped key.
  let best: { id: NetworkId; label: string; len: number } | null = null;
  for (const row of NETWORK_ALIASES) {
    const tokens = [row.id, ...row.aliases];
    for (const t of tokens) {
      const ak = stripNoise(t);
      if (!ak || ak.length < 2) continue;
      if (key === ak || key.endsWith(ak)) {
        if (!best || ak.length > best.len) {
          best = { id: row.id, label: row.label, len: ak.length };
        }
      }
    }
  }
  if (best) {
    return { network: best.id, network_label: best.label };
  }
  // Fallback: keep raw lowercased token
  const fallback = key.toLowerCase() || raw.toLowerCase();
  return { network: fallback, network_label: raw };
}

export function walletKey(exchange: WalletExchangeId, asset: string): string {
  return `${exchange}:${asset.toUpperCase()}`;
}

export function isWalletFresh(
  row: WalletAssetStatus | null | undefined,
  now = Date.now(),
): boolean {
  if (!row) return false;
  if (row.stale) return false;
  if (!(row.ts > 0)) return false;
  return now - row.ts <= row.ttl_ms;
}

function feeToUsdt(
  feeCoin: number | null,
  priceUsdt: number | null | undefined,
): number | null {
  if (feeCoin == null || priceUsdt == null || !(priceUsdt > 0)) return null;
  return feeCoin * priceUsdt;
}

/**
 * Pick best common network: withdraw enabled on buy exchange,
 * deposit enabled on sell exchange. Prefer lowest known fee.
 * Optional: drop networks above maxFeeUsdt or below withdraw_min for notional.
 */
export function pickTransferRoute(params: {
  asset: string;
  buyExchange: WalletExchangeId;
  sellExchange: WalletExchangeId;
  buyWallet: WalletAssetStatus | null | undefined;
  sellWallet: WalletAssetStatus | null | undefined;
  /** Mid/VWAP for fee → USDT conversion and qty from notional. */
  priceUsdt?: number | null;
  /** Planned circle size — used for withdraw_min gate. */
  notionalUsdt?: number | null;
  /**
   * Hard cap on fee_usdt. Null/undefined = no cap.
   * Unknown fee (null) is kept; only known fees above cap are dropped.
   */
  maxFeeUsdt?: number | null;
  now?: number;
}): TransferRoute {
  const {
    asset,
    buyExchange,
    sellExchange,
    buyWallet,
    sellWallet,
    priceUsdt,
    notionalUsdt,
    maxFeeUsdt,
    now = Date.now(),
  } = params;

  const base = {
    asset: asset.toUpperCase(),
    network: "",
    network_label: "",
    buy_exchange: buyExchange,
    sell_exchange: sellExchange,
    ok: false,
    withdraw_fee: null as number | null,
    fee_usdt: null as number | null,
    withdraw_min: null as number | null,
  };

  if (!buyWallet || !sellWallet) {
    return { ...base, reason: "unknown" };
  }
  // Demo fixtures must never look like a real open route.
  if (buyWallet.mode === "mock" || sellWallet.mode === "mock") {
    return { ...base, reason: "unknown" };
  }
  if (!isWalletFresh(buyWallet, now) || !isWalletFresh(sellWallet, now)) {
    return { ...base, reason: "stale" };
  }

  // Index under stored id + normalized(raw) + normalized(stored) so that:
  // - hedera↔hbar aliases match
  // - "UNI-ERC20" raw still meets bybit "ETH"/erc20 (suffix alias)
  const indexNets = (
    nets: WalletNetworkStatus[],
  ): Map<string, WalletNetworkStatus> => {
    const map = new Map<string, WalletNetworkStatus>();
    for (const n of nets) {
      const keys = new Set<string>([
        n.network,
        normalizeNetwork(n.network).network,
        normalizeNetwork(n.network_raw || n.network).network,
      ]);
      for (const k of keys) {
        if (k) map.set(k, n);
      }
    }
    return map;
  };
  const buyByNet = indexNets(buyWallet.networks);
  const sellByNet = indexNets(sellWallet.networks);
  const common = [...buyByNet.keys()].filter((id) => sellByNet.has(id));

  if (!common.length) {
    return { ...base, reason: "no_common_network" };
  }

  type Cand = {
    network: string;
    label: string;
    rawBuy: string;
    rawSell: string;
    fee: number | null;
    feeUsdt: number | null;
    withdrawMin: number | null;
    buyOk: boolean;
    sellOk: boolean;
  };
  const cands: Cand[] = [];
  for (const id of common) {
    const b = buyByNet.get(id)!;
    const s = sellByNet.get(id)!;
    cands.push({
      network: id,
      label: b.network_label || s.network_label,
      rawBuy: b.network_raw,
      rawSell: s.network_raw,
      fee: b.withdraw_fee,
      feeUsdt: feeToUsdt(b.withdraw_fee, priceUsdt),
      withdrawMin: b.withdraw_min,
      buyOk: b.withdraw_enabled,
      sellOk: s.deposit_enabled,
    });
  }

  const open = cands.filter((c) => c.buyOk && c.sellOk);
  if (!open.length) {
    const anyBuyClosed = cands.every((c) => !c.buyOk);
    const anySellClosed = cands.every((c) => !c.sellOk);
    if (anyBuyClosed) {
      return {
        ...base,
        reason: "withdraw_closed",
        network: cands[0]!.network,
        network_label: cands[0]!.label,
        withdraw_min: cands[0]!.withdrawMin,
      };
    }
    if (anySellClosed) {
      return {
        ...base,
        reason: "deposit_closed",
        network: cands[0]!.network,
        network_label: cands[0]!.label,
        withdraw_min: cands[0]!.withdrawMin,
      };
    }
    return {
      ...base,
      reason: "no_common_network",
      network: cands[0]!.network,
      network_label: cands[0]!.label,
      withdraw_min: cands[0]!.withdrawMin,
    };
  }

  const cap =
    maxFeeUsdt != null && Number.isFinite(maxFeeUsdt) && maxFeeUsdt >= 0
      ? maxFeeUsdt
      : null;

  const afterFee =
    cap == null
      ? open
      : open.filter((c) => c.feeUsdt == null || c.feeUsdt <= cap + 1e-12);

  const qty =
    notionalUsdt != null &&
    Number.isFinite(notionalUsdt) &&
    notionalUsdt > 0 &&
    priceUsdt != null &&
    priceUsdt > 0
      ? notionalUsdt / priceUsdt
      : null;

  const afterMin =
    qty == null
      ? afterFee
      : afterFee.filter(
          (c) => c.withdrawMin == null || qty + 1e-12 >= c.withdrawMin,
        );

  if (afterMin.length) {
    afterMin.sort((a, b) => {
      const fa = a.fee == null ? Number.POSITIVE_INFINITY : a.fee;
      const fb = b.fee == null ? Number.POSITIVE_INFINITY : b.fee;
      return fa - fb;
    });
    const best = afterMin[0]!;
    return {
      ...base,
      network: best.network,
      network_label: best.label,
      network_raw_buy: best.rawBuy,
      network_raw_sell: best.rawSell,
      ok: true,
      reason: "ok",
      withdraw_fee: best.fee,
      fee_usdt: best.feeUsdt,
      withdraw_min: best.withdrawMin,
    };
  }

  // Open networks existed but micro-budget filters emptied the set.
  const hint = open[0]!;
  if (afterFee.length === 0) {
    return {
      ...base,
      reason: "fee_too_high",
      network: hint.network,
      network_label: hint.label,
      withdraw_fee: hint.fee,
      fee_usdt: hint.feeUsdt,
      withdraw_min: hint.withdrawMin,
    };
  }
  return {
    ...base,
    reason: "below_withdraw_min",
    network: hint.network,
    network_label: hint.label,
    withdraw_fee: hint.fee,
    fee_usdt: hint.feeUsdt,
    withdraw_min: hint.withdrawMin,
  };
}

export function tokenBaseFromSymbol(symbol: string): string {
  return (symbol.split("/")[0] ?? symbol).toUpperCase();
}

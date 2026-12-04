/**
 * CHAMPION_HARDEN helpers: dual books, size ladder, harden gates.
 */
import type { Redis } from "ioredis";
import type { CadProcess } from "./autopilotProcesses.js";
import type { RegimeName } from "./autopilotRegime.js";

export type ChampionBook = "careful" | "risky";
export type SizeStage = "S0" | "S2" | "S3" | "S4";

export type ChampionConfig = {
  enabled: boolean;
  stage: SizeStage;
  carefulFloorNet: number;
  riskyFloorNet: number;
  carefulStickyMs: number;
  riskyStickyMs: number;
  carefulFixed: number;
  riskyFixed: number;
  carefulLo: number;
  carefulHi: number;
  riskyLo: number;
  riskyHi: number;
  riskySlotFrac: number;
  riskyLocalHaltMs: number;
  reentryCooldownMs: number;
  deployCapUsdt: number;
  assetLock: boolean;
  exchMutex: boolean;
  bgProbeStickyMs: number;
  bgWindowMin: number;
  slotPool: number;
};

const STAGE_CAPS: Record<
  SizeStage,
  { carefulHi: number; riskyHi: number; useDepth: boolean }
> = {
  S0: { carefulHi: 400, riskyHi: 120, useDepth: false },
  S2: { carefulHi: 2000, riskyHi: 500, useDepth: true },
  S3: { carefulHi: 5000, riskyHi: 2000, useDepth: true },
  S4: { carefulHi: 10000, riskyHi: 2000, useDepth: true },
};

function num(map: Map<string, unknown>, key: string, d: number): number {
  const n = Number(map.get(key));
  return Number.isFinite(n) ? n : d;
}

function bool(map: Map<string, unknown>, key: string, d: boolean): boolean {
  const v = map.get(key);
  if (v === true || v === false) return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return d;
}

function parseStage(v: unknown): SizeStage {
  const s = String(v ?? "S0").replace(/"/g, "");
  if (s === "S2" || s === "S3" || s === "S4" || s === "S0") return s;
  return "S0";
}

export function loadChampionConfig(
  settings: Map<string, unknown>,
): ChampionConfig {
  const stage = parseStage(settings.get("autopilot_size_stage"));
  const caps = STAGE_CAPS[stage];
  const carefulHi = num(
    settings,
    "autopilot_careful_hi_usdt",
    caps.carefulHi,
  );
  const riskyHi = num(settings, "autopilot_risky_hi_usdt", caps.riskyHi);
  return {
    enabled: bool(settings, "autopilot_champion_enabled", true),
    stage,
    carefulFloorNet: num(settings, "autopilot_careful_floor_net_pct", 0.95),
    riskyFloorNet: num(settings, "autopilot_risky_floor_net_pct", 0.75),
    carefulStickyMs: Math.max(
      0,
      num(settings, "autopilot_careful_sticky_ms", 40_000),
    ),
    riskyStickyMs: Math.max(
      0,
      num(settings, "autopilot_risky_sticky_ms", 25_000),
    ),
    carefulFixed: num(settings, "autopilot_careful_fixed_usdt", 400),
    riskyFixed: num(settings, "autopilot_risky_fixed_usdt", 120),
    carefulLo: num(settings, "autopilot_careful_lo_usdt", 100),
    carefulHi: caps.useDepth ? carefulHi : num(settings, "autopilot_careful_fixed_usdt", 400),
    riskyLo: num(settings, "autopilot_risky_lo_usdt", 100),
    riskyHi: caps.useDepth ? riskyHi : num(settings, "autopilot_risky_fixed_usdt", 120),
    riskySlotFrac: Math.min(
      1,
      Math.max(0.05, num(settings, "autopilot_risky_slot_frac", 0.3)),
    ),
    riskyLocalHaltMs: Math.max(
      0,
      num(settings, "autopilot_risky_local_halt_ms", 1_800_000),
    ),
    reentryCooldownMs: Math.max(
      0,
      num(settings, "autopilot_reentry_cooldown_ms", 900_000),
    ),
    deployCapUsdt: Math.max(0, num(settings, "autopilot_deploy_cap_usdt", 21_000)),
    assetLock: bool(settings, "autopilot_asset_lock", true),
    exchMutex: bool(settings, "autopilot_exch_mutex", true),
    bgProbeStickyMs: Math.max(
      5_000,
      num(settings, "autopilot_bg_probe_sticky_ms", 45_000),
    ),
    bgWindowMin: Math.max(10, num(settings, "autopilot_bg_window_min", 60)),
    slotPool: Math.max(
      1,
      Math.min(12, num(settings, "autopilot_max_concurrent", 12)),
    ),
  };
}

export function stageUsesDepth(stage: SizeStage): boolean {
  return STAGE_CAPS[stage].useDepth;
}

export type BookThresholds = {
  carefulNeed: number;
  carefulStickyMs: number;
  riskyNeed: number | null;
  riskyStickyMs: number;
  toxic: boolean;
  regime: RegimeName;
};

/** Dual floors on top of BG base (sticky_s from regime is seconds). */
export function bookThresholds(
  cfg: ChampionConfig,
  baseMinNet: number,
  baseStickyS: number,
  regime: RegimeName,
): BookThresholds {
  const toxic = regime === "toxic" || regime === "toxic_hold";
  let carefulNeed = Math.max(cfg.carefulFloorNet, baseMinNet);
  let carefulStickyMs = Math.max(cfg.carefulStickyMs, baseStickyS * 1000);
  if (toxic) {
    carefulNeed = Math.max(carefulNeed, 1.15);
    carefulStickyMs = Math.max(carefulStickyMs, 60_000);
  }

  let riskyNeed: number | null;
  let riskyStickyMs = cfg.riskyStickyMs;
  if (toxic) {
    riskyNeed = null;
  } else if (regime === "quiet" || regime === "dead") {
    riskyNeed = cfg.riskyFloorNet;
  } else if (regime === "spike") {
    riskyNeed = Math.max(cfg.riskyFloorNet, baseMinNet - 0.1);
  } else {
    riskyNeed = Math.max(
      cfg.riskyFloorNet,
      Math.min(baseMinNet, 1.0) - 0.05,
    );
    riskyStickyMs = Math.max(riskyStickyMs, baseStickyS * 1000 - 10_000);
  }

  return {
    carefulNeed,
    carefulStickyMs,
    riskyNeed,
    riskyStickyMs,
    toxic,
    regime,
  };
}

/** Clamp suggested size into book band; S0 uses fixed. */
export function clampBookAmount(
  cfg: ChampionConfig,
  book: ChampionBook,
  suggested: number,
): number {
  if (!stageUsesDepth(cfg.stage)) {
    return book === "careful" ? cfg.carefulFixed : cfg.riskyFixed;
  }
  const lo = book === "careful" ? cfg.carefulLo : cfg.riskyLo;
  const hi = book === "careful" ? cfg.carefulHi : cfg.riskyHi;
  if (!(suggested > 0)) return 0;
  if (suggested + 1e-9 < lo) return 0;
  return Math.min(suggested, hi);
}

function activeProcs(processes: CadProcess[]): CadProcess[] {
  return processes.filter(
    (p) =>
      p.kind === "veto_pending" ||
      p.kind === "guided_round" ||
      p.kind === "aborting",
  );
}

export function processBook(p: CadProcess): ChampionBook | null {
  const b = (p.meta as { book?: string } | undefined)?.book;
  if (b === "careful" || b === "risky") return b;
  // Legacy / unknown → treat as careful (counts toward pool, not risky quota).
  return "careful";
}

export function hasAssetLock(
  processes: CadProcess[],
  asset: string,
  exceptProcessId?: string,
): boolean {
  const a = asset.toUpperCase();
  return activeProcs(processes).some((p) => {
    if (exceptProcessId && p.id === exceptProcessId) return false;
    const pa = (p.symbol.split("/")[0] ?? p.symbol).toUpperCase();
    return pa === a;
  });
}

/** Careful-held venues block Risky on same buy/sell (cross-exch mutex). */
export function hasVenueMutex(
  processes: CadProcess[],
  buy: string,
  sell: string,
  exceptProcessId?: string,
): boolean {
  const b = buy.toLowerCase();
  const s = sell.toLowerCase();
  return activeProcs(processes).some((p) => {
    if (exceptProcessId && p.id === exceptProcessId) return false;
    if (processBook(p) !== "careful") return false;
    const pb = p.buy_exchange.toLowerCase();
    const ps = p.sell_exchange.toLowerCase();
    return b === pb || b === ps || s === pb || s === ps;
  });
}

export function countRiskySlots(processes: CadProcess[]): number {
  return activeProcs(processes).filter((p) => processBook(p) === "risky")
    .length;
}

export function maxRiskySlots(cfg: ChampionConfig): number {
  return Math.max(1, Math.floor(cfg.slotPool * cfg.riskySlotFrac));
}

export function deployedUsdt(processes: CadProcess[]): number {
  return activeProcs(processes).reduce(
    (sum, p) => sum + Math.max(0, Number(p.amount_usdt) || 0),
    0,
  );
}

export const RISKY_HALT_KEY = "autopilot:risky_halt_until";

export async function isRiskyLocalHalt(redis: Redis): Promise<boolean> {
  const raw = await redis.get(RISKY_HALT_KEY);
  if (!raw) return false;
  const until = Number(raw);
  return Number.isFinite(until) && Date.now() < until;
}

export async function setRiskyLocalHalt(
  redis: Redis,
  ttlMs: number,
): Promise<void> {
  if (!(ttlMs > 0)) return;
  const until = Date.now() + ttlMs;
  const sec = Math.max(1, Math.ceil(ttlMs / 1000));
  await redis.set(RISKY_HALT_KEY, String(until), "EX", sec);
}

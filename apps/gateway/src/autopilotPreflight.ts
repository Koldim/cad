/**
 * Preflight before long Armed sessions — catch known failure modes without
 * burning hours of identical buy/whitelist fails.
 */
import { EXCHANGE_IDS, RedisKeys, parseAutopilotPolicy } from "@cad/shared";
import type { Redis } from "ioredis";
import type pg from "pg";
import { getAutopilotRuntime } from "./autopilotTick.js";

export type PreflightCheck = {
  id: string;
  ok: boolean;
  severity: "block" | "warn";
  title: string;
  detail: string;
  fix?: string;
};

export type PreflightReport = {
  ok: boolean;
  blocked: boolean;
  checked_at: number;
  checks: PreflightCheck[];
};

function numSetting(
  map: Map<string, unknown>,
  key: string,
  d: number,
): number {
  const n = Number(map.get(key));
  return Number.isFinite(n) ? n : d;
}

type AggEx = {
  free_usdt?: number;
  assets?: Array<{ asset: string; free: number }>;
};

async function readBalancesAgg(redis: Redis): Promise<{
  exchanges: Partial<Record<string, AggEx>>;
} | null> {
  const raw = await redis.get(RedisKeys.balancesAggregate);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as {
      exchanges: Partial<Record<string, AggEx>>;
    };
  } catch {
    return null;
  }
}

function cashUsdt(ex: AggEx | undefined): number {
  const row = ex?.assets?.find((a) => a.asset.toUpperCase() === "USDT");
  return Math.max(0, Number(row?.free) || 0);
}

/** Run Autopilot preflight (read-only). */
export async function runAutopilotPreflight(params: {
  db: pg.Pool;
  redis: Redis;
  settings: Map<string, unknown>;
}): Promise<PreflightReport> {
  const { db, redis, settings } = params;
  const checks: PreflightCheck[] = [];
  const policy = parseAutopilotPolicy(settings.get("autopilot_policy"));
  const learning = policy === "learning";
  const aesMin = numSetting(
    settings,
    "autopilot_aes_min_score",
    learning ? 48 : 70,
  );
  const feeBuf = Math.max(
    0,
    numSetting(settings, "autopilot_fee_buffer_usdt", 2),
  );
  const bals = await readBalancesAgg(redis);

  // 1) Learning AES stuck high after burn hardening
  if (learning && aesMin > 50) {
    checks.push({
      id: "learning_aes",
      ok: false,
      severity: "warn",
      title: `AES min = ${aesMin} (Learning обычно 48)`,
      detail: "Высокий порог → редкие старты при жирном edge с AES 41–50.",
      fix: "Переключи Обучение↔Строго↔Обучение или поставь aes_min=48.",
    });
  } else {
    checks.push({
      id: "learning_aes",
      ok: true,
      severity: "warn",
      title: `AES min ${aesMin} · policy ${policy}`,
      detail: "Порог оценки для автозапуска.",
    });
  }

  // 2) Cash USDT vs equity gap (root of OKX "All operations failed")
  const gaps: string[] = [];
  for (const ex of EXCHANGE_IDS) {
    const row = bals?.exchanges?.[ex];
    if (!row) continue;
    const equity = Math.max(0, Number(row.free_usdt) || 0);
    const cash = cashUsdt(row);
    const gap = equity - cash;
    if (gap >= 1 && cash >= 20) {
      gaps.push(
        `${ex}: equity ${equity.toFixed(2)} − cash ${cash.toFixed(2)} = +${gap.toFixed(2)}`,
      );
    }
  }
  if (gaps.length) {
    checks.push({
      id: "cash_vs_equity",
      ok: true,
      severity: "warn",
      title: "Equity > cash USDT на биржах",
      detail: gaps.join(" · "),
      fix: "Сайзинг должен брать cash USDT; перед buy — cap quote. Если снова buy fail на full wallet — баг вернулся.",
    });
  } else {
    checks.push({
      id: "cash_vs_equity",
      ok: true,
      severity: "warn",
      title: "Cash USDT ≈ equity (или мало капитала)",
      detail: "Нет большого зазора dust-альтов.",
    });
  }

  // 3) Runtime candidates: amount must fit cash + feeBuf
  const runtime = getAutopilotRuntime();
  const oversized: string[] = [];
  for (const c of runtime.candidates.slice(0, 8)) {
    if (!c.armable) continue;
    const cash = cashUsdt(bals?.exchanges?.[c.buy_exchange]);
    const need = c.amount_usdt + feeBuf;
    if (need > cash + 1e-6) {
      oversized.push(
        `${c.symbol} ${c.buy_exchange}: amount ${c.amount_usdt.toFixed(1)}+buf ${feeBuf} > cash ${cash.toFixed(2)}`,
      );
    }
  }
  if (oversized.length) {
    checks.push({
      id: "buy_quote_fits_cash",
      ok: false,
      severity: "block",
      title: "Кандидат больше cash USDT на buy",
      detail: oversized.join(" · "),
      fix: "Не включать Авто — почините сайзинг / feeBuf. Иначе снова okx All operations failed.",
    });
  } else {
    checks.push({
      id: "buy_quote_fits_cash",
      ok: true,
      severity: "block",
      title: "Armable размеры влезают в cash USDT",
      detail:
        runtime.armable_n > 0
          ? `armable=${runtime.armable_n}, проверка amount+feeBuf ok`
          : "Сейчас нет armable — ок для preflight.",
    });
  }

  // 4) Recent identical infra storm
  const { rows: storm } = await db.query<{
    n: string;
    sample: string | null;
  }>(
    `SELECT COUNT(*)::text AS n,
            (ARRAY_AGG(left(COALESCE(failure_reason, notes), 80)
              ORDER BY started_at DESC))[1] AS sample
     FROM executed_trades
     WHERE mode = 'live'
       AND started_at > now() - interval '3 hours'
       AND status = 'failed'
       AND (
         failure_reason ILIKE '%All operations failed%'
         OR failure_reason ILIKE '%58207%'
         OR failure_reason ILIKE '%verified address%'
         OR failure_reason ILIKE '%whitelist%'
       )`,
  );
  const stormN = Number(storm[0]?.n ?? 0);
  // Storm was mostly OKX buy oversize (equity vs cash). If cash sizing checks
  // are green, treat as warn — otherwise Armed can never test the buy fix.
  const sizingOk = !checks.some(
    (c) => c.id === "buy_quote_fits_cash" && !c.ok,
  );
  if (stormN >= 3) {
    checks.push({
      id: "infra_storm",
      ok: sizingOk,
      severity: sizingOk ? "warn" : "block",
      title: `Infra fail ×${stormN} за 3ч`,
      detail: storm[0]?.sample ?? "повтор buy/whitelist",
      fix: sizingOk
        ? "Сайзинг cash ок — можно короткий Авто (15–30м) как smoke. Если снова All operations failed — стоп."
        : "Не запускайте длинное Авто, пока amount > cash USDT.",
    });
  } else {
    checks.push({
      id: "infra_storm",
      ok: true,
      severity: "warn",
      title: `Infra fails за 3ч: ${stormN}`,
      detail: "Ок.",
    });
  }

  // 5) Proven coverage for recent fat shadow (okx→bingx style)
  const { rows: fat } = await db.query<{
    symbol: string;
    buy: string;
    sell: string;
    n: string;
  }>(
    `SELECT symbol, buy_exchange AS buy, sell_exchange AS sell, COUNT(*)::text AS n
     FROM autopilot_shadow_log
     WHERE created_at > now() - interval '6 hours'
       AND all_in_net_usdt >= 0.35
       AND aes_score >= 48
     GROUP BY 1, 2, 3
     ORDER BY COUNT(*) DESC
     LIMIT 8`,
  );
  const { loadProvenWithdrawRouteKeys, provenRouteKey } = await import(
    "./withdrawAllowlist.js"
  );
  const proven = await loadProvenWithdrawRouteKeys(db);
  const unproven: string[] = [];
  for (const r of fat) {
    const asset = r.symbol.split("/")[0] ?? "";
    // network unknown in aggregate — check any proven key for asset|buy|sell
    const hit = [...proven].some((k) =>
      k.startsWith(
        `${asset.toUpperCase()}|${r.buy.toLowerCase()}|${r.sell.toLowerCase()}|`,
      ),
    );
    // also try without relying on network prefix match via provenRouteKey if we had net
    void provenRouteKey;
    if (!hit) {
      unproven.push(`${r.symbol} ${r.buy}→${r.sell} (n=${r.n})`);
    }
  }
  if (unproven.length) {
    checks.push({
      id: "proven_fat_routes",
      ok: true,
      severity: "warn",
      title: "Жирные shadow без proven withdraw",
      detail: unproven.slice(0, 5).join(" · "),
      fix: "Autopilot их не возьмёт (правильно). Whitelist на CEX + operator confirmed.",
    });
  } else {
    checks.push({
      id: "proven_fat_routes",
      ok: true,
      severity: "warn",
      title: "Fat shadow покрыты proven или пусто",
      detail: fat.length ? `${fat.length} маршрутов в окне` : "нет fat shadow 6ч",
    });
  }

  // 6) OKX cash headroom sanity
  const okxCash = cashUsdt(bals?.exchanges?.okx);
  const okxEquity = Math.max(
    0,
    Number(bals?.exchanges?.okx?.free_usdt) || 0,
  );
  if (okxCash >= 30 && okxEquity - okxCash >= 2) {
    const safeCap = Math.max(0, okxCash - 0.5 - feeBuf);
    checks.push({
      id: "okx_buy_headroom",
      ok: safeCap >= 5,
      severity: "warn",
      title: `OKX safe buy cap ≈ $${safeCap.toFixed(0)}`,
      detail: `cash ${okxCash.toFixed(2)}, equity ${okxEquity.toFixed(2)}, feeBuf ${feeBuf}`,
      fix: "Если Autopilot ставит notional > safe cap — снова будет All operations failed.",
    });
  }

  const blocked = checks.some((c) => !c.ok && c.severity === "block");
  const ok = !blocked;
  return {
    ok,
    blocked,
    checked_at: Date.now(),
    checks,
  };
}

/** Soft-block Armed if preflight has severity=block failures. */
export function preflightBlocksArm(report: PreflightReport): {
  block: boolean;
  message: string;
} {
  const bad = report.checks.filter((c) => !c.ok && c.severity === "block");
  if (!bad.length) return { block: false, message: "" };
  return {
    block: true,
    message: bad.map((c) => `${c.title}: ${c.fix ?? c.detail}`).join(" | "),
  };
}

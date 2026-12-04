/**
 * Русские структурированные тексты для Telegram ops (MIDAS).
 */
import type { DiagSnapshot } from "./selfDiag.js"; // type-only — no runtime cycle

/** Public UI origin for operator links. Override with PUBLIC_APP_URL. */
export const PUBLIC_APP_URL =
  process.env.PUBLIC_APP_URL?.trim() || "https://example.com";
const PULT = PUBLIC_APP_URL;

export function modeRu(mode: string): string {
  switch (mode) {
    case "armed":
      return "Авто (Armed)";
    case "advise":
      return "Совет (Advise)";
    case "halt":
      return "Стоп (Halt)";
    case "off":
      return "Выкл";
    default:
      return mode;
  }
}

export function outcomeRu(outcome: string): string {
  switch (outcome) {
    case "loss":
      return "убыток";
    case "abort":
      return "abort / отмена";
    case "edge_gone":
      return "край пропал";
    case "needs_attention":
      return "нужно внимание";
    case "infra_fail":
      return "сбой биржи / API";
    case "infra_storm":
      return "серия сбоев API";
    default:
      return outcome;
  }
}

function block(title: string, lines: string[]): string {
  return [`${title}`, ...lines.filter(Boolean), "", `Пульт: ${PULT}`]
    .join("\n")
    .trimEnd();
}

function venuePingLines(snap: DiagSnapshot): string[] {
  return snap.venues
    .filter((v) => v.health === "online")
    .map((v) => {
      const now = v.ping_ms != null ? `${Math.round(v.ping_ms)}` : "—";
      const med =
        v.ping_median_24h != null ? `${Math.round(v.ping_median_24h)}` : "—";
      const p95 =
        v.ping_p95_24h != null ? `${Math.round(v.ping_p95_24h)}` : "—";
      const stale = v.stale ? " ⚠ устарел tick" : "";
      return `· ${v.id}: сейчас ${now} мс · ср. ${med} · p95 ${p95}${stale}`;
    });
}

function formatMidas2DigestBody(snap: DiagSnapshot): string[] {
  const m = snap.midas2!;
  const fmt2 = (v: number): string => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`;
  const pnl = `dual ${fmt2(m.legs_pnl_usdt)} · one_leg ${fmt2(m.legs_one_leg_pnl_usdt)} · итого ${fmt2(m.legs_total_pnl_usdt)} USDT`;
  const shadowPnl =
    `${m.shadow_would_pnl_usdt >= 0 ? "+" : ""}$${m.shadow_would_pnl_usdt.toFixed(0)}`;
  const shadowE1Pnl =
    `${m.shadow_would_pnl_e1_usdt >= 0 ? "+" : ""}$${m.shadow_would_pnl_e1_usdt.toFixed(2)}`;
  const legFail =
    `· leg fail: buy ${m.legs_fail_buy} · sell ${m.legs_fail_sell}` +
    (m.legs_one_leg_open_n > 0 ? ` · open ${m.legs_one_leg_open_n}` : "") +
    (m.legs_fee_est_n > 0 ? ` · fee≈оценка ${m.legs_fee_est_n}` : "");
  const uptime =
    snap.armed_uptime_h != null
      ? `${snap.armed_uptime_h} ч в Авто`
      : "сейчас не в Авто";
  const quiet = snap.quiet_day
    ? "Тихий день — takes=0 при quiet/E1 это норма, не баг."
    : m.dual_fill + m.one_leg < 5
      ? "Мало takes — quiet tape + E1; не слабеть порог ради объёма."
      : "";
  const offline =
    snap.offline_ids.length > 0
      ? `Офлайн: ${snap.offline_ids.join(", ")}`
      : "Офлайн: нет";
  const worst = snap.worst_ping
    ? `Худший ping: ${snap.worst_ping.id} · ${Math.round(snap.worst_ping.ping_ms)} мс`
    : "";
  const oneLegPct =
    m.dual_fill + m.one_leg > 0
      ? ` · one_leg ${Math.round((m.one_leg / (m.dual_fill + m.one_leg)) * 100)}%`
      : "";
  const pings = venuePingLines(snap);

  return [
    "",
    "Стратегия",
    `· MIDAS 2.0 cutover · Legs ${m.legs_live ? "ON" : "OFF"}${m.legs_ioc ? " · IOC" : ""}`,
    `· Ship ${m.ship_profile} · smoke $${Math.round(m.smoke_max_usdt)} · E1 ${m.live_min_nr.toFixed(2)}`,
    `· Режим: ${modeRu(snap.mode)} · ${uptime} · regime ${m.regime}`,
    "",
    "Legs за сутки (UTC+7)",
    `· dual ${m.dual_fill} · one_leg ${m.one_leg} · none ${m.none}${oneLegPct}`,
    `· hedge ok ${m.hedge_ok} · fail ${m.hedge_fail}`,
    legFail,
    `· PnL Legs: ${pnl}`,
    quiet,
    "",
    "Shadow (would, не live)",
    `· raw (без E1) ${m.shadow_would_take} · would_pnl ${shadowPnl}`,
    `· E1-eligible ${m.shadow_would_take_e1} · would_pnl ${shadowE1Pnl} (ntn≤smoke)`,
    `· live gate: ${snap.skip_top}`,
    "",
    "Equity / float",
    `· equity $${Math.round(m.equity_usdt)} · inv ${m.inv_pct.toFixed(1)}% (цель ${m.inv_target_pct}%)`,
    `· risk ${m.risk_mode}${m.soft_halt ? " · SOFT HALT" : ""}`,
    "",
    "Биржи CORE4",
    `· Онлайн: ${snap.venues_online} из ${snap.venues_total}`,
    `· Устаревший tick: ${snap.stale_n}`,
    offline,
    worst,
    "",
    "Whitelist",
    `· Ожидают добавления: ${snap.wl_pending_n}`,
    "",
    "Ping (сейчас / среднее 24ч / p95)",
    ...(pings.length ? pings : ["· нет данных"]),
  ];
}

/** Суточный отчёт / «Проверка». */
export function formatDigestRu(
  snap: DiagSnapshot,
  opts?: { kind?: "daily" | "check"; ymd?: string },
): string {
  const kind = opts?.kind ?? "daily";
  const head =
    kind === "check"
      ? `📋 Проверка системы${opts?.ymd ? ` · ${opts.ymd}` : ""}`
      : `🌙 Суточный отчёт${opts?.ymd ? ` · ${opts.ymd}` : ""} (UTC+7)`;

  if (snap.midas2?.cutover) {
    return block(head, formatMidas2DigestBody(snap));
  }

  const pnl =
    snap.pnl_24h == null
      ? "—"
      : `${snap.pnl_24h >= 0 ? "+" : ""}${snap.pnl_24h.toFixed(2)} USDT`;

  const uptime =
    snap.armed_uptime_h != null
      ? `${snap.armed_uptime_h} ч в Авто`
      : "сейчас не в Авто";

  const quiet = snap.quiet_day
    ? "Тихий день — кругов не было (это нормально при слабом рынке)."
    : "";

  const offline =
    snap.offline_ids.length > 0
      ? `Офлайн: ${snap.offline_ids.join(", ")}`
      : "Офлайн: нет";

  const worst = snap.worst_ping
    ? `Худший ping: ${snap.worst_ping.id} · ${Math.round(snap.worst_ping.ping_ms)} мс`
    : "";

  const lines = [
    "",
    "Стратегия",
    `· MIDAS v0.9 (rollback) · этап ${snap.size_stage}`,
    `· Режим: ${modeRu(snap.mode)} · ${uptime}`,
    `· Готовых краёв (armable): ${snap.armable_n}`,
    "",
    "Круги за 24 часа (guided rail)",
    `· Успешно: ${snap.rounds_24h_completed}`,
    `· Ошибки: ${snap.rounds_24h_failed}`,
    `· PnL: ${pnl}`,
    quiet,
    "",
    "Биржи",
    `· Онлайн: ${snap.venues_online} из ${snap.venues_total}`,
    `· Устаревший tick: ${snap.stale_n}`,
    offline,
    worst,
    "",
    "Почему не берём (skip)",
    `· ${snap.skip_top}`,
    "",
    "Whitelist",
    `· Ожидают добавления: ${snap.wl_pending_n}`,
    "",
    "Ping (сейчас / среднее 24ч / p95)",
    ...(() => {
      const pings = venuePingLines(snap);
      return pings.length ? pings : ["· нет данных"];
    })(),
  ];

  return block(head, lines);
}

export function formatHaltRu(params: {
  reason: string;
  burn_usdt?: number;
  na_n?: number;
}): string {
  const extra: string[] = [];
  if (params.burn_usdt != null) {
    extra.push(`· Накопленный burn: $${params.burn_usdt.toFixed(1)}`);
  }
  if (params.na_n != null) {
    extra.push(`· Needs attention: ${params.na_n}`);
  }
  return block("🛑 СТОП (Halt)", [
    "",
    "Автопилот остановил новые входы.",
    `· Причина: ${params.reason}`,
    ...extra,
    "",
    "Что сделать: откройте пульт → снимите Halt, когда разберётесь.",
  ]);
}

export function formatRoundFailRu(params: {
  outcome: string;
  symbol: string;
  buy: string;
  sell: string;
  network: string | null;
  pnl: string;
  why: string;
  idShort: string;
}): string {
  return block("⚠️ Круг завершился плохо", [
    "",
    `· Итог: ${outcomeRu(params.outcome)}`,
    `· Пара: ${params.symbol}`,
    `· Маршрут: ${params.buy} → ${params.sell}`,
    `· Сеть: ${params.network ?? "не указана"}`,
    `· PnL: ${params.pnl} USDT`,
    `· Детали: ${params.why}`,
    `· id: ${params.idShort}…`,
  ]);
}

export function formatMassOfflineRu(params: {
  offline: string[];
  total: number;
  online: number;
  mode: string;
}): string {
  return block("🔴 Несколько бирж офлайн", [
    "",
    `· Офлайн: ${params.offline.length} из ${params.total}`,
    `· Список: ${params.offline.join(", ")}`,
    `· Онлайн сейчас: ${params.online}`,
    `· Режим автопилота: ${modeRu(params.mode)}`,
    "",
    "Проверьте parser / сеть / статус бирж в пульте.",
  ]);
}

export function formatStuckRu(params: {
  ageMin: number;
  symbol: string;
  buy: string;
  sell: string;
  state: string;
  phase: string;
  idShort: string;
}): string {
  return block("⏳ Круг завис", [
    "",
    `· Висит уже ~${params.ageMin} мин`,
    `· Пара: ${params.symbol}`,
    `· Маршрут: ${params.buy} → ${params.sell}`,
    `· Состояние: ${params.state}`,
    `· Фаза: ${params.phase}`,
    `· id: ${params.idShort}…`,
    "",
    "Загляните в пульт — возможно, нужен ручной разбор.",
  ]);
}

export function formatPairOkRu(chatId: string): string {
  return block("✅ Чат привязан", [
    "",
    "Этот чат будет получать оповещения CAD / MIDAS.",
    `· chat_id: ${chatId}`,
    "",
    "Дальше в админке нажмите «Проверка», чтобы получить снимок системы.",
  ]);
}

export function formatPairInstructionRu(code: string): string {
  return [
    "Откройте бота в Telegram и отправьте одно из сообщений:",
    "",
    `/start ${code}`,
    "или просто:",
    code,
    "",
    "Код действует около 10 минут. После успешной привязки бот подтвердит доступ.",
  ].join("\n");
}

export function formatTestRu(source: string): string {
  const src =
    source === "db"
      ? "настройки из админки"
      : source === "env"
        ? "настройки из env"
        : source;
  return block("✅ Тест связи", [
    "",
    "Бот отвечает, доставка работает.",
    `· Источник настроек: ${src}`,
  ]);
}

export function formatRoundOkRu(params: {
  symbol: string;
  buy: string;
  sell: string;
  network: string | null;
  pnl: string;
  durationMin: number | null;
  idShort: string;
}): string {
  const dur =
    params.durationMin != null ? `· Длительность: ~${params.durationMin} мин` : "";
  return block("✅ Круг завершён", [
    "",
    `· Пара: ${params.symbol}`,
    `· Маршрут: ${params.buy} → ${params.sell}`,
    `· Сеть: ${params.network ?? "не указана"}`,
    `· PnL: ${params.pnl} USDT`,
    dur,
    `· id: ${params.idShort}…`,
  ]);
}

/** T2 optional: round auto-started. */
export function formatRoundStartRu(params: {
  symbol: string;
  buy: string;
  sell: string;
  amountUsdt: number;
  aesScore: number | null;
  idShort: string;
}): string {
  const aes =
    params.aesScore != null && Number.isFinite(params.aesScore)
      ? `· AES: ${Math.round(params.aesScore)}`
      : "";
  return block("🚀 Круг стартовал", [
    "",
    `· Пара: ${params.symbol}`,
    `· Маршрут: ${params.buy} → ${params.sell}`,
    `· Размер: ~${Math.round(params.amountUsdt)} USDT`,
    aes,
    `· id: ${params.idShort}…`,
  ]);
}

export function formatWlNewRu(params: {
  addOn: string;
  dest: string;
  asset: string;
  network: string;
  addressShort: string;
  nPending: number;
}): string {
  return block("📝 Нужен whitelist", [
    "",
    `· Добавить на: ${params.addOn}`,
    `· Адрес с: ${params.dest}`,
    `· Актив / сеть: ${params.asset} · ${params.network}`,
    `· Адрес: ${params.addressShort}…`,
    `· Всего в очереди: ${params.nPending}`,
    "",
    "После добавления на бирже — отметьте в пульте «Добавил».",
  ]);
}

export function formatWlRemindRu(params: {
  nPending: number;
  sample: string;
}): string {
  return block("📝 Напоминание: whitelist", [
    "",
    `Всё ещё ждут добавления: ${params.nPending}`,
    params.sample ? `· Например: ${params.sample}` : "",
    "",
    "Откройте пульт → whitelist pending.",
  ]);
}

export function formatVenueFlapRu(params: {
  exchange: string;
  from: string;
  to: string;
  pingMs: number | null;
}): string {
  const ping =
    params.pingMs != null ? `· Ping: ${Math.round(params.pingMs)} мс` : "";
  const downish = params.to === "down" || params.to === "reconnecting";
  const title = downish
    ? `📴 Биржа офлайн · ${params.exchange}`
    : `📶 Биржа снова онлайн · ${params.exchange}`;
  return block(title, [
    "",
    `· Было: ${params.from} → стало: ${params.to}`,
    ping,
  ]);
}

export function formatDegradeRu(params: {
  kind: "stale" | "ping";
  exchange: string;
  detail: string;
  heldMin: number;
}): string {
  const title =
    params.kind === "stale"
      ? `⚠ Устаревшие котировки · ${params.exchange}`
      : `⚠ Высокий ping · ${params.exchange}`;
  return block(title, [
    "",
    `· ${params.detail}`,
    `· Держится уже ~${params.heldMin} мин`,
    "",
    "Если не восстановится — проверьте parser / биржу.",
  ]);
}

import type { ReactNode } from "react";
import type {
  EqualizePlanView,
  EqualizeProgressView,
  Midas2FloatRiskStatus,
  Midas2FloatStatus,
  Midas2KpiStatus,
} from "../../../lib/autopilotApi";
import { skipLabel } from "../labels";
import type {
  AutopilotStatusView,
  BoardRow,
  RouteSummary,
  SessionStats,
  SheetId,
  SkipReasonCode,
  WhitelistPending,
} from "../types";
import { BoardTable } from "./BoardTable";
import { EqualizeProgress } from "./EqualizeProgress";
import { WhitelistPanel } from "./WhitelistPanel";

const SKIP_CODES: SkipReasonCode[] = [
  "aes",
  "proven",
  "cash",
  "thin",
  "cooldown",
];

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 100) return n.toFixed(0);
  return n.toFixed(1);
}

function fmtSigned(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const s = n.toFixed(digits);
  return n > 0 ? `+${s}` : s;
}

export function Sheet(props: {
  id: SheetId;
  status: AutopilotStatusView;
  stats: SessionStats;
  routes: RouteSummary;
  board: BoardRow[];
  whitelist: WhitelistPending[];
  floatStatus?: Midas2FloatStatus | null;
  floatRisk?: Midas2FloatRiskStatus | null;
  kpi?: Midas2KpiStatus | null;
  onClose: () => void;
  onConcurrentStep: (dir: -1 | 1) => void;
  onAesStep: (dir: -1 | 1) => void;
  onEqualize: () => void;
  onClearHalt: () => void;
  onLiquidateAlts: () => void;
  onWhitelistAdded: (id: string) => void;
  onWhitelistAddedBatch: (ids: string[]) => void;
  equalizePlan: EqualizePlanView | null;
  equalizeProgress: EqualizeProgressView | null;
  equalizeMessage?: string;
  equalizeBusy?: boolean;
  onEqualizeRefresh: () => void;
  onEqualizeLive: () => void;
}) {
  const open = props.id != null;
  const title =
    props.id === "stats"
      ? "Сводка"
      : props.id === "board"
        ? "Рынок"
        : props.id === "routes"
          ? "Операции"
          : props.id === "observe"
            ? "Можно брать"
            : props.id === "settings"
              ? "Настройки"
              : "";

  const float = props.floatStatus;
  const risk = props.floatRisk;
  const kpi = props.kpi;
  const invNow = float ? Math.round(float.summary.inv_pct_bank) : null;
  const invTarget = float ? Math.round(float.inv_frac * 100) : 40;
  const day = kpi?.ship?.legs_day ?? null;
  const oneLeg = kpi?.ship?.one_leg;

  const rows: [string, ReactNode][] = (() => {
    switch (props.id) {
      case "stats": {
        if (kpi) {
          return [
            ["Режим", kpi.arb.regime ?? "—"],
            [
              "Legs",
              kpi.ship?.legs_live
                ? `ON · ${kpi.ship.legs_ioc ? "IOC" : "market"}`
                : "OFF",
            ],
            [
              "Ship",
              `${kpi.ship?.profile ?? "—"} · cap $${Math.round(kpi.ship?.quote_cap_usdt ?? 0)}`,
            ],
            [
              "День dual / one",
              day
                ? `${day.dual_fill} / ${day.one_leg}${
                    oneLeg?.one_leg_rate != null
                      ? ` · ${(oneLeg.one_leg_rate * 100).toFixed(0)}%`
                      : ""
                  }`
                : "—",
            ],
            [
              "Arb would $ (день)",
              fmtSigned(kpi.arb.would_pnl_usdt_day),
            ],
            [
              "Equity",
              `$${fmtUsd(kpi.equity.usdt)} · float ${Math.round(kpi.equity.inv_pct_bank)}%`,
            ],
            [
              "Legs PnL день",
              day ? fmtSigned(day.pnl_usdt) : "—",
            ],
            [
              "Риск",
              risk
                ? `${risk.mode}${risk.execute_enabled ? " · exec" : ""}`
                : kpi.risk.mode,
            ],
          ];
        }
        const pnl = props.stats.pnl_24h;
        return [
          ["Событие", props.status.last_event || "—"],
          ["Можно брать", String(props.stats.armable_hits)],
          ["Кругов за сессию", String(props.stats.completes)],
          [
            "PnL 24ч",
            pnl == null ? "—" : `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} $`,
          ],
          [
            "Частый пропуск",
            props.stats.skip_top === "—"
              ? "—"
              : props.stats.skip_top.replace(/^(\w+)/, (_, c) => skipLabel(c)),
          ],
          [
            "Перекос USDT",
            props.stats.skew_pct == null
              ? "—"
              : `${props.stats.skew_pct.toFixed(0)}%`,
          ],
        ];
      }
      case "routes": {
        const venues = float?.venues_ui ?? [];
        const balsLine =
          venues.length === 0
            ? "—"
            : venues
                .map((v) => `${v.venue}:${v.balance_source ?? "?"}`)
                .join(" · ");
        return [
          ["Флоат", invNow == null ? `цель ${invTarget}` : `${invNow}/${invTarget}%`],
          [
            "Кэш / флоат $",
            float
              ? `${fmtUsd(float.summary.cash_actual_usdt)} / ${fmtUsd(float.summary.inv_actual_usdt)}`
              : "—",
          ],
          [
            "Ячейки",
            float
              ? `${float.summary.cells_ok}/${float.summary.cells_total}`
              : "—",
          ],
          [
            "Риск флоата",
            risk
              ? `${risk.mode}${risk.execute_enabled ? " · exec" : " · observe"}`
              : "—",
          ],
          ["Bals source", balsLine],
          [
            "Rail fuel",
            kpi?.ship?.rail_fuel?.needed
              ? kpi.ship.rail_fuel.note
              : "не нужен",
          ],
          [
            "Hedge день",
            day ? `ok ${day.hedge_ok} · fail ${day.hedge_fail}` : "—",
          ],
        ];
      }
      case "settings": {
        const out: Array<[string, ReactNode]> = [];
        out.push([
          "Флоат",
          invNow == null ? `цель ${invTarget}` : `${invNow}/${invTarget}`,
        ]);
        if (float) {
          out.push([
            "Кэш / флоат $",
            `${fmtUsd(float.summary.cash_actual_usdt)} / ${fmtUsd(float.summary.inv_actual_usdt)}`,
          ]);
          out.push([
            "Ячейки",
            `${float.summary.cells_ok}/${float.summary.cells_total}`,
          ]);
        }
        out.push([
          "Риск флоата",
          risk
            ? `${risk.mode}${risk.execute_enabled ? " · exec" : " · observe"}`
            : "—",
        ]);
        out.push([
          "Параллельных кругов",
          <div className="sheet-stepper" key="conc">
            <button
              type="button"
              aria-label="Меньше параллельных"
              onClick={() => props.onConcurrentStep(-1)}
            >
              −
            </button>
            <span>{props.status.max_concurrent}</span>
            <button
              type="button"
              aria-label="Больше параллельных"
              onClick={() => props.onConcurrentStep(1)}
            >
              +
            </button>
          </div>,
        ]);
        out.push([
          "Мин. оценка AES",
          <div className="sheet-stepper" key="aes">
            <button
              type="button"
              aria-label="Ниже оценка"
              onClick={() => props.onAesStep(-1)}
            >
              −
            </button>
            <span>{props.status.aes_min_score}</span>
            <button
              type="button"
              aria-label="Выше оценка"
              onClick={() => props.onAesStep(1)}
            >
              +
            </button>
          </div>,
        ]);
        if (props.status.champion_enabled) {
          out.push([
            "Чемпион (v0.9)",
            `${props.status.size_stage ?? "S0"} · ${props.status.regime_name ?? "warmup"}`,
          ]);
        }
        return out;
      }
      default:
        return [];
    }
  })();

  return (
    <>
      <div
        className={`sheet-backdrop${open ? " open" : ""}`}
        onClick={props.onClose}
        aria-hidden={!open}
      />
      <aside
        className={`sheet${open ? " open" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-hidden={!open}
      >
        <div className="sheet-handle" />
        <h2>{title}</h2>

        {props.id === "board" || props.id === "observe" ? (
          <>
            <p className="sheet-footnote">
              Кандидаты Legs 2.0 (CORE4). Тишина на доске = нет edge под floor /
              traj — это нормально на quiet.
            </p>
            <BoardTable
              rows={props.board}
              armableOnly={props.id === "observe"}
            />
          </>
        ) : null}

        {props.id === "settings" ? (
          <p className="sheet-footnote">
            CORE4 · MIDAS 2.0. Кнопка Авто = Legs ON/OFF. Shadow и float-risk
            живут отдельно.
          </p>
        ) : null}

        {props.id === "stats" && kpi ? (
          <p className="sheet-footnote">
            Dual KPI: arb would_$ (shadow) · equity bank. one_leg цель ≤6% для
            SHIP_EXEC.
          </p>
        ) : null}

        {props.id === "routes" ? (
          <p className="sheet-footnote">
            Операции float/bals. Выравнивание кэша и Halt — во вкладке Настр.
          </p>
        ) : null}

        {rows.map(([a, b]) => (
          <div className="sheet-row" key={a}>
            <span>{a}</span>
            <span>{b}</span>
          </div>
        ))}

        {props.id === "stats" && !kpi ? (
          <>
            <div className="skip-chips" aria-label="причины пропуска">
              {SKIP_CODES.map((c) => {
                const n = props.stats.skip_by_reason[c] ?? 0;
                return (
                  <span key={c}>
                    {skipLabel(c)} · {n}
                  </span>
                );
              })}
            </div>
            {props.stats.completes_positive_7d != null ? (
              <p className="sheet-footnote">
                +PnL за 7д: {props.stats.completes_positive_7d}
              </p>
            ) : null}
          </>
        ) : null}

        {props.id === "settings" ? (
          <>
            <div className="sheet-actions">
              <button
                type="button"
                className="primary"
                onClick={props.onEqualize}
              >
                Выровнять кэш CORE4
              </button>
              <button
                type="button"
                className="danger"
                onClick={props.onClearHalt}
                title="Снять burn Halt и обнулить счётчик аварии"
              >
                Сбросить аварию (Halt)
              </button>
              <button
                type="button"
                className="danger"
                onClick={props.onLiquidateAlts}
                title="Аварийно: продать незащищённые альты. MIDAS float на CORE4 защищён."
              >
                Авария: альты → USDT
              </button>
            </div>
            <EqualizeProgress
              plan={props.equalizePlan}
              progress={props.equalizeProgress}
              message={props.equalizeMessage}
              busy={props.equalizeBusy}
              onRefresh={props.onEqualizeRefresh}
              onExecuteLive={props.onEqualizeLive}
            />
            {props.status.mode === "halt" || props.status.halt_reason ? (
              <p className="sheet-footnote sheet-halt-note">
                Сейчас: {props.status.halt_reason ?? "Halt"}
              </p>
            ) : null}

            <h3 className="sheet-sub">
              Белый список
              {props.whitelist.length > 0 ? (
                <em>{props.whitelist.length}</em>
              ) : null}
            </h3>
            <WhitelistPanel
              items={props.whitelist}
              onAdded={props.onWhitelistAdded}
              onAddedBatch={props.onWhitelistAddedBatch}
            />
          </>
        ) : null}
      </aside>
    </>
  );
}

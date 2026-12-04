import type { GasRow } from "@cad/shared";
import { CHAIN_LABEL } from "../lib/i18n";

function fmtGwei(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 10) return n.toFixed(1);
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

/** Kept for admin/debug; not mounted on lean operator panel. */
export function GasPanel({ gas }: { gas: GasRow[] }) {
  if (!gas.length) {
    return (
      <div className="bc-placeholder mono">
        Arbitrum · Base · BSC · Polygon — …
      </div>
    );
  }

  return (
    <div className="gas-grid" role="list">
      {gas.map((row) => (
        <div
          key={row.chain}
          className={`gas-chip ${row.high ? "is-high" : ""} ${row.stale ? "is-stale" : ""}`}
          role="listitem"
          title={`${CHAIN_LABEL[row.chain] ?? row.chain} · ${row.mode ?? "?"}`}
        >
          <div className="gas-chip-name">
            {CHAIN_LABEL[row.chain] ?? row.chain}
            {row.high ? <span className="gas-flag">дорого</span> : null}
            {row.stale ? (
              <span className="gas-flag muted">устарело</span>
            ) : null}
          </div>
          <div className="gas-chip-vals mono">
            <strong>{fmtGwei(row.gwei)}</strong> Gwei
            <span className="gas-sep">·</span>
            swap ≈ <strong>${fmtUsd(row.swap_estimate_usdt)}</strong>
          </div>
        </div>
      ))}
    </div>
  );
}

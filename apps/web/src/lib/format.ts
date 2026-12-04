/** Fixed-width numeric formatting to avoid table reflow. */

export function fmtPrice(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—".padStart(12, " ");
  let s: string;
  if (n >= 1000) s = n.toFixed(2);
  else if (n >= 1) s = n.toFixed(4);
  else s = n.toFixed(6);
  return s.padStart(12, " ");
}

export function fmtPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—".padStart(8, " ");
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(3)}%`.padStart(8, " ");
}

export function fmtAge(ts: number | null | undefined, now: number): string {
  if (ts == null) return "—".padStart(6, " ");
  const a = Math.max(0, now - ts);
  if (a < 1000) return `${String(Math.round(a)).padStart(4, " ")}ms`;
  const s = (a / 1000).toFixed(1);
  return `${s.padStart(4, " ")}s `;
}

export function fmtPing(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—".padStart(4, " ");
  return `${Math.round(ms)}`.padStart(4, " ");
}

export function formatNetPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : n < 0 ? "−" : "";
  return `${sign}${Math.abs(n).toFixed(2)}%`;
}

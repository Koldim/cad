/** Primary risk/timing marker for lean UI (one badge + tooltip for the rest). */

/**
 * Blocks for board preset «сеть известна» (бывш. маршрут ок).
 * WITHDRAW_UNKNOWN included: без ключей/свежих wallet-статусов маршрут
 * не считается известным — иначе доска выглядит «живой» вхолостую.
 */
const ROUTE_BAD = new Set([
  "BLOCK",
  "NO_ROUTE",
  "WITHDRAW_CLOSED",
  "DEPOSIT_CLOSED",
  "FEE_HIGH",
  "BELOW_MIN_WD",
  "STALE",
  "WITHDRAW_UNKNOWN",
]);

export function isRouteOkMarkers(markers: string[]): boolean {
  return !markers.some((m) => ROUTE_BAD.has(m));
}

/** К исполнению: CLEAR + проверенный открытый transfer + известный inventory. */
export function isExecutableSpread(s: {
  markers: string[];
  transfer?: { ok?: boolean } | null;
  net_pct: number;
  inventory_coverage?: string | null;
}): boolean {
  if (
    s.inventory_coverage === "insufficient" ||
    s.inventory_coverage === "fee_unknown"
  ) {
    return false;
  }
  return (
    s.markers.includes("CLEAR") &&
    s.transfer?.ok === true &&
    s.net_pct > 0 &&
    isRouteOkMarkers(s.markers)
  );
}

const PRIMARY_PRIORITY = [
  "BLOCK",
  "WITHDRAW_CLOSED",
  "DEPOSIT_CLOSED",
  "NO_ROUTE",
  "FEE_HIGH",
  "BELOW_MIN_WD",
  "INSUFFICIENT",
  "STALE",
  "BAL_STALE",
  "GAS_HIGH",
  "THIN",
  "CAUTION",
  "WITHDRAW_UNKNOWN",
  "CLEAR",
  "FAST",
  "STABLE",
] as const;

export function primaryMarker(markers: string[]): string {
  for (const m of PRIMARY_PRIORITY) {
    if (markers.includes(m)) return m;
  }
  return markers[0] ?? "CAUTION";
}

export function secondaryMarkers(markers: string[], primary: string): string[] {
  return markers.filter((m) => m !== primary);
}

export function markersTooltip(
  markers: string[],
  labels: Record<string, string>,
  hints: Record<string, string>,
): string {
  if (!markers.length) return "";
  return markers
    .map((m) => {
      const label = labels[m] ?? m;
      const hint = hints[m];
      return hint ? `${label}: ${hint}` : label;
    })
    .join(" · ");
}

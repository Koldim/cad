import type { SpotInstrument } from "./types.js";

const TTL_MS = 15 * 60_000;
const store = new Map<string, { at: number; value: SpotInstrument }>();

/**
 * Cache spot instrument meta (tick/lot). Safe for Legs hot path —
 * precision rarely changes; invalidate on place precision errors if needed.
 */
export async function cachedInstrument(
  exchange: string,
  symbol: string,
  fetcher: () => Promise<SpotInstrument>,
): Promise<SpotInstrument> {
  const key = `${exchange}:${symbol.toUpperCase()}`;
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await fetcher();
  store.set(key, { at: Date.now(), value });
  return value;
}

export function invalidateInstrument(exchange: string, symbol: string): void {
  store.delete(`${exchange}:${symbol.toUpperCase()}`);
}

/** Test helper */
export function clearInstrumentCache(): void {
  store.clear();
}

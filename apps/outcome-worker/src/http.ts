/**
 * Hard read-only HTTP helper for exchange REST.
 * Never call with method other than GET — write/withdraw endpoints are forbidden.
 */
export async function exchangeGet(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 12_000,
): Promise<{ status: number; json: unknown; text: string }> {
  const method = "GET";
  const res = await fetch(url, {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

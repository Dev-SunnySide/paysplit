/**
 * Normalised provider failure.
 *  - definitive: the provider understood and refused (4xx). Do not retry the same request.
 *  - transient: network error, timeout or 5xx. The outcome may be unknown; reconcile before retrying.
 *  - not_found: the provider has no such object (used by reconciliation).
 */
export class ProviderError extends Error {
  constructor(
    public readonly provider: string,
    public readonly kind: 'definitive' | 'transient' | 'not_found',
    public readonly code: string,
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export async function fetchJson(
  provider: string,
  url: string,
  init: RequestInit & { timeoutMs?: number },
): Promise<{ status: number; body: unknown; headers: Headers }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 20_000) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProviderError(provider, 'transient', 'network_error', `${provider} request failed: ${msg}`);
  }
  const text = await res.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  return { status: res.status, body, headers: res.headers };
}

/**
 * Open Food Facts / Open Beauty Facts API v3 helpers.
 *
 * v3 wraps the product in `{ status, product, errors }`; `status` is a string
 * (`success`, `success_with_warnings` or `failure`). These helpers keep the
 * response handling pure and testable, separate from the browser cache layer.
 */

export const FACTS_API_VERSION = 'v3';

export interface FactsProductResponse {
  status?: string;
  product?: Record<string, unknown> | null;
  errors?: unknown[];
}

/**
 * The three outcomes the UI must tell apart:
 * - `found`: the product exists and can be imported.
 * - `not_found`: the service answered, but has no product for this barcode.
 * - `error`: the service could not be reached or is temporarily unavailable.
 *
 * The public instances answer `404` with a JSON `status: "failure"` body for an
 * unknown barcode, so an HTTP error alone must never be reported as offline.
 */
export type FactsLookup =
  | { kind: 'found'; product: Record<string, unknown> }
  | { kind: 'not_found' }
  | { kind: 'error'; reason: 'rate_limited' | 'server' | 'timeout' | 'network' };

/** Classifies a parsed v3 payload without looking at the HTTP status. */
export function interpretV3Response(payload: unknown): FactsLookup {
  if (!payload || typeof payload !== 'object') {
    return { kind: 'error', reason: 'server' };
  }
  const response = payload as FactsProductResponse;

  if (response.status === 'failure') return { kind: 'not_found' };

  const knownStatus =
    response.status === 'success' ||
    response.status === 'success_with_warnings' ||
    response.status === undefined;

  if (knownStatus && response.product && typeof response.product === 'object') {
    return { kind: 'found', product: response.product };
  }

  // A `success` response without a product body is still an empty answer.
  if (knownStatus) return { kind: 'not_found' };

  return { kind: 'error', reason: 'server' };
}

/** Returns the product for a successful v3 response, otherwise null. */
export function readV3Product(payload: unknown): Record<string, unknown> | null {
  const lookup = interpretV3Response(payload);
  return lookup.kind === 'found' ? lookup.product : null;
}

/** Builds a v3 product URL with an explicit, minimal field list. */
export function buildV3ProductUrl(
  baseUrl: string,
  barcode: string,
  fields: string[],
): string {
  const base = baseUrl.replace(/\/+$/, '');
  const query = new URLSearchParams({ fields: fields.join(',') });
  return `${base}/api/${FACTS_API_VERSION}/product/${encodeURIComponent(barcode)}?${query.toString()}`;
}

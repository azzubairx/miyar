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

/** Returns the product for a successful v3 response, otherwise null. */
export function readV3Product(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  const response = payload as FactsProductResponse;
  if (response.status === 'failure') return null;
  if (
    response.status === 'success' ||
    response.status === 'success_with_warnings' ||
    response.status === undefined
  ) {
    return response.product ?? null;
  }
  return null;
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

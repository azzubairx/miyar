import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { createPool, describeError, readQuality } from '../ingestion/db';
import {
  canonicalBarcode,
  isCasNumber,
  isEcNumber,
  normalizeIdentifierValue,
} from '../ingestion/lib/normalize';

/**
 * Read-only search API over the verified database.
 *
 * Exact identifiers are resolved before any fuzzy matching. Fuzzy results are
 * always labelled `fuzzy` so a client can require review instead of presenting
 * a probable match as a confirmed identity.
 */

const MAX_QUERY = 120;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
const RATE_LIMIT = Number(process.env.API_RATE_LIMIT ?? 120);
const RATE_WINDOW_MS = 60_000;

interface Bucket {
  count: number;
  reset: number;
}

const buckets = new Map<string, Bucket>();

function clientIp(req: IncomingMessage): string {
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    if (first?.trim()) return first.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function rateLimited(req: IncomingMessage): boolean {
  const now = Date.now();
  const key = clientIp(req);
  const bucket = buckets.get(key);
  if (!bucket || bucket.reset <= now) {
    buckets.set(key, { count: 1, reset: now + RATE_WINDOW_MS });
    if (buckets.size > 10_000) {
      for (const [entry, value] of buckets) if (value.reset <= now) buckets.delete(entry);
    }
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT;
}

function corsOrigin(req: IncomingMessage): string {
  const configured = process.env.CORS_ORIGIN?.trim();
  if (!configured || configured === '*') return '*';
  const origin = req.headers.origin;
  const allowed = configured.split(',').map((entry) => entry.trim());
  if (origin && allowed.includes(origin)) return origin;
  return allowed[0] ?? '*';
}

function send(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  const etag = `"${createHash('sha256').update(payload).digest('base64url').slice(0, 22)}"`;
  const cacheable = req.method === 'GET' && status === 200;
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheable
      ? 'public, max-age=60, stale-while-revalidate=300'
      : 'no-store',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': corsOrigin(req),
    Vary: 'Origin',
  };

  if (cacheable && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  headers['Content-Length'] = Buffer.byteLength(payload);
  res.writeHead(status, headers);
  res.end(payload);
}

function badRequest(req: IncomingMessage, res: ServerResponse, message: string): void {
  send(req, res, 400, { error: 'bad_request', message });
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`القيمة يجب أن تكون عددًا صحيحًا بين ${min} و${max}.`);
  }
  return parsed;
}

function textParam(value: string | null, max = MAX_QUERY): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new RangeError(`النص أطول من ${max} حرفًا.`);
  return trimmed;
}

type IdentifierScheme =
  | 'cas'
  | 'ec'
  | 'e_number'
  | 'ins'
  | 'pubchem_cid'
  | 'inchikey';

interface DetectedIdentifier {
  scheme: IdentifierScheme;
  value: string;
}

export function detectIdentifier(query: string): DetectedIdentifier | null {
  const trimmed = query.trim();

  const prefixed = /^(cas|ec|e|ins|cid|pubchem|inchikey)\s*[:=]\s*(.+)$/i.exec(trimmed);
  if (prefixed) {
    const scheme = prefixed[1].toLowerCase();
    const raw = prefixed[2].trim();
    if (scheme === 'cas' && isCasNumber(normalizeIdentifierValue('cas', raw))) {
      return { scheme: 'cas', value: normalizeIdentifierValue('cas', raw) };
    }
    if (scheme === 'ec' && isEcNumber(normalizeIdentifierValue('ec', raw))) {
      return { scheme: 'ec', value: normalizeIdentifierValue('ec', raw) };
    }
    if (scheme === 'e') return { scheme: 'e_number', value: normalizeIdentifierValue('e_number', raw) };
    if (scheme === 'ins') return { scheme: 'ins', value: normalizeIdentifierValue('ins', raw) };
    if (scheme === 'cid' || scheme === 'pubchem') {
      const cid = normalizeIdentifierValue('pubchem_cid', raw);
      if (cid) return { scheme: 'pubchem_cid', value: cid };
    }
    if (scheme === 'inchikey' && /^[A-Z]{14}-[A-Z]{10}-[A-Z]$/i.test(raw)) {
      return { scheme: 'inchikey', value: normalizeIdentifierValue('inchikey', raw) };
    }
  }

  if (/^\d{2,7}-\d{2}-\d$/.test(trimmed) && isCasNumber(trimmed)) {
    return { scheme: 'cas', value: trimmed };
  }
  if (/^\d{3}-\d{3}-\d$/.test(trimmed)) {
    return { scheme: 'ec', value: trimmed };
  }
  if (/^E\s?-?\d{3,4}[a-z]?$/i.test(trimmed)) {
    return { scheme: 'e_number', value: normalizeIdentifierValue('e_number', trimmed) };
  }
  if (/^INS\s?-?\d{2,4}[a-z]?$/i.test(trimmed)) {
    return { scheme: 'ins', value: normalizeIdentifierValue('ins', trimmed) };
  }
  if (/^[A-Z]{14}-[A-Z]{10}-[A-Z]$/i.test(trimmed)) {
    return { scheme: 'inchikey', value: normalizeIdentifierValue('inchikey', trimmed) };
  }
  if (/^\d{1,9}$/.test(trimmed)) {
    return { scheme: 'pubchem_cid', value: trimmed };
  }
  return null;
}

interface SubstanceRow {
  id: string;
  canonical_name: string;
  canonical_name_ar: string | null;
  role: string;
  cas_primary: string | null;
  ec_primary: string | null;
  pubchem_cid: string | null;
  inchikey: string | null;
  verification_state: string;
  identifiers: string[];
  synonyms: string[];
}

async function fetchSubstances(pool: Pool, ids: string[]): Promise<SubstanceRow[]> {
  if (ids.length === 0) return [];
  const result = await pool.query<SubstanceRow>(
    `SELECT * FROM v_substance_search WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is SubstanceRow => Boolean(row));
}

async function exactSubstances(pool: Pool, identifier: DetectedIdentifier): Promise<SubstanceRow[]> {
  const result = await pool.query<{ id: string }>(
    `SELECT DISTINCT s.id
     FROM chemical_substances s
     LEFT JOIN substance_identifiers i ON i.substance_id = s.id
     WHERE (i.scheme = $1::identifier_scheme AND i.value = $2)
        OR ($1 = 'cas' AND s.cas_primary = $2)
        OR ($1 = 'ec' AND s.ec_primary = $2)
        OR ($1 = 'pubchem_cid' AND s.pubchem_cid = $2)
        OR ($1 = 'inchikey' AND s.inchikey = $2)
        OR ($1 = 'e_number' AND EXISTS (
          SELECT 1 FROM food_additives fa
          WHERE fa.substance_id = s.id AND fa.e_number = $2
        ))
        OR ($1 = 'ins' AND EXISTS (
          SELECT 1 FROM food_additives fa
          WHERE fa.substance_id = s.id AND fa.ins_number = $2
        ))
        OR ($1 = 'inci' AND EXISTS (
          SELECT 1 FROM cosmetic_ingredients ci
          WHERE ci.substance_id = s.id AND upper(ci.inci_name) = upper($2)
        ))
     LIMIT 20`,
    [identifier.scheme, identifier.value],
  );
  return fetchSubstances(pool, result.rows.map((row) => row.id));
}

async function exactInciSubstances(pool: Pool, query: string): Promise<SubstanceRow[]> {
  const result = await pool.query<{ id: string }>(
    `SELECT DISTINCT s.id
     FROM cosmetic_ingredients ci
     JOIN chemical_substances s ON s.id = ci.substance_id
     WHERE upper(ci.inci_name) = upper($1)
     LIMIT 20`,
    [query],
  );
  return fetchSubstances(pool, result.rows.map((row) => row.id));
}

async function fuzzySubstances(
  pool: Pool,
  query: string,
  limit: number,
  offset: number,
): Promise<{ rows: Array<SubstanceRow & { similarity: number }>; hasMore: boolean }> {
  const result = await pool.query<SubstanceRow & { similarity: number }>(
    `WITH q AS (SELECT plainto_tsquery('simple', $1) AS tsq)
     SELECT s.id, s.canonical_name, s.canonical_name_ar, s.role,
            s.cas_primary, s.ec_primary, s.pubchem_cid, s.inchikey,
            s.verification_state,
            coalesce((
              SELECT array_agg(DISTINCT i.scheme::text || ':' || i.value)
              FROM substance_identifiers i WHERE i.substance_id = s.id
            ), '{}') AS identifiers,
            coalesce((
              SELECT array_agg(DISTINCT sy.name)
              FROM substance_synonyms sy WHERE sy.substance_id = s.id
            ), '{}') AS synonyms,
            greatest(
              ts_rank(s.search_vector, q.tsq),
              similarity(coalesce(s.canonical_name, ''), $1),
              similarity(coalesce(s.canonical_name_ar, ''), $1)
            )::float AS similarity
     FROM chemical_substances s, q
     WHERE s.search_vector @@ q.tsq
        OR s.canonical_name % $1
        OR s.canonical_name_ar % $1
        OR EXISTS (
          SELECT 1 FROM substance_synonyms sy
          WHERE sy.substance_id = s.id AND sy.name % $1
        )
        OR EXISTS (
          SELECT 1 FROM cosmetic_ingredients ci
          WHERE ci.substance_id = s.id AND ci.inci_name % $1
        )
     ORDER BY similarity DESC, s.canonical_name ASC
     LIMIT $2 OFFSET $3`,
    [query, limit + 1, offset],
  );
  const hasMore = result.rows.length > limit;
  return { rows: hasMore ? result.rows.slice(0, limit) : result.rows, hasMore };
}

async function searchSubstances(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
  url: URL,
): Promise<void> {
  const query = textParam(url.searchParams.get('q'));
  if (!query) return badRequest(req, res, 'المعامل q مطلوب.');
  const limit = intParam(url.searchParams.get('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intParam(url.searchParams.get('offset'), 0, 0, 100_000);

  const identifier = detectIdentifier(query);
  if (identifier) {
    const exact = await exactSubstances(pool, identifier);
    if (exact.length > 0) {
      send(req, res, 200, {
        query,
        kind: 'substance',
        match: 'exact',
        identifier,
        count: exact.length,
        limit,
        offset: 0,
        hasMore: false,
        nextOffset: null,
        results: exact.map((row) => ({ ...row, match: 'exact' })),
      });
      return;
    }
  }

  // An INCI name is not a syntax-detectable identifier, but an exact INCI
  // match must still win over fuzzy text matching.
  const exactInci = await exactInciSubstances(pool, query);
  if (exactInci.length > 0) {
    send(req, res, 200, {
      query,
      kind: 'substance',
      match: 'exact',
      identifier: { scheme: 'inci', value: query },
      count: exactInci.length,
      limit,
      offset: 0,
      hasMore: false,
      nextOffset: null,
      results: exactInci.map((row) => ({ ...row, match: 'exact' })),
    });
    return;
  }

  const fuzzy = await fuzzySubstances(pool, query, limit, offset);
  send(req, res, 200, {
    query,
    kind: 'substance',
    match: 'fuzzy',
    identifier,
    count: fuzzy.rows.length,
    limit,
    offset,
    hasMore: fuzzy.hasMore,
    nextOffset: fuzzy.hasMore ? offset + limit : null,
    results: fuzzy.rows.map((row) => ({ ...row, match: 'fuzzy' })),
  });
}

async function substanceDetail(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
  id: string,
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return badRequest(req, res, 'معرّف مادة غير صالح.');
  const substance = await fetchSubstances(pool, [id]);
  if (substance.length === 0) {
    return send(req, res, 404, { error: 'not_found', message: 'المادة غير موجودة.' });
  }

  const [additive, cosmetic, limits, assessments] = await Promise.all([
    pool.query('SELECT * FROM food_additives WHERE substance_id = $1', [id]),
    pool.query('SELECT * FROM cosmetic_ingredients WHERE substance_id = $1', [id]),
    pool.query(
      `SELECT r.*, d.title AS source_title, d.url AS source_url,
              d.external_id AS source_external_id
       FROM regulatory_limits r
       JOIN source_documents d ON d.id = r.source_document_id
       WHERE r.substance_id = $1
       ORDER BY r.jurisdiction_code, r.context`,
      [id],
    ),
    pool.query(
      `SELECT a.*, d.title AS source_title, d.url AS source_url,
              d.external_id AS source_external_id
       FROM scientific_assessments a
       JOIN source_documents d ON d.id = a.source_document_id
       WHERE a.substance_id = $1
       ORDER BY a.opinion_date DESC NULLS LAST`,
      [id],
    ),
  ]);

  send(req, res, 200, {
    substance: substance[0],
    foodAdditive: additive.rows[0] ?? null,
    cosmeticIngredient: cosmetic.rows[0] ?? null,
    regulatoryLimits: limits.rows,
    assessments: assessments.rows,
  });
}

async function searchProducts(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
  url: URL,
): Promise<void> {
  const query = textParam(url.searchParams.get('q'));
  if (!query) return badRequest(req, res, 'المعامل q مطلوب.');
  const limit = intParam(url.searchParams.get('limit'), DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intParam(url.searchParams.get('offset'), 0, 0, 100_000);
  const kind = url.searchParams.get('kind') ?? 'all';
  if (!['food', 'cosmetic', 'all'].includes(kind)) {
    return badRequest(req, res, 'kind يجب أن يكون food أو cosmetic أو all.');
  }

  const result = await pool.query(
    `WITH combined AS (
       SELECT 'food'::text AS kind, id, barcode, name, brand, category,
              verification_state,
              ts_rank(search_vector, plainto_tsquery('simple', $1)) AS rank,
              similarity(coalesce(name, ''), $1) AS sim
       FROM food_products
       WHERE $3 = 'all' OR $3 = 'food'
       UNION ALL
       SELECT 'cosmetic', id, barcode, name, brand, category,
              verification_state,
              ts_rank(search_vector, plainto_tsquery('simple', $1)),
              similarity(coalesce(name, ''), $1)
       FROM cosmetic_products
       WHERE $3 = 'all' OR $3 = 'cosmetic'
     )
     SELECT * FROM combined
     WHERE rank > 0 OR sim > 0.15
     ORDER BY rank DESC, sim DESC, name ASC
     LIMIT $2 OFFSET $4`,
    [query, limit + 1, kind, offset],
  );
  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
  send(req, res, 200, {
    query,
    kind,
    count: rows.length,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
    results: rows,
  });
}

async function productByBarcode(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
  kind: string,
  rawBarcode: string,
): Promise<void> {
  if (!['food', 'cosmetic'].includes(kind)) {
    return badRequest(req, res, 'kind يجب أن يكون food أو cosmetic.');
  }
  if (rawBarcode.length > 32) return badRequest(req, res, 'باركود غير صالح.');
  const barcode = canonicalBarcode(rawBarcode) ?? rawBarcode.trim();
  const table = kind === 'food' ? 'food_products' : 'cosmetic_products';
  const result = await pool.query(
    `SELECT id, barcode, name, brand, category, quantity, countries,
            source_id, source_record_id, retrieved_at, verification_state, metadata
     FROM ${table}
     WHERE barcode = $1
     ORDER BY updated_at DESC
     LIMIT 1`,
    [barcode],
  );
  if (!result.rows[0]) {
    return send(req, res, 404, {
      error: 'not_found',
      message: 'لا يوجد منتج بهذا الباركود في قاعدة البيانات.',
      barcode,
    });
  }
  send(req, res, 200, { kind, barcode, product: result.rows[0] });
}

async function quality(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
): Promise<void> {
  const snapshot = await readQuality(pool);
  send(req, res, 200, snapshot);
}

async function sources(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
): Promise<void> {
  const result = await pool.query(
    `SELECT s.key, s.name, s.organization, s.homepage, s.jurisdiction_code,
            s.license_name, s.license_url, s.license_status, s.adapter,
            s.retrieval_method, s.notes,
            (SELECT count(*) FROM source_versions v WHERE v.source_id = s.id) AS version_count,
            (SELECT max(v.retrieved_at) FROM source_versions v WHERE v.source_id = s.id) AS last_import_at
     FROM source_registry s
     ORDER BY s.key`,
  );
  send(req, res, 200, { count: result.rows.length, sources: result.rows });
}

export function createApiServer(pool: Pool): Server {
  return createServer((req, res) => {
    void handle(req, res, pool).catch((error: unknown) => {
      const message = describeError(error);
      if (!res.headersSent) {
        send(req, res, 500, { error: 'internal_error', message });
      } else {
        res.end();
      }
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  pool: Pool,
): Promise<void> {
  if (rateLimited(req)) {
    res.writeHead(429, {
      'Retry-After': '60',
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': corsOrigin(req),
      Vary: 'Origin',
    });
    res.end(JSON.stringify({ error: 'rate_limited', message: 'تجاوزت حد الطلبات.' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': corsOrigin(req),
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    });
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(req, res, 405, { error: 'method_not_allowed', message: 'القراءة فقط.' });
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (path === '/' || path === '/health') {
      await pool.query('SELECT 1');
      return send(req, res, 200, { status: 'ok', service: 'miyar-api' });
    }
    if (path === '/api/search') return await searchSubstances(req, res, pool, url);
    if (path === '/api/products/search') return await searchProducts(req, res, pool, url);
    if (path === '/api/quality') return await quality(req, res, pool);
    if (path === '/api/sources') return await sources(req, res, pool);

    const substanceMatch = /^\/api\/substances\/([^/]+)$/.exec(path);
    if (substanceMatch) {
      return await substanceDetail(req, res, pool, decodeURIComponent(substanceMatch[1]));
    }

    const barcodeMatch = /^\/api\/products\/(food|cosmetic)\/([^/]+)$/.exec(path);
    if (barcodeMatch) {
      return await productByBarcode(
        req,
        res,
        pool,
        barcodeMatch[1],
        decodeURIComponent(barcodeMatch[2]),
      );
    }

    send(req, res, 404, { error: 'not_found', message: 'مسار غير معروف.' });
  } catch (error) {
    if (error instanceof RangeError) {
      return badRequest(req, res, error.message);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const pool = createPool();
  const server = createApiServer(pool);
  server.listen(port, () => {
    process.stdout.write(`Miyar API listening on http://localhost:${port}\n`);
  });
  const shutdown = () => {
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

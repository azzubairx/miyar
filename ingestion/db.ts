import { Pool, type PoolClient, type PoolConfig } from 'pg';
import type {
  EntityType,
  SourceRegistry,
  ValidationIssue,
} from './types';
import {
  hashRecord,
  normalizeIdentifierValue,
  normalizeName,
} from './lib/normalize';

/**
 * Server-side data access for the ingestion pipeline.
 *
 * Every write keeps provenance (source, source version, retrieval time) and
 * records a before/after row in record_audit_log. Records are never silently
 * overwritten: the pipeline skips no-op writes and audits real changes.
 */

export interface ImportSession {
  sourceId: string;
  sourceVersionId: string;
  importLogId: string;
  alreadyCompleted: boolean;
}

export interface StagedRow {
  entityType: EntityType;
  sourceRecordId: string;
  payload: Record<string, unknown>;
  recordHash: string;
  valid: boolean;
  errors: ValidationIssue[];
}

export interface StageSummary {
  staged: number;
  duplicates: number;
  invalid: number;
}

export interface PromoteSummary {
  imported: number;
  unchanged: number;
  preserved: number;
  failed: number;
}

export interface PromoteContext {
  sourceId: string;
  sourceVersionId: string;
  sourceKey: string;
  retrievedAt: Date;
}

type Queryable = Pool | PoolClient;

const PRODUCT_TABLES = {
  food: 'food_products',
  cosmetic: 'cosmetic_products',
} as const;

export function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    const parts = error.errors.map(describeError).filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : error.message || 'AggregateError';
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${error.message || error.name} (${code})` : error.message || error.name;
  }
  return String(error);
}

export function createPool(config: PoolConfig = {}): Pool {
  const connectionString = process.env.DATABASE_URL;
  return new Pool({
    connectionString,
    max: Number(process.env.PGPOOL_MAX ?? 4),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...config,
  });
}

export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean);
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

const VERIFICATION_STATES = [
  'unverified',
  'machine_checked',
  'manually_verified',
  'disputed',
  'deprecated',
] as const;

export type VerificationState = (typeof VERIFICATION_STATES)[number];

/**
 * Maps a payload state onto the database enum. The curated knowledge base says
 * `verified`; the schema's stricter name for that is `manually_verified`, so a
 * record can never claim more than a human review.
 */
function verificationState(value: unknown): VerificationState {
  const state = text(value);
  if (state === 'verified') return 'manually_verified';
  return VERIFICATION_STATES.includes(state as VerificationState)
    ? (state as VerificationState)
    : 'unverified';
}

/**
 * Trust order used to stop a lower-confidence import from silently overwriting
 * better evidence. A dispute already on record outranks an automated pass, and
 * a human review outranks both; deprecated rows are never resurrected by an
 * import.
 */
const TRUST_RANK: Record<VerificationState, number> = {
  unverified: 0,
  machine_checked: 1,
  disputed: 2,
  manually_verified: 3,
  deprecated: 4,
};

export function isDowngrade(incoming: VerificationState, existing: string): boolean {
  const current = TRUST_RANK[existing as VerificationState] ?? 0;
  return TRUST_RANK[incoming] < current;
}


function metadataJson(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '{}';
  return JSON.stringify(value);
}

function dateOnly(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  if (/^\d{4}-\d{2}$/.test(raw)) return `${raw}-01`;
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

async function writeAudit(
  client: Queryable,
  entityType: string,
  entityId: string,
  action: 'insert' | 'update' | 'deprecate' | 'merge' | 'reject',
  before: unknown,
  after: unknown,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO record_audit_log (entity_type, entity_id, action, before, after, actor, reason)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 'ingestion', $6)`,
    [entityType, entityId, action, before == null ? null : json(before), json(after), reason],
  );
}

/**
 * Upserts the human-reviewed registry into the database. A source that a
 * maintainer downgrades from `verified` immediately loses production access
 * for the next run.
 */
export async function syncSourceRegistry(
  pool: Pool,
  registry: SourceRegistry,
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  await withTransaction(pool, async (client) => {
    for (const source of registry.sources) {
      const result = await client.query<{ id: string }>(
        `INSERT INTO source_registry (
           key, name, organization, homepage, jurisdiction_code,
           license_name, license_url, license_status, commercial_reuse,
           attribution_required, share_alike, text_license, image_license,
           retrieval_method, api_endpoint, bulk_url, adapter, notes
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, $15, $16, $17, $18
         )
         ON CONFLICT (key) DO UPDATE SET
           name = EXCLUDED.name,
           organization = EXCLUDED.organization,
           homepage = EXCLUDED.homepage,
           jurisdiction_code = EXCLUDED.jurisdiction_code,
           license_name = EXCLUDED.license_name,
           license_url = EXCLUDED.license_url,
           license_status = EXCLUDED.license_status,
           commercial_reuse = EXCLUDED.commercial_reuse,
           attribution_required = EXCLUDED.attribution_required,
           share_alike = EXCLUDED.share_alike,
           text_license = EXCLUDED.text_license,
           image_license = EXCLUDED.image_license,
           retrieval_method = EXCLUDED.retrieval_method,
           api_endpoint = EXCLUDED.api_endpoint,
           bulk_url = EXCLUDED.bulk_url,
           adapter = EXCLUDED.adapter,
           notes = EXCLUDED.notes,
           updated_at = now()
         RETURNING id`,
        [
          source.key,
          source.name,
          source.organization,
          source.homepage,
          source.jurisdiction,
          source.license.name,
          source.license.url,
          source.license.status,
          source.license.commercial_reuse,
          source.license.attribution_required,
          source.license.share_alike,
          source.license.text_license,
          source.license.image_license,
          source.retrieval.method,
          source.retrieval.api_endpoint,
          source.retrieval.bulk_url,
          source.adapter,
          source.notes,
        ],
      );
      ids.set(source.key, result.rows[0].id);
    }
  });
  return ids;
}

export async function getSourceId(pool: Pool, key: string): Promise<string | null> {
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM source_registry WHERE key = $1',
    [key],
  );
  return result.rows[0]?.id ?? null;
}

export async function startImport(
  pool: Pool,
  options: {
    sourceId: string;
    versionLabel: string;
    checksum: string;
    filePath: string | null;
    fileBytes: number | null;
    recordCount: number | null;
  },
): Promise<ImportSession> {
  return withTransaction(pool, async (client) => {
    const version = await client.query<{ id: string; status: string }>(
      `INSERT INTO source_versions (
         source_id, version_label, checksum, file_path, file_bytes, record_count, status
       ) VALUES ($1, $2, $3, $4, $5, $6, 'running')
       ON CONFLICT (source_id, version_label, checksum) DO UPDATE SET
         file_path = COALESCE(EXCLUDED.file_path, source_versions.file_path),
         file_bytes = COALESCE(EXCLUDED.file_bytes, source_versions.file_bytes),
         record_count = COALESCE(EXCLUDED.record_count, source_versions.record_count)
       RETURNING id, status`,
      [
        options.sourceId,
        options.versionLabel,
        options.checksum,
        options.filePath,
        options.fileBytes,
        options.recordCount,
      ],
    );
    const sourceVersion = version.rows[0];

    const log = await client.query<{ id: string }>(
      `INSERT INTO data_import_logs (source_id, source_version_id, status)
       VALUES ($1, $2, 'running')
       RETURNING id`,
      [options.sourceId, sourceVersion.id],
    );

    return {
      sourceId: options.sourceId,
      sourceVersionId: sourceVersion.id,
      importLogId: log.rows[0].id,
      alreadyCompleted: sourceVersion.status === 'completed',
    };
  });
}

export async function finishImport(
  pool: Pool,
  options: {
    importLogId: string;
    sourceVersionId: string;
    status: 'completed' | 'failed' | 'rejected';
    recordsRead: number;
    recordsStaged: number;
    recordsImported: number;
    recordsRejected: number;
    errorSummary?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE data_import_logs SET
         finished_at = now(),
         status = $2,
         records_read = $3,
         records_staged = $4,
         records_imported = $5,
         records_rejected = $6,
         error_summary = $7,
         details = $8::jsonb
       WHERE id = $1`,
      [
        options.importLogId,
        options.status,
        options.recordsRead,
        options.recordsStaged,
        options.recordsImported,
        options.recordsRejected,
        options.errorSummary ?? null,
        json(options.details ?? {}),
      ],
    );
    await client.query(
      `UPDATE source_versions SET status = $2 WHERE id = $1`,
      [options.sourceVersionId, options.status],
    );
  });
}

/**
 * Writes validated rows into staging. Rows that collide on (import_log_id,
 * record_hash) are duplicates inside the same import and are counted, not
 * re-inserted.
 */
export async function stageRows(
  pool: Pool,
  importLogId: string,
  sourceId: string,
  rows: StagedRow[],
): Promise<StageSummary> {
  if (rows.length === 0) return { staged: 0, duplicates: 0, invalid: 0 };

  return withTransaction(pool, async (client) => {
    let staged = 0;
    let duplicates = 0;
    let invalid = 0;

    const chunkSize = 200;
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);
      const values: string[] = [];
      const params: unknown[] = [];
      chunk.forEach((row, index) => {
        const base = index * 8;
        values.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6}, $${base + 7}::jsonb, $${base + 8}::staging_status)`,
        );
        params.push(
          importLogId,
          sourceId,
          row.entityType,
          row.sourceRecordId,
          json(row.payload),
          row.recordHash,
          json(row.errors),
          row.valid ? 'valid' : 'invalid',
        );
      });

      const result = await client.query<{ status: string }>(
        `INSERT INTO staging_records (
           import_log_id, source_id, entity_type, source_record_id,
           payload, record_hash, errors, status
         ) VALUES ${values.join(', ')}
         ON CONFLICT (import_log_id, record_hash) DO NOTHING
         RETURNING status`,
        params,
      );

      staged += result.rows.length;
      duplicates += chunk.length - result.rows.length;
      invalid += result.rows.filter((row) => row.status === 'invalid').length;
    }

    return { staged, duplicates, invalid };
  });
}

async function resolveSubstance(
  client: PoolClient,
  payload: Record<string, unknown>,
  options: {
    role: 'food_additive' | 'cosmetic_ingredient' | 'other';
    canonicalName: string;
    canonicalNameAr?: string | null;
    cas?: string | null;
    ec?: string | null;
    description?: string | null;
    sourceRecordId?: string | null;
    context: PromoteContext;
  },
): Promise<{ id: string; confidence: number; matched: 'identifier' | 'name' | 'created' }> {
  const cas = options.cas ? normalizeIdentifierValue('cas', options.cas) : '';
  const ec = options.ec ? normalizeIdentifierValue('ec', options.ec) : '';

  for (const [scheme, value] of [
    ['cas', cas],
    ['ec', ec],
  ] as const) {
    if (!value) continue;
    const byIdentifier = await client.query<{ substance_id: string }>(
      `SELECT substance_id FROM substance_identifiers
       WHERE scheme = $1::identifier_scheme AND value = $2
       LIMIT 1`,
      [scheme, value],
    );
    if (byIdentifier.rows[0]) {
      return { id: byIdentifier.rows[0].substance_id, confidence: 1, matched: 'identifier' };
    }
  }

  if (cas || ec) {
    const byPrimary = await client.query<{ id: string }>(
      `SELECT id FROM chemical_substances
       WHERE ($1 <> '' AND cas_primary = $1) OR ($2 <> '' AND ec_primary = $2)
       LIMIT 1`,
      [cas, ec],
    );
    if (byPrimary.rows[0]) {
      return { id: byPrimary.rows[0].id, confidence: 1, matched: 'identifier' };
    }
  }

  const normalized = normalizeName(options.canonicalName);
  const byName = await client.query<{ id: string }>(
    `SELECT id FROM chemical_substances
     WHERE normalized_name = $1
     ORDER BY (role = $2::substance_role) DESC
     LIMIT 1`,
    [normalized, options.role],
  );
  if (byName.rows[0]) {
    return { id: byName.rows[0].id, confidence: 0.9, matched: 'name' };
  }

  const created = await client.query<{ id: string }>(
    `INSERT INTO chemical_substances (
       canonical_name, canonical_name_ar, description, cas_primary, ec_primary,
       role, normalized_name, verification_state, confidence,
       source_id, source_version_id, source_record_id, retrieved_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'unverified', $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      options.canonicalName,
      options.canonicalNameAr ?? null,
      options.description ?? null,
      cas || null,
      ec || null,
      options.role,
      normalized,
      0.5,
      options.context.sourceId,
      options.context.sourceVersionId,
      options.sourceRecordId ?? text(payload.sourceRecordId),
      options.context.retrievedAt,
    ],
  );
  const id = created.rows[0].id;

  for (const [scheme, value] of [
    ['cas', cas],
    ['ec', ec],
  ] as const) {
    if (!value) continue;
    await client.query(
      `INSERT INTO substance_identifiers
         (substance_id, scheme, value, is_primary, verification_state)
       VALUES ($1, $2::identifier_scheme, $3, true, 'unverified')
       ON CONFLICT DO NOTHING`,
      [id, scheme, value],
    );
  }

  await writeAudit(
    client,
    'chemical_substances',
    id,
    'insert',
    null,
    { canonicalName: options.canonicalName, role: options.role },
    `استيراد من ${options.context.sourceKey}`,
  );

  return { id, confidence: 0.5, matched: 'created' };
}

async function addIdentifiers(
  client: PoolClient,
  substanceId: string,
  identifiers: Array<{ scheme: string; value: string }>,
): Promise<void> {
  for (const identifier of identifiers) {
    const value = normalizeIdentifierValue(identifier.scheme, identifier.value);
    if (!value) continue;
    await client.query(
      `INSERT INTO substance_identifiers
         (substance_id, scheme, value, verification_state)
       VALUES ($1, $2::identifier_scheme, $3, 'unverified')
       ON CONFLICT DO NOTHING`,
      [substanceId, identifier.scheme, value],
    );
  }
}

async function addSynonyms(
  client: PoolClient,
  substanceId: string,
  names: string[],
  synonymType: string,
  language = 'en',
): Promise<void> {
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    await client.query(
      `INSERT INTO substance_synonyms (substance_id, name, language, synonym_type, verification_state)
       VALUES ($1, $2, $3, $4, 'unverified')
       ON CONFLICT DO NOTHING`,
      [substanceId, trimmed, language, synonymType],
    );
  }
}

async function upsertProduct(
  client: PoolClient,
  kind: 'food' | 'cosmetic',
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged'> {
  const table = PRODUCT_TABLES[kind];
  const payload = row.payload;
  const name = text(payload.name);
  if (!name) throw new Error('اسم المنتج مطلوب.');

  const metadata = {
    ...(typeof payload.metadata === 'object' && payload.metadata ? payload.metadata : {}),
    _record_hash: row.recordHash,
  };

  const existing = await client.query<{ id: string; hash: string | null }>(
    `SELECT id, metadata->>'_record_hash' AS hash
     FROM ${table}
     WHERE source_id = $1 AND source_record_id = $2`,
    [context.sourceId, row.sourceRecordId],
  );
  if (existing.rows[0]?.hash === row.recordHash) return 'unchanged';

  const result = await client.query<{ id: string }>(
    `INSERT INTO ${table} (
       barcode, name, brand, category, quantity, countries,
       source_id, source_record_id, source_version_id, retrieved_at,
       verification_state, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'unverified', $11::jsonb)
     ON CONFLICT (source_id, source_record_id) DO UPDATE SET
       barcode = EXCLUDED.barcode,
       name = EXCLUDED.name,
       brand = EXCLUDED.brand,
       category = EXCLUDED.category,
       quantity = EXCLUDED.quantity,
       countries = EXCLUDED.countries,
       source_version_id = EXCLUDED.source_version_id,
       retrieved_at = EXCLUDED.retrieved_at,
       metadata = EXCLUDED.metadata,
       updated_at = now()
     RETURNING id`,
    [
      text(payload.barcode),
      name,
      text(payload.brand),
      text(payload.category),
      text(payload.quantity),
      stringList(payload.countries),
      context.sourceId,
      row.sourceRecordId,
      context.sourceVersionId,
      context.retrievedAt,
      json(metadata),
    ],
  );
  const id = result.rows[0].id;

  if (existing.rows[0]) {
    await writeAudit(
      client,
      table,
      id,
      'update',
      { hash: existing.rows[0].hash },
      { hash: row.recordHash },
      `تحديث من ${context.sourceKey}`,
    );
    return 'updated';
  }

  await writeAudit(
    client,
    table,
    id,
    'insert',
    null,
    { name, barcode: text(payload.barcode) },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function upsertLabel(
  client: PoolClient,
  kind: 'food' | 'cosmetic',
  productId: string,
  row: StagedRow,
  context: PromoteContext,
): Promise<void> {
  const payload = row.payload;
  const ingredientsText = text(payload.ingredientsText);
  const nutritionText = text(payload.nutritionText);
  if (!ingredientsText && !nutritionText) return;

  const checksum = hashRecord({ ingredientsText, nutritionText });
  const column = kind === 'food' ? 'food_product_id' : 'cosmetic_product_id';
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO product_label_records (
       product_kind, ${column}, raw_ingredients_text, raw_nutrition_text,
       label_language, image_url, image_license,
       source_id, source_record_id, source_version_id, retrieved_at,
       verification_state, checksum
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'unverified', $12)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      kind,
      productId,
      ingredientsText,
      nutritionText,
      text(payload.language),
      text(payload.imageUrl),
      text(payload.imageLicense),
      context.sourceId,
      row.sourceRecordId,
      context.sourceVersionId,
      context.retrievedAt,
      checksum,
    ],
  );
  if (inserted.rows[0]) {
    await writeAudit(
      client,
      'product_label_records',
      inserted.rows[0].id,
      'insert',
      null,
      { kind, checksum, hasIngredients: Boolean(ingredientsText) },
      `استيراد من ${context.sourceKey}`,
    );
  }
}

async function upsertNutrients(
  client: PoolClient,
  productId: string,
  row: StagedRow,
  context: PromoteContext,
): Promise<void> {
  const nutrients = Array.isArray(row.payload.nutrients) ? row.payload.nutrients : [];
  for (const entry of nutrients) {
    if (!entry || typeof entry !== 'object') continue;
    const nutrient = entry as Record<string, unknown>;
    const code = text(nutrient.code);
    const nutrientName = text(nutrient.name);
    const unit = text(nutrient.unit);
    const basis = text(nutrient.basis);
    if (!code || !nutrientName || !unit) continue;
    if (basis !== '100g' && basis !== '100ml' && basis !== 'serving') continue;

    const amount = numeric(nutrient.amount);
    const servingSize = numeric(nutrient.servingSize);

    const existing = await client.query<{ id: string; amount: string | null; unit: string }>(
      `SELECT id, amount, unit FROM nutrient_composition
       WHERE food_product_id = $1 AND nutrient_code = $2 AND basis = $3
         AND coalesce(serving_size, 0) = coalesce($4, 0)`,
      [productId, code, basis, servingSize],
    );

    if (existing.rows[0]) {
      const previous = existing.rows[0].amount == null ? null : Number(existing.rows[0].amount);
      if (previous === amount) continue;
      await client.query(
        `UPDATE nutrient_composition SET
           amount = $2, unit = $3, nutrient_name = $4,
           source_version_id = $5, retrieved_at = $6
         WHERE id = $1`,
        [
          existing.rows[0].id,
          amount,
          unit,
          nutrientName,
          context.sourceVersionId,
          context.retrievedAt,
        ],
      );
      await writeAudit(
        client,
        'nutrient_composition',
        existing.rows[0].id,
        'update',
        { amount: previous, unit: existing.rows[0].unit },
        { amount, unit },
        `تحديث من ${context.sourceKey}`,
      );
      continue;
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO nutrient_composition (
         food_product_id, nutrient_code, nutrient_name, amount, unit, basis,
         serving_size, source_id, source_record_id, source_version_id,
         retrieved_at, verification_state
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'unverified')
       RETURNING id`,
      [
        productId,
        code,
        nutrientName,
        amount,
        unit,
        basis,
        servingSize,
        context.sourceId,
        row.sourceRecordId,
        context.sourceVersionId,
        context.retrievedAt,
      ],
    );
    await writeAudit(
      client,
      'nutrient_composition',
      inserted.rows[0].id,
      'insert',
      null,
      { code, amount, unit, basis },
      `استيراد من ${context.sourceKey}`,
    );
  }
}

async function promoteProduct(
  client: PoolClient,
  kind: 'food' | 'cosmetic',
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged'> {
  const action = await upsertProduct(client, kind, row, context);

  const table = PRODUCT_TABLES[kind];
  const found = await client.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE source_id = $1 AND source_record_id = $2`,
    [context.sourceId, row.sourceRecordId],
  );
  const productId = found.rows[0].id;
  // Labels and nutrients can change even when the product header did not.
  await upsertLabel(client, kind, productId, row, context);
  if (kind === 'food') await upsertNutrients(client, productId, row, context);
  return action;
}

async function promoteCosmeticIngredient(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged' | 'preserved'> {
  const payload = row.payload;
  const inciName = text(payload.inciName);
  if (!inciName) throw new Error('اسم INCI مطلوب.');

  const substance = await resolveSubstance(client, payload, {
    role: 'cosmetic_ingredient',
    canonicalName: inciName,
    canonicalNameAr: text(payload.nameAr),
    cas: text(payload.cas),
    ec: text(payload.ec),
    description: text(payload.description),
    sourceRecordId: row.sourceRecordId,
    context,
  });

  await addIdentifiers(client, substance.id, [
    { scheme: 'cas', value: text(payload.cas) ?? '' },
    { scheme: 'ec', value: text(payload.ec) ?? '' },
    { scheme: 'inci', value: inciName },
  ]);
  await addSynonyms(client, substance.id, stringList(payload.synonyms), 'common');
  await addSynonyms(client, substance.id, [inciName], 'inci');

  const normalized = normalizeName(inciName);
  const functions = stringList(payload.functions);
  const description = text(payload.description);
  const state = verificationState(payload.verificationState);
  const metadata = metadataJson(payload.metadata);
  const lastReviewed = dateOnly(payload.lastReviewedAt);

  const existing = await client.query<{
    id: string;
    normalized_name: string | null;
    inci_name: string;
    description: string | null;
    verification_state: string;
    metadata_same: boolean;
    source_id: string;
    source_record_id: string | null;
  }>(
    `SELECT id, normalized_name, inci_name, description, verification_state,
            (metadata = $2::jsonb) AS metadata_same, source_id, source_record_id
     FROM cosmetic_ingredients WHERE substance_id = $1`,
    [substance.id, metadata],
  );

  if (existing.rows[0]) {
    if (
      existing.rows[0].normalized_name === normalized &&
      existing.rows[0].inci_name === inciName &&
      existing.rows[0].description === description &&
      existing.rows[0].verification_state === state &&
      existing.rows[0].metadata_same &&
      existing.rows[0].source_id === context.sourceId &&
      existing.rows[0].source_record_id === row.sourceRecordId &&
      (await sameArray(client, 'cosmetic_ingredients', existing.rows[0].id, 'functions', functions))
    ) {
      return 'unchanged';
    }
    if (isDowngrade(state, existing.rows[0].verification_state)) {
      await writeAudit(
        client,
        'cosmetic_ingredients',
        existing.rows[0].id,
        'reject',
        { verificationState: existing.rows[0].verification_state },
        { verificationState: state },
        `رُفض استبدال سجل أعلى ثقة من ${context.sourceKey}`,
      );
      return 'preserved';
    }
    await client.query(
      `UPDATE cosmetic_ingredients SET
         inci_name = $2, functions = $3, description = $4, normalized_name = $5,
         verification_state = $6, metadata = $7::jsonb, last_reviewed_at = $8,
         source_version_id = $9, retrieved_at = $10,
         source_id = $11, source_record_id = $12, updated_at = now()
       WHERE id = $1`,
      [
        existing.rows[0].id,
        inciName,
        functions,
        description,
        normalized,
        state,
        metadata,
        lastReviewed,
        context.sourceVersionId,
        context.retrievedAt,
        context.sourceId,
        row.sourceRecordId,
      ],
    );
    await writeAudit(
      client,
      'cosmetic_ingredients',
      existing.rows[0].id,
      'update',
      { normalizedName: existing.rows[0].normalized_name },
      { normalizedName: normalized },
      `تحديث من ${context.sourceKey}`,
    );
    return 'updated';
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO cosmetic_ingredients (
       substance_id, inci_name, functions, description, normalized_name,
       verification_state, metadata, last_reviewed_at,
       source_id, source_version_id, source_record_id, retrieved_at
     ) VALUES ($1, $2, $3, $4, $5, $6::verification_state, $7::jsonb, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      substance.id,
      inciName,
      functions,
      description,
      normalized,
      state,
      metadata,
      lastReviewed,
      context.sourceId,
      context.sourceVersionId,
      row.sourceRecordId,
      context.retrievedAt,
    ],
  );
  await writeAudit(
    client,
    'cosmetic_ingredients',
    inserted.rows[0].id,
    'insert',
    null,
    { inciName, matched: substance.matched, confidence: substance.confidence },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function sameArray(
  client: Queryable,
  table: string,
  id: string,
  column: string,
  expected: string[],
): Promise<boolean> {
  const result = await client.query<{ value: string[] | null }>(
    `SELECT ${column} AS value FROM ${table} WHERE id = $1`,
    [id],
  );
  const current = result.rows[0]?.value ?? [];
  return current.length === expected.length && current.every((entry, index) => entry === expected[index]);
}

async function promoteFoodAdditive(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged' | 'preserved'> {
  const payload = row.payload;
  const canonicalName = text(payload.canonicalName);
  if (!canonicalName) throw new Error('اسم المادة مطلوب.');

  const eNumber = text(payload.eNumber);
  const insNumber = text(payload.insNumber);

  let substanceId: string | null = null;
  if (eNumber) {
    const normalized = normalizeIdentifierValue('e_number', eNumber);
    const byE = await client.query<{ substance_id: string }>(
      `SELECT substance_id FROM substance_identifiers
       WHERE scheme = 'e_number' AND value = $1 LIMIT 1`,
      [normalized],
    );
    substanceId = byE.rows[0]?.substance_id ?? null;
  }

  let substance: { id: string; confidence: number; matched: string };
  if (substanceId) {
    substance = { id: substanceId, confidence: 1, matched: 'identifier' };
  } else {
    substance = await resolveSubstance(client, payload, {
      role: 'food_additive',
      canonicalName,
      canonicalNameAr: text(payload.nameAr),
      cas: text(payload.cas),
      ec: text(payload.ec),
      description: text(payload.description),
      sourceRecordId: row.sourceRecordId,
      context,
    });
  }

  await addIdentifiers(client, substance.id, [
    { scheme: 'cas', value: text(payload.cas) ?? '' },
    { scheme: 'ec', value: text(payload.ec) ?? '' },
    { scheme: 'e_number', value: eNumber ?? '' },
    { scheme: 'ins', value: insNumber ?? '' },
  ]);
  await addSynonyms(client, substance.id, stringList(payload.synonyms), 'common');

  const normalized = normalizeName(canonicalName);
  const state = verificationState(payload.verificationState);
  const metadata = metadataJson(payload.metadata);
  const lastReviewed = dateOnly(payload.lastReviewedAt);
  const existing = await client.query<{
    id: string;
    normalized_name: string | null;
    e_number: string | null;
    ins_number: string | null;
    verification_state: string;
    metadata_same: boolean;
    source_id: string;
    source_record_id: string | null;
  }>(
    `SELECT id, normalized_name, e_number, ins_number, verification_state,
            (metadata = $2::jsonb) AS metadata_same, source_id, source_record_id
     FROM food_additives WHERE substance_id = $1`,
    [substance.id, metadata],
  );
  const functionalClasses = stringList(payload.functionalClasses);

  if (existing.rows[0]) {
    if (
      existing.rows[0].normalized_name === normalized &&
      existing.rows[0].e_number === eNumber &&
      existing.rows[0].ins_number === insNumber &&
      existing.rows[0].verification_state === state &&
      existing.rows[0].metadata_same &&
      existing.rows[0].source_id === context.sourceId &&
      existing.rows[0].source_record_id === row.sourceRecordId &&
      (await sameArray(client, 'food_additives', existing.rows[0].id, 'functional_classes', functionalClasses))
    ) {
      return 'unchanged';
    }
    if (isDowngrade(state, existing.rows[0].verification_state)) {
      await writeAudit(
        client,
        'food_additives',
        existing.rows[0].id,
        'reject',
        { verificationState: existing.rows[0].verification_state },
        { verificationState: state },
        `رُفض استبدال سجل أعلى ثقة من ${context.sourceKey}`,
      );
      return 'preserved';
    }
    await client.query(
      `UPDATE food_additives SET
         e_number = $2, ins_number = $3, functional_classes = $4,
         normalized_name = $5, verification_state = $6, metadata = $7::jsonb,
         last_reviewed_at = $8, source_version_id = $9, retrieved_at = $10,
         source_id = $11, source_record_id = $12, updated_at = now()
       WHERE id = $1`,
      [
        existing.rows[0].id,
        eNumber,
        insNumber,
        functionalClasses,
        normalized,
        state,
        metadata,
        lastReviewed,
        context.sourceVersionId,
        context.retrievedAt,
        context.sourceId,
        row.sourceRecordId,
      ],
    );
    await writeAudit(
      client,
      'food_additives',
      existing.rows[0].id,
      'update',
      { normalizedName: existing.rows[0].normalized_name },
      { normalizedName: normalized, eNumber, insNumber },
      `تحديث من ${context.sourceKey}`,
    );
    return 'updated';
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO food_additives (
       substance_id, e_number, ins_number, functional_classes, normalized_name,
       verification_state, metadata, last_reviewed_at,
       source_id, source_version_id, source_record_id, retrieved_at
     ) VALUES ($1, $2, $3, $4, $5, $6::verification_state, $7::jsonb, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      substance.id,
      eNumber,
      insNumber,
      functionalClasses,
      normalized,
      state,
      metadata,
      lastReviewed,
      context.sourceId,
      context.sourceVersionId,
      row.sourceRecordId,
      context.retrievedAt,
    ],
  );
  await writeAudit(
    client,
    'food_additives',
    inserted.rows[0].id,
    'insert',
    null,
    { canonicalName, eNumber, matched: substance.matched, confidence: substance.confidence },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function ensureSourceDocument(
  client: PoolClient,
  payload: Record<string, unknown>,
  context: PromoteContext,
  documentType: 'regulation' | 'scientific_opinion' | 'evaluation' | 'other',
): Promise<string> {
  const externalId = text(payload.sourceDocumentExternalId);
  if (!externalId) throw new Error('sourceDocumentExternalId مطلوب.');
  const title = text(payload.sourceDocumentTitle) ?? externalId;
  const checksum = hashRecord({ externalId, title, url: text(payload.sourceDocumentUrl) });

  const result = await client.query<{ id: string }>(
    `INSERT INTO source_documents (
       source_id, external_id, title, document_type, url, jurisdiction_code,
       language, published_at, checksum, version_label
     ) VALUES ($1, $2, $3, $4::evidence_type, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (source_id, external_id, checksum) DO UPDATE SET
       title = EXCLUDED.title,
       url = EXCLUDED.url,
       retrieved_at = now()
     RETURNING id`,
    [
      context.sourceId,
      externalId,
      title,
      documentType,
      text(payload.sourceDocumentUrl),
      text(payload.jurisdiction),
      text(payload.language),
      dateOnly(payload.sourceDocumentDate),
      checksum,
      context.sourceKey,
    ],
  );
  return result.rows[0].id;
}

async function resolvePayloadSubstance(
  client: PoolClient,
  payload: Record<string, unknown>,
  context: PromoteContext,
): Promise<string> {
  const substanceId = text(payload.substanceId);
  if (substanceId) return substanceId;
  const substanceName = text(payload.substanceName);
  if (!substanceName) throw new Error('المادة مطلوبة.');
  const resolved = await resolveSubstance(client, payload, {
    role: 'other',
    canonicalName: substanceName,
    cas: text(payload.cas),
    ec: text(payload.ec),
    context,
  });
  return resolved.id;
}

async function promoteRegulatoryLimit(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'unchanged'> {
  const payload = row.payload;
  const substanceId = await resolvePayloadSubstance(client, payload, context);
  const sourceDocumentId = await ensureSourceDocument(client, payload, context, 'regulation');

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO regulatory_limits (
       substance_id, jurisdiction_code, context, food_category, product_type,
       exposure_route, limit_kind, legal_status, max_value, unit,
       conditions_ar, conditions_en, effective_from, effective_to,
       source_document_id, source_version_id, source_record_id,
       verification_state, retrieved_at, record_hash
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7::limit_kind, $8::legal_status, $9, $10,
       $11, $12, $13, $14,
       $15, $16, $17,
       $18::verification_state, $19, $20
     )
     ON CONFLICT (record_hash) DO UPDATE SET
       verification_state = EXCLUDED.verification_state,
       source_version_id = EXCLUDED.source_version_id,
       retrieved_at = EXCLUDED.retrieved_at
     WHERE regulatory_limits.verification_state <> EXCLUDED.verification_state
     RETURNING id`,
    [
      substanceId,
      text(payload.jurisdiction),
      text(payload.context),
      text(payload.foodCategory),
      text(payload.productType),
      text(payload.exposureRoute),
      text(payload.limitKind),
      text(payload.legalStatus),
      numeric(payload.maxValue),
      text(payload.unit),
      text(payload.conditionsAr),
      text(payload.conditionsEn),
      dateOnly(payload.effectiveFrom),
      dateOnly(payload.effectiveTo),
      sourceDocumentId,
      context.sourceVersionId,
      row.sourceRecordId,
      verificationState(payload.verificationState),
      context.retrievedAt,
      row.recordHash,
    ],
  );

  if (!inserted.rows[0]) return 'unchanged';
  await writeAudit(
    client,
    'regulatory_limits',
    inserted.rows[0].id,
    'insert',
    null,
    { jurisdiction: text(payload.jurisdiction), legalStatus: text(payload.legalStatus) },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function promoteScientificAssessment(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged'> {
  const payload = row.payload;
  const substanceId = await resolvePayloadSubstance(client, payload, context);
  const sourceDocumentId = await ensureSourceDocument(
    client,
    payload,
    context,
    'scientific_opinion',
  );

  const state = verificationState(payload.verificationState);
  const existing = await client.query<{ id: string; verification_state: string }>(
    `SELECT id, verification_state FROM scientific_assessments
     WHERE source_document_id = $1 AND body = $2
       AND coalesce(assessment_id, '') = coalesce($3, '')`,
    [sourceDocumentId, text(payload.body), text(payload.assessmentId)],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].verification_state === state) return 'unchanged';
    await client.query(
      `UPDATE scientific_assessments
       SET verification_state = $2::verification_state, metadata = $3::jsonb,
           retrieved_at = $4
       WHERE id = $1`,
      [existing.rows[0].id, state, json(payload.metadata ?? {}), context.retrievedAt],
    );
    await writeAudit(
      client,
      'scientific_assessments',
      existing.rows[0].id,
      'update',
      { verificationState: existing.rows[0].verification_state },
      { verificationState: state },
      `ترقية حالة التحقق من ${context.sourceKey}`,
    );
    return 'updated';
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO scientific_assessments (
       substance_id, body, assessment_id, title, conclusion, conclusion_ar,
       population, exposure_route, opinion_date, published_at, url,
       jurisdiction_code, source_document_id, source_version_id,
       source_record_id, verification_state, retrieved_at, metadata, record_hash
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12, $13, $14,
       $15, $16::verification_state, $17, $18::jsonb, $19
     )
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      substanceId,
      text(payload.body),
      text(payload.assessmentId),
      text(payload.title),
      text(payload.conclusion),
      text(payload.conclusionAr),
      text(payload.population),
      text(payload.exposureRoute),
      dateOnly(payload.opinionDate),
      dateOnly(payload.publishedAt),
      text(payload.url),
      text(payload.jurisdiction),
      sourceDocumentId,
      context.sourceVersionId,
      row.sourceRecordId,
      state,
      context.retrievedAt,
      json(payload.metadata ?? {}),
      row.recordHash,
    ],
  );
  if (!inserted.rows[0]) return 'unchanged';
  await writeAudit(
    client,
    'scientific_assessments',
    inserted.rows[0].id,
    'insert',
    null,
    { body: text(payload.body), title: text(payload.title) },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function promoteReference(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged' | 'preserved'> {
  const payload = row.payload;
  const referenceId = text(payload.referenceId);
  if (!referenceId) throw new Error('referenceId مطلوب.');
  const authority = text(payload.authority);
  if (!authority) throw new Error('authority مطلوب.');

  const state = verificationState(payload.verificationState);
  const metadata = metadataJson(payload.metadata);
  const fields = {
    authority,
    titleAr: text(payload.titleAr),
    titleEn: text(payload.titleEn),
    documentNumber: text(payload.documentNumber),
    referenceType: text(payload.referenceType),
    url: text(payload.url),
    publishedLabel: text(payload.publishedLabel),
    publishedAt: dateOnly(payload.publishedAt),
    sourceUpdatedAt: dateOnly(payload.sourceUpdatedAt),
    accessedAt: dateOnly(payload.accessedAt),
    noteAr: text(payload.noteAr),
  };

  const existing = await client.query<{
    id: string;
    authority: string;
    title_ar: string | null;
    title_en: string | null;
    url: string | null;
    verification_state: string;
    metadata_same: boolean;
  }>(
    `SELECT id, authority, title_ar, title_en, url, verification_state,
            (metadata = $2::jsonb) AS metadata_same
     FROM knowledge_references WHERE reference_id = $1`,
    [referenceId, metadata],
  );

  if (existing.rows[0]) {
    const current = existing.rows[0];
    if (
      current.authority === fields.authority &&
      current.title_ar === fields.titleAr &&
      current.title_en === fields.titleEn &&
      current.url === fields.url &&
      current.verification_state === state &&
      current.metadata_same
    ) {
      return 'unchanged';
    }
    if (isDowngrade(state, current.verification_state)) {
      await writeAudit(
        client,
        'knowledge_references',
        current.id,
        'reject',
        { verificationState: current.verification_state },
        { verificationState: state },
        `رُفض استبدال مرجع أعلى ثقة من ${context.sourceKey}`,
      );
      return 'preserved';
    }
    await client.query(
      `UPDATE knowledge_references SET
         authority = $2, title_ar = $3, title_en = $4, document_number = $5,
         reference_type = $6, url = $7, published_label = $8, published_at = $9,
         source_updated_at = $10, accessed_at = $11, note_ar = $12,
         verification_state = $13::verification_state, metadata = $14::jsonb,
         source_version_id = $15, retrieved_at = $16, updated_at = now()
       WHERE id = $1`,
      [
        current.id,
        fields.authority,
        fields.titleAr,
        fields.titleEn,
        fields.documentNumber,
        fields.referenceType,
        fields.url,
        fields.publishedLabel,
        fields.publishedAt,
        fields.sourceUpdatedAt,
        fields.accessedAt,
        fields.noteAr,
        state,
        metadata,
        context.sourceVersionId,
        context.retrievedAt,
      ],
    );
    await writeAudit(
      client,
      'knowledge_references',
      current.id,
      'update',
      { authority: current.authority, titleAr: current.title_ar },
      { authority: fields.authority, titleAr: fields.titleAr },
      `تحديث من ${context.sourceKey}`,
    );
    return 'updated';
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO knowledge_references (
       reference_id, authority, title_ar, title_en, document_number,
       reference_type, url, published_label, published_at, source_updated_at,
       accessed_at, note_ar, verification_state, metadata,
       source_id, source_version_id, source_record_id, retrieved_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10,
       $11, $12, $13::verification_state, $14::jsonb,
       $15, $16, $17, $18
     )
     RETURNING id`,
    [
      referenceId,
      fields.authority,
      fields.titleAr,
      fields.titleEn,
      fields.documentNumber,
      fields.referenceType,
      fields.url,
      fields.publishedLabel,
      fields.publishedAt,
      fields.sourceUpdatedAt,
      fields.accessedAt,
      fields.noteAr,
      state,
      metadata,
      context.sourceId,
      context.sourceVersionId,
      row.sourceRecordId,
      context.retrievedAt,
    ],
  );
  await writeAudit(
    client,
    'knowledge_references',
    inserted.rows[0].id,
    'insert',
    null,
    { referenceId, authority: fields.authority },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

async function promoteToxicologicalEndpoint(
  client: PoolClient,
  row: StagedRow,
  context: PromoteContext,
): Promise<'inserted' | 'updated' | 'unchanged'> {
  const payload = row.payload;
  const endpointType = text(payload.endpointType);
  if (!endpointType) throw new Error('endpointType مطلوب.');

  const substanceId = await resolvePayloadSubstance(client, payload, context);
  const sourceDocumentId = await ensureSourceDocument(client, payload, context, 'evaluation');
  const value = numeric(payload.value);
  const unit = text(payload.unit);

  const state = verificationState(payload.verificationState);
  const existing = await client.query<{ id: string; verification_state: string }>(
    `SELECT id, verification_state FROM toxicological_endpoints
     WHERE source_document_id = $1 AND endpoint_type = $2
       AND coalesce(value::text, '') = coalesce($3, '')
       AND coalesce(unit, '') = coalesce($4, '')
     LIMIT 1`,
    [sourceDocumentId, endpointType, value?.toString() ?? null, unit],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].verification_state === state) return 'unchanged';
    await client.query(
      `UPDATE toxicological_endpoints
       SET verification_state = $2::verification_state, metadata = $3::jsonb,
           retrieved_at = $4
       WHERE id = $1`,
      [existing.rows[0].id, state, metadataJson(payload.metadata), context.retrievedAt],
    );
    await writeAudit(
      client,
      'toxicological_endpoints',
      existing.rows[0].id,
      'update',
      { verificationState: existing.rows[0].verification_state },
      { verificationState: state },
      `ترقية حالة التحقق من ${context.sourceKey}`,
    );
    return 'updated';
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO toxicological_endpoints (
       substance_id, endpoint_type, value, unit, species, study_type,
       reference_point, adi, tolerable_intake, genotoxicity,
       source_document_id, source_version_id, source_record_id,
       verification_state, retrieved_at, metadata
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13,
       $14::verification_state, $15, $16::jsonb
     )
     RETURNING id`,
    [
      substanceId,
      endpointType,
      value,
      unit,
      text(payload.species),
      text(payload.studyType),
      text(payload.referencePoint),
      endpointType === 'adi' ? value : numeric(payload.adi),
      numeric(payload.tolerableIntake),
      text(payload.genotoxicity),
      sourceDocumentId,
      context.sourceVersionId,
      row.sourceRecordId,
      state,
      context.retrievedAt,
      metadataJson(payload.metadata),
    ],
  );
  await writeAudit(
    client,
    'toxicological_endpoints',
    inserted.rows[0].id,
    'insert',
    null,
    { endpointType, value, unit },
    `استيراد من ${context.sourceKey}`,
  );
  return 'inserted';
}

/**
 * Promotes valid staged rows in resumable batches. Each batch is its own
 * transaction; a failing row is marked invalid without losing the batch.
 */
export async function promoteStaging(
  pool: Pool,
  importLogId: string,
  context: PromoteContext,
  batchSize = 250,
): Promise<PromoteSummary> {
  const summary: PromoteSummary = { imported: 0, unchanged: 0, preserved: 0, failed: 0 };

  for (;;) {
    const batch = await pool.query<{
      id: string;
      entity_type: EntityType;
      source_record_id: string | null;
      payload: Record<string, unknown>;
      record_hash: string;
    }>(
      `SELECT id, entity_type, source_record_id, payload, record_hash
       FROM staging_records
       WHERE import_log_id = $1 AND status = 'valid'
       ORDER BY id
       LIMIT $2`,
      [importLogId, batchSize],
    );
    if (batch.rows.length === 0) break;

    await withTransaction(pool, async (client) => {
      for (const staged of batch.rows) {
        await client.query('SAVEPOINT staged_row');
        const row: StagedRow = {
          entityType: staged.entity_type,
          sourceRecordId: staged.source_record_id ?? '',
          payload: staged.payload,
          recordHash: staged.record_hash,
          valid: true,
          errors: [],
        };
        try {
          let action: 'inserted' | 'updated' | 'unchanged' | 'preserved' = 'unchanged';
          switch (staged.entity_type) {
            case 'food_product':
              action = await promoteProduct(client, 'food', row, context);
              break;
            case 'cosmetic_product':
              action = await promoteProduct(client, 'cosmetic', row, context);
              break;
            case 'cosmetic_ingredient':
              action = await promoteCosmeticIngredient(client, row, context);
              break;
            case 'food_additive':
              action = await promoteFoodAdditive(client, row, context);
              break;
            case 'regulatory_limit':
              action = await promoteRegulatoryLimit(client, row, context);
              break;
            case 'scientific_assessment':
              action = await promoteScientificAssessment(client, row, context);
              break;
            case 'reference':
              action = await promoteReference(client, row, context);
              break;
            case 'toxicological_endpoint':
              action = await promoteToxicologicalEndpoint(client, row, context);
              break;
            default:
              throw new Error(`نوع كيان غير مدعوم: ${staged.entity_type}`);
          }

          if (action === 'unchanged') summary.unchanged += 1;
          else if (action === 'preserved') summary.preserved += 1;
          else summary.imported += 1;

          await client.query(
            `UPDATE staging_records SET status = 'imported' WHERE id = $1`,
            [staged.id],
          );
          await client.query('RELEASE SAVEPOINT staged_row');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          summary.failed += 1;
          await client.query('ROLLBACK TO SAVEPOINT staged_row');
          await client.query('RELEASE SAVEPOINT staged_row');
          await client.query(
            `UPDATE staging_records
             SET status = 'invalid', errors = errors || $2::jsonb
             WHERE id = $1`,
            [staged.id, json([{ field: '_import', message }])],
          );
        }
      }
    });
  }

  return summary;
}

export interface QualitySnapshot {
  overview: Record<string, number>;
  bySource: Array<Record<string, unknown>>;
  generatedAt: string;
}

export async function readQuality(pool: Pool): Promise<QualitySnapshot> {
  const overview = await pool.query<Record<string, string | number>>(
    'SELECT * FROM v_quality_overview',
  );
  const bySource = await pool.query<Record<string, unknown>>(
    'SELECT * FROM v_quality_by_source',
  );
  const overviewRow: Record<string, number> = {};
  for (const [key, value] of Object.entries(overview.rows[0] ?? {})) {
    const parsed = typeof value === 'number' ? value : Number(value);
    overviewRow[key] = Number.isFinite(parsed) ? parsed : 0;
  }
  return {
    overview: overviewRow,
    bySource: bySource.rows,
    generatedAt: new Date().toISOString(),
  };
}

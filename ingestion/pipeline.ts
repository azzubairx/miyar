import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { Pool } from 'pg';
import type {
  ImportRow,
  ImportSummary,
  SourceDefinition,
  SourceRegistry,
} from './types';
import { getAdapter } from './adapters';
import type { SourceAdapter } from './adapters/types';
import { decideImport, type LicenseDecision } from './lib/license';
import { hashRecord } from './lib/normalize';
import { validateRow } from './lib/validate';
import {
  createPool,
  describeError,
  finishImport,
  promoteStaging,
  stageRows,
  startImport,
  syncSourceRegistry,
  type StagedRow,
} from './db';

const REGISTRY_URL = new URL('./sources.json', import.meta.url);
const STAGE_BATCH = 200;

export class ImportRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportRefusedError';
  }
}

export async function loadRegistry(): Promise<SourceRegistry> {
  const raw = await readFile(REGISTRY_URL, 'utf8');
  return JSON.parse(raw) as SourceRegistry;
}

export async function findSource(key: string): Promise<SourceDefinition> {
  const registry = await loadRegistry();
  const source = registry.sources.find((entry) => entry.key === key);
  if (!source) throw new ImportRefusedError(`مصدر غير معروف: ${key}`);
  return source;
}

export async function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export interface RunImportOptions {
  sourceKey: string;
  filePath: string;
  versionLabel: string;
  /** Force staging even for a verified source. */
  stagingOnly?: boolean;
  /** Parse and validate only; no database writes. */
  dryRun?: boolean;
  /** Re-import a version that already completed with the same checksum. */
  force?: boolean;
  /** Limit parsed rows, for smoke tests. */
  maxRows?: number;
  /** Injected pool (tests); created from DATABASE_URL otherwise. */
  pool?: Pool;
}

function emptySummary(
  source: SourceDefinition,
  versionLabel: string,
  decision: LicenseDecision,
): ImportSummary {
  return {
    sourceKey: source.key,
    versionLabel,
    recordsRead: 0,
    recordsStaged: 0,
    recordsImported: 0,
    recordsRejected: 0,
    duplicates: 0,
    unchanged: 0,
    preserved: 0,
    stagingOnly: decision.mode === 'staging',
    dryRun: false,
    skipped: false,
    licenseMode: decision.mode,
    licenseReason: decision.reason,
    importLogId: null,
    sourceVersionId: null,
  };
}

/**
 * Acquisition → preservation → parse → validate → stage → controlled import.
 *
 * The original file is never modified. Its checksum is the version identity,
 * so the same release cannot be imported twice unless `force` is set.
 */
export async function runImport(options: RunImportOptions): Promise<ImportSummary> {
  const source = await findSource(options.sourceKey);
  const decision = decideImport(source);
  if (!decision.allowed) {
    throw new ImportRefusedError(`${source.name}: ${decision.reason}`);
  }

  const adapter = getAdapter(source.adapter);
  if (!adapter) {
    throw new ImportRefusedError(
      `${source.name}: لا يوجد مستورد منفّذ للمفتاح «${source.adapter}». المصدر مسجّل لكنه غير قابل للاستيراد بعد.`,
    );
  }

  const fileStat = await stat(options.filePath);
  if (!fileStat.isFile()) {
    throw new ImportRefusedError(`المسار ليس ملفًا: ${options.filePath}`);
  }
  const checksum = await hashFile(options.filePath);
  const summary = emptySummary(source, options.versionLabel, decision);
  summary.dryRun = options.dryRun === true;

  const production = decision.mode === 'production' && !options.stagingOnly;
  summary.stagingOnly = !production;

  if (options.dryRun) {
    await parseAndValidate(adapter, options, summary, null);
    return summary;
  }

  const pool = options.pool ?? createPool();
  let session: Awaited<ReturnType<typeof startImport>> | null = null;

  try {
    const sourceIds = await syncSourceRegistry(pool, await loadRegistry());
    const sourceId = sourceIds.get(source.key);
    if (!sourceId) throw new Error(`تعذّر تسجيل المصدر ${source.key}.`);

    session = await startImport(pool, {
      sourceId,
      versionLabel: options.versionLabel,
      checksum,
      filePath: options.filePath,
      fileBytes: fileStat.size,
      recordCount: null,
    });
    summary.importLogId = session.importLogId;
    summary.sourceVersionId = session.sourceVersionId;

    if (session.alreadyCompleted && !options.force) {
      summary.skipped = true;
      await finishImport(pool, {
        importLogId: session.importLogId,
        sourceVersionId: session.sourceVersionId,
        status: 'completed',
        recordsRead: 0,
        recordsStaged: 0,
        recordsImported: 0,
        recordsRejected: 0,
        details: { skipped: true, reason: 'نفس النسخة والبصمة سبق استيرادها.', checksum },
      });
      return summary;
    }

    const staged = await parseAndValidate(adapter, options, summary, async (rows) => {
      const result = await stageRows(pool, session!.importLogId, sourceId, rows);
      summary.recordsStaged += result.staged;
      summary.duplicates += result.duplicates;
      summary.recordsRejected += result.invalid;
    });

    if (production) {
      const promoted = await promoteStaging(pool, session.importLogId, {
        sourceId,
        sourceVersionId: session.sourceVersionId,
        sourceKey: source.key,
        retrievedAt: new Date(),
      });
      summary.recordsImported = promoted.imported;
      summary.unchanged = promoted.unchanged;
      summary.preserved = promoted.preserved;
      summary.recordsRejected += promoted.failed;
    }

    await finishImport(pool, {
      importLogId: session.importLogId,
      sourceVersionId: session.sourceVersionId,
      status: 'completed',
      recordsRead: summary.recordsRead,
      recordsStaged: summary.recordsStaged,
      recordsImported: summary.recordsImported,
      recordsRejected: summary.recordsRejected,
      details: {
        checksum,
        stagingOnly: summary.stagingOnly,
        duplicates: summary.duplicates,
        unchanged: summary.unchanged,
        preserved: summary.preserved,
        invalidRows: staged.invalid,
        adapterLimitations: adapter.limitations,
        license: source.license,
        attribution: `${source.name} — ${source.organization} — ${source.homepage}`,
      },
    });

    return summary;
  } catch (error) {
    if (session) {
      await finishImport(pool, {
        importLogId: session.importLogId,
        sourceVersionId: session.sourceVersionId,
        status: 'failed',
        recordsRead: summary.recordsRead,
        recordsStaged: summary.recordsStaged,
        recordsImported: summary.recordsImported,
        recordsRejected: summary.recordsRejected,
        errorSummary: describeError(error),
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (!options.pool) await pool.end();
  }
}

interface ParseResult {
  invalid: number;
}

async function parseAndValidate(
  adapter: SourceAdapter,
  options: RunImportOptions,
  summary: ImportSummary,
  onBatch: ((rows: StagedRow[]) => Promise<void>) | null,
): Promise<ParseResult> {
  let batch: StagedRow[] = [];
  let invalid = 0;
  let count = 0;

  for await (const row of adapter.parseFile(options.filePath, { maxRows: options.maxRows })) {
    count += 1;
    summary.recordsRead = count;
    const validation = validateRow(row as ImportRow);
    if (!validation.valid) invalid += 1;

    const stagedRow: StagedRow = {
      entityType: row.entityType,
      sourceRecordId: row.sourceRecordId,
      payload: validation.payload,
      recordHash: hashRecord({
        entityType: row.entityType,
        sourceRecordId: row.sourceRecordId,
        payload: validation.payload,
      }),
      valid: validation.valid,
      errors: [...validation.issues, ...validation.warnings],
    };

    if (onBatch) {
      batch.push(stagedRow);
      if (batch.length >= STAGE_BATCH) {
        await onBatch(batch);
        batch = [];
      }
    } else if (!validation.valid) {
      summary.recordsRejected += 1;
    }
  }

  if (onBatch && batch.length > 0) await onBatch(batch);
  if (!onBatch) summary.recordsRejected = invalid;

  return { invalid };
}

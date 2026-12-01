import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPool, describeError } from '../ingestion/db';

/**
 * PostgreSQL → signed, versioned evaluation-rules artifact.
 *
 * Only rows a human has verified are exported. The full curated record is read
 * from `metadata`, so the engines receive exactly the shape they already use,
 * while every record carries its provenance. The static site imports the
 * generated JSON; it never talks to PostgreSQL at runtime.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const GENERATED_DIR = resolve(root, 'src/database/generated');
const RULES_PATH = resolve(GENERATED_DIR, 'rules.json');
const EVIDENCE_PATH = resolve(GENERATED_DIR, 'evidence.json');
const MANIFEST_PATH = resolve(GENERATED_DIR, 'manifest.json');
const VERIFICATION_FILTER = 'manually_verified';

interface Provenance {
  sourceRecordId: string | null;
  sourceVersionId: string | null;
  retrievedAt: string | null;
  verificationState: string;
}

interface RecordRow {
  source_record_id: string | null;
  metadata: Record<string, unknown>;
  source_version_id: string | null;
  retrieved_at: Date | null;
}

function provenance(row: RecordRow): Provenance {
  return {
    sourceRecordId: row.source_record_id,
    sourceVersionId: row.source_version_id,
    retrievedAt: row.retrieved_at ? row.retrieved_at.toISOString() : null,
    verificationState: VERIFICATION_FILTER,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface RulesArtifact {
  schema_version: number;
  dataset_version: string;
  generated_at: string;
  checksum: string;
  provenance: Record<string, unknown>;
  meta: Record<string, unknown>;
  references: unknown[];
  foodAdditives: unknown[];
  cosmeticIngredients: unknown[];
}

export async function exportRules(now = new Date()): Promise<RulesArtifact> {
  const meta = JSON.parse(
    await readFile(resolve(root, 'src/database/meta.json'), 'utf8'),
  ) as Record<string, unknown>;

  const pool = createPool();
  try {
    const [references, food, cosmetics, limits, assessments, endpoints] = await Promise.all([
      pool.query<RecordRow>(
        `SELECT source_record_id, metadata, source_version_id, retrieved_at
         FROM knowledge_references
         WHERE verification_state = $1::verification_state
           AND metadata <> '{}'::jsonb
         ORDER BY reference_id`,
        [VERIFICATION_FILTER],
      ),
      pool.query<RecordRow>(
        `SELECT source_record_id, metadata, source_version_id, retrieved_at
         FROM food_additives
         WHERE verification_state = $1::verification_state
           AND metadata <> '{}'::jsonb
         ORDER BY source_record_id`,
        [VERIFICATION_FILTER],
      ),
      pool.query<RecordRow>(
        `SELECT source_record_id, metadata, source_version_id, retrieved_at
         FROM cosmetic_ingredients
         WHERE verification_state = $1::verification_state
           AND metadata <> '{}'::jsonb
         ORDER BY source_record_id`,
        [VERIFICATION_FILTER],
      ),
      pool.query(
        `SELECT rl.id, cs.canonical_name AS substance_name, rl.jurisdiction_code,
                rl.context, rl.food_category, rl.product_type, rl.exposure_route,
                rl.limit_kind, rl.legal_status, rl.max_value, rl.unit,
                rl.conditions_ar, rl.conditions_en, rl.effective_from, rl.effective_to,
                sd.external_id AS source_document_external_id,
                rl.verification_state, rl.retrieved_at
         FROM regulatory_limits rl
         JOIN chemical_substances cs ON cs.id = rl.substance_id
         JOIN source_documents sd ON sd.id = rl.source_document_id
         ORDER BY cs.canonical_name, rl.jurisdiction_code, rl.limit_kind`,
      ),
      pool.query(
        `SELECT sa.id, cs.canonical_name AS substance_name, sa.body, sa.assessment_id,
                sa.title, sa.conclusion, sa.conclusion_ar, sa.population,
                sa.exposure_route, sa.opinion_date, sa.published_at, sa.url,
                sa.jurisdiction_code, sd.external_id AS source_document_external_id,
                sa.verification_state, sa.retrieved_at
         FROM scientific_assessments sa
         JOIN chemical_substances cs ON cs.id = sa.substance_id
         JOIN source_documents sd ON sd.id = sa.source_document_id
         ORDER BY cs.canonical_name, sa.body, sa.assessment_id`,
      ),
      pool.query(
        `SELECT te.id, cs.canonical_name AS substance_name, te.endpoint_type,
                te.value, te.unit, te.species, te.study_type, te.reference_point,
                te.adi, te.tolerable_intake, te.genotoxicity,
                sd.external_id AS source_document_external_id,
                te.verification_state, te.retrieved_at
         FROM toxicological_endpoints te
         JOIN chemical_substances cs ON cs.id = te.substance_id
         JOIN source_documents sd ON sd.id = te.source_document_id
         ORDER BY cs.canonical_name, te.endpoint_type`,
      ),
    ]);

    // Counts describe the browser bundle only. Evidence tables have their own
    // counts because they now include machine-checked rows for audit.
    const counts = {
      references: references.rows.length,
      food_additives: food.rows.length,
      cosmetic_ingredients: cosmetics.rows.length,
    };

    const expected = {
      references: Number(meta.references_count ?? 0),
      food_additives: Number(meta.food_additives_count ?? 0),
      cosmetic_ingredients: Number(meta.cosmetic_ingredients_count ?? 0),
    };
    for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
      if (counts[key] !== expected[key]) {
        throw new Error(
          `عدد ${key} في قاعدة البيانات (${counts[key]}) لا يطابق meta.json (${expected[key]}). أعد بذر قاعدة المعرفة قبل التصدير.`,
        );
      }
    }

    const common = {
      schema_version: 1,
      dataset_version: String(meta.version),
      generated_at: now.toISOString(),
      provenance: {
        generator: 'scripts/export-rules.ts',
        database: 'postgresql',
        verification_filter: `verification_state = '${VERIFICATION_FILTER}'`,
        source: 'curated-kb',
        counts,
      },
    };

    // Only the rules the browser evaluates are bundled. The evidence tables are
    // exported next to them for audit and server-side use, not shipped to the
    // client.
    const rulesPayload = {
      ...common,
      meta,
      references: references.rows.map((row) => ({ ...row.metadata, provenance: provenance(row) })),
      foodAdditives: food.rows.map((row) => ({ ...row.metadata, provenance: provenance(row) })),
      cosmeticIngredients: cosmetics.rows.map((row) => ({
        ...row.metadata,
        provenance: provenance(row),
      })),
    };

    const evidenceCounts = {
      regulatory_limits: limits.rows.length,
      scientific_assessments: assessments.rows.length,
      toxicological_endpoints: endpoints.rows.length,
    };

    const evidencePayload = {
      ...common,
      evidence_counts: evidenceCounts,
      regulatoryLimits: limits.rows,
      scientificAssessments: assessments.rows,
      toxicologicalEndpoints: endpoints.rows,
    };

    const rulesChecksum = `sha256:${sha256(JSON.stringify(rulesPayload))}`;
    const evidenceChecksum = `sha256:${sha256(JSON.stringify(evidencePayload))}`;

    const artifact: RulesArtifact = {
      ...rulesPayload,
      checksum: rulesChecksum,
    };
    const evidence = { ...evidencePayload, checksum: evidenceChecksum };

    await mkdir(GENERATED_DIR, { recursive: true });
    await writeFile(RULES_PATH, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
    await writeFile(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    await writeFile(
      MANIFEST_PATH,
      `${JSON.stringify(
        {
          dataset_version: artifact.dataset_version,
          schema_version: artifact.schema_version,
          generated_at: artifact.generated_at,
          checksum: artifact.checksum,
          evidence_checksum: evidenceChecksum,
          counts,
          evidence_counts: evidenceCounts,
          evidence_filter: 'كل حالات التحقق، مع حالة كل سجل',
          verification_filter: common.provenance.verification_filter,
          source: common.provenance.source,
          files: ['rules.json', 'evidence.json'],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    return artifact;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  try {
    const artifact = await exportRules();
    process.stdout.write(`كُتبت قواعد التقييم: ${RULES_PATH}\n`);
    process.stdout.write(`الإصدار: ${artifact.dataset_version} | البصمة: ${artifact.checksum}\n`);
    const counts = artifact.provenance.counts as Record<string, number>;
    process.stdout.write(
      `المراجع: ${counts.references} | الإضافات: ${counts.food_additives} | المكونات: ${counts.cosmetic_ingredients}\n`,
    );
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as {
      evidence_counts?: Record<string, number>;
    };
    const evidence = manifest.evidence_counts ?? {};
    process.stdout.write(
      `الأدلة: ${evidence.regulatory_limits ?? 0} حدًا | ${evidence.scientific_assessments ?? 0} تقييمًا | ${evidence.toxicological_endpoints ?? 0} نقطة سمية\n`,
    );
  } catch (error) {
    process.stderr.write(`فشل تصدير القواعد: ${describeError(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

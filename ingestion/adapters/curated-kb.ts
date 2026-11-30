import { readFile } from 'node:fs/promises';
import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';

/**
 * Curated knowledge base bundle → staged rows.
 *
 * The bundle is produced by `npm run kb:bundle` from the hand-reviewed JSON in
 * `src/database/`. Each record keeps its full original shape in `metadata`, so
 * the rules export can reconstruct exactly what the engines already consume,
 * while the relational columns stay queryable.
 */

interface CuratedReference {
  id: string;
  authority: string;
  title_ar?: string;
  title_en?: string;
  document_number?: string;
  published?: string | null;
  updated?: string | null;
  url?: string;
  type?: string;
  accessed?: string;
  note_ar?: string;
}

interface RegulatoryStatus {
  framework: string;
  instrument: string;
  annex?: string;
  entry?: string;
  status: string;
  conditions_ar?: string;
  reference_ids?: string[];
}

interface CuratedLimit {
  kind: string;
  value?: number | null;
  unit?: string;
  basis_ar?: string;
  reference_ids?: string[];
}

interface CuratedAssessment {
  opinion_number?: string;
  title_ar?: string;
  adopted?: string;
  summary_ar?: string;
  reference_ids?: string[];
}

interface CuratedFoodAdditive {
  id: string;
  name_en: string;
  name_ar?: string;
  e_number?: string;
  cas_number?: string;
  ec_number?: string;
  functions_ar?: string[];
  synonyms_en?: string[];
  synonyms_ar?: string[];
  regulatory_status?: RegulatoryStatus[];
  limits?: CuratedLimit[];
  scientific_assessment?: CuratedAssessment[];
  last_reviewed?: string;
  verification_status?: string;
}

interface CuratedCosmeticIngredient {
  id: string;
  name_en: string;
  name_ar?: string;
  inci_name: string;
  cas_number?: string;
  ec_number?: string;
  functions_ar?: string[];
  synonyms_en?: string[];
  synonyms_ar?: string[];
  regulatory_status?: RegulatoryStatus[];
  limits?: CuratedLimit[];
  scientific_assessment?: CuratedAssessment[];
  notes_ar?: string;
  last_reviewed?: string;
  verification_status?: string;
}

export interface CuratedBundle {
  schema_version: number;
  kb_version: string;
  generated_at: string;
  references: CuratedReference[];
  foodAdditives: CuratedFoodAdditive[];
  cosmeticIngredients: CuratedCosmeticIngredient[];
}

function verificationState(record: { verification_status?: string }): string {
  return record.verification_status === 'verified' ? 'manually_verified' : 'unverified';
}

function unique(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value && value.trim())))];
}

function legalStatus(status: string): string {
  switch (status) {
    case 'prohibited':
      return 'prohibited';
    case 'restricted':
      return 'restricted';
    case 'conditional':
    case 'labelling_required':
      return 'conditional';
    case 'authorised':
    case 'permitted_preservative':
    case 'permitted_uv_filter':
      return 'permitted';
    default:
      return 'not_listed';
  }
}

function limitKindForStatus(status: string): string {
  return status === 'prohibited' ? 'prohibition' : 'condition';
}

function limitKindForLimit(kind: string): string {
  switch (kind) {
    case 'max_concentration':
      return 'max_concentration';
    case 'labelling_threshold':
      return 'labelling';
    case 'max_level':
      return 'max_level';
    default:
      return 'other';
  }
}

function assessmentBody(opinionNumber: string | undefined, referenceIds: string[]): string {
  const opinion = (opinionNumber ?? '').toUpperCase();
  for (const body of ['EFSA', 'JECFA', 'SCCS', 'SCF', 'CIR', 'FDA', 'ECHA']) {
    if (opinion.startsWith(body)) return body;
  }
  for (const id of referenceIds) {
    const parts = id.split('-');
    if (parts.length > 1 && parts[1]) return parts[1];
  }
  return 'OTHER';
}

function statusRows(
  record: { id: string; name_en: string; regulatory_status?: RegulatoryStatus[] },
  context: 'food_additive' | 'cosmetic',
  state: string,
): ImportRow[] {
  return (record.regulatory_status ?? []).map((status, index) => ({
    entityType: 'regulatory_limit',
    sourceRecordId: `${record.id}:status:${index + 1}`,
    payload: {
      substanceName: record.name_en,
      jurisdiction: status.framework,
      context,
      limitKind: limitKindForStatus(status.status),
      legalStatus: legalStatus(status.status),
      conditionsAr: status.conditions_ar ?? null,
      sourceDocumentExternalId: status.instrument,
      sourceDocumentTitle: status.instrument,
      jurisdictionCode: status.framework,
      verificationState: state,
      metadata: status,
    },
  }));
}

function limitRows(
  record: { id: string; name_en: string; limits?: CuratedLimit[] },
  context: 'food_additive' | 'cosmetic',
  state: string,
): ImportRow[] {
  const rows: ImportRow[] = [];
  (record.limits ?? []).forEach((limit, index) => {
    const sourceDocumentExternalId =
      limit.reference_ids?.[0] ?? `${record.id}:limit:${index + 1}`;
    if (limit.kind === 'adi' || limit.kind === 'tdi') {
      rows.push({
        entityType: 'toxicological_endpoint',
        sourceRecordId: `${record.id}:endpoint:${index + 1}`,
        payload: {
          substanceName: record.name_en,
          endpointType: limit.kind,
          value: limit.value ?? null,
          unit: limit.unit ?? null,
          adi: limit.kind === 'adi' ? (limit.value ?? null) : null,
          sourceDocumentExternalId,
          sourceDocumentTitle: limit.basis_ar ?? sourceDocumentExternalId,
          verificationState: state,
          metadata: limit,
        },
      });
      return;
    }
    rows.push({
      entityType: 'regulatory_limit',
      sourceRecordId: `${record.id}:limit:${index + 1}`,
      payload: {
        substanceName: record.name_en,
        jurisdiction: 'EU',
        context,
        limitKind: limitKindForLimit(limit.kind),
        legalStatus: 'restricted',
        maxValue: limit.value ?? null,
        unit: limit.unit ?? null,
        conditionsAr: limit.basis_ar ?? null,
        sourceDocumentExternalId,
        sourceDocumentTitle: limit.basis_ar ?? sourceDocumentExternalId,
        verificationState: state,
        metadata: limit,
      },
    });
  });
  return rows;
}

function assessmentRows(
  record: {
    id: string;
    name_en: string;
    scientific_assessment?: CuratedAssessment[];
  },
  state: string,
  referenceUrls: Map<string, string | undefined>,
): ImportRow[] {
  return (record.scientific_assessment ?? []).map((assessment, index) => {
    const referenceIds = assessment.reference_ids ?? [];
    const externalId = assessment.opinion_number ?? `${record.id}:assessment:${index + 1}`;
    return {
      entityType: 'scientific_assessment',
      sourceRecordId: `${record.id}:assessment:${index + 1}`,
      payload: {
        substanceName: record.name_en,
        body: assessmentBody(assessment.opinion_number, referenceIds),
        assessmentId: assessment.opinion_number ?? null,
        title: assessment.title_ar ?? externalId,
        conclusion: assessment.summary_ar ?? null,
        opinionDate: assessment.adopted ?? null,
        url: referenceUrls.get(referenceIds[0] ?? '') ?? null,
        sourceDocumentExternalId: externalId,
        sourceDocumentTitle: assessment.title_ar ?? externalId,
        verificationState: state,
        metadata: assessment,
      },
    };
  });
}

/** Pure mapping, exported for tests and for the bundle preview. */
export function rowsFromCuratedBundle(bundle: CuratedBundle): ImportRow[] {
  const referenceUrls = new Map(
    bundle.references.map((reference) => [reference.id, reference.url]),
  );

  const rows: ImportRow[] = bundle.references.map((reference) => ({
    entityType: 'reference',
    sourceRecordId: reference.id,
    payload: {
      referenceId: reference.id,
      authority: reference.authority,
      titleAr: reference.title_ar ?? null,
      titleEn: reference.title_en ?? null,
      documentNumber: reference.document_number ?? null,
      referenceType: reference.type ?? null,
      url: reference.url ?? null,
      publishedLabel: reference.published ?? null,
      publishedAt: reference.published ?? null,
      sourceUpdatedAt: reference.updated ?? null,
      accessedAt: reference.accessed ?? null,
      noteAr: reference.note_ar ?? null,
      verificationState: 'manually_verified',
      metadata: reference,
    },
  }));

  for (const additive of bundle.foodAdditives) {
    const state = verificationState(additive);
    rows.push({
      entityType: 'food_additive',
      sourceRecordId: additive.id,
      payload: {
        canonicalName: additive.name_en,
        nameAr: additive.name_ar ?? null,
        eNumber: additive.e_number ?? null,
        cas: additive.cas_number ?? null,
        ec: additive.ec_number ?? null,
        functionalClasses: [],
        synonyms: unique([
          additive.name_en,
          additive.name_ar,
          ...(additive.synonyms_en ?? []),
          ...(additive.synonyms_ar ?? []),
        ]),
        verificationState: state,
        lastReviewedAt: additive.last_reviewed ?? null,
        metadata: additive,
      },
    });
    rows.push(...statusRows(additive, 'food_additive', state));
    rows.push(...limitRows(additive, 'food_additive', state));
    rows.push(...assessmentRows(additive, state, referenceUrls));
  }

  for (const cosmetic of bundle.cosmeticIngredients) {
    const state = verificationState(cosmetic);
    rows.push({
      entityType: 'cosmetic_ingredient',
      sourceRecordId: cosmetic.id,
      payload: {
        inciName: cosmetic.inci_name,
        nameAr: cosmetic.name_ar ?? null,
        cas: cosmetic.cas_number ?? null,
        ec: cosmetic.ec_number ?? null,
        functions: cosmetic.functions_ar ?? [],
        description: cosmetic.notes_ar ?? null,
        synonyms: unique([
          cosmetic.inci_name,
          cosmetic.name_en,
          cosmetic.name_ar,
          ...(cosmetic.synonyms_en ?? []),
          ...(cosmetic.synonyms_ar ?? []),
        ]),
        verificationState: state,
        lastReviewedAt: cosmetic.last_reviewed ?? null,
        metadata: cosmetic,
      },
    });
    rows.push(...statusRows(cosmetic, 'cosmetic', state));
    rows.push(...limitRows(cosmetic, 'cosmetic', state));
    rows.push(...assessmentRows(cosmetic, state, referenceUrls));
  }

  return rows;
}

export const curatedKb: SourceAdapter = {
  key: 'curated-kb',
  entityType: 'reference',
  extensions: ['.json'],
  limitations: [
    'يستورد بيانات قاعدة المعرفة المنسّقة فقط؛ ليس مصدرًا خارجيًا مستقلًا.',
    'الحقول غير الموجودة في السجل الأصلي تبقى فارغة ولا تُستنتج.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const bundle = JSON.parse(await readFile(path, 'utf8')) as CuratedBundle;
    let count = 0;
    for (const row of rowsFromCuratedBundle(bundle)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

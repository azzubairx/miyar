import type { ImportRow } from '../types';
import { createCsvAdapter, num, str } from './lib/csv-adapter';

/**
 * FDA prohibited and restricted cosmetic ingredients (21 CFR 700 and related).
 * The CSV is a curated index of the official FDA page; it is not a copy of
 * third-party tables or images.
 */

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function mapFdaRow(row: Record<string, string>): ImportRow | ImportRow[] | null {
  const name = str(row.name);
  if (!name) return null;
  const kind = str(row.kind) ?? 'substance';
  const cfr = str(row.cfr) ?? '21 CFR 700';
  const sourceUrl =
    str(row.source_url) ??
    'https://www.fda.gov/cosmetics/cosmetics-laws-regulations/prohibited-restricted-ingredients-cosmetics';
  const conditions = str(row.conditions);
  const status = (str(row.status) ?? 'prohibited').toLowerCase();
  // Transcribed from the official FDA page; each row still awaits a
  // record-level human review, so it must not masquerade as reviewed evidence.
  const state = 'machine_checked';
  const limitKind =
    status === 'prohibited'
      ? 'prohibition'
      : num(row.max_value) !== null
        ? 'max_concentration'
        : 'condition';

  const limit: ImportRow = {
    entityType: 'regulatory_limit',
    sourceRecordId: `fda:${slug(name)}:limit`,
    payload: {
      substanceName: name,
      cas: str(row.cas),
      jurisdiction: 'US',
      context: 'cosmetic',
      limitKind,
      legalStatus: status === 'prohibited' ? 'prohibited' : 'restricted',
      maxValue: num(row.max_value),
      unit: str(row.unit),
      conditionsAr: conditions,
      sourceDocumentExternalId: cfr,
      sourceDocumentTitle: `FDA — ${name} (${cfr})`,
      sourceDocumentUrl: sourceUrl,
      verificationState: state,
      metadata: {
        source: 'fda-cosmetics',
        status,
        cfr,
        conditions,
      },
    },
  };

  if (kind === 'group') {
    return [
      {
        entityType: 'reference',
        sourceRecordId: `fda-group:${slug(name)}`,
        payload: {
          referenceId: `FDA-GROUP-${slug(name).toUpperCase()}`,
          authority: 'FDA',
          titleEn: name,
          documentNumber: cfr,
          referenceType: 'regulation',
          url: sourceUrl,
          noteAr: conditions,
          verificationState: state,
          metadata: {
            source: 'fda-cosmetics',
            kind: 'group',
            status,
            conditions,
          },
        },
      },
      limit,
    ];
  }

  const cas = str(row.cas);
  const ingredient: ImportRow = {
    entityType: 'cosmetic_ingredient',
    sourceRecordId: `fda:${slug(name)}`,
    payload: {
      inciName: str(row.inci_name) ?? name,
      cas,
      functions: [],
      synonyms: [name],
      verificationState: state,
      metadata: {
        source: 'fda-cosmetics',
        cfr,
        status,
        conditions,
        source_url: sourceUrl,
      },
    },
  };

  return [ingredient, limit];
}

export const fdaCosmeticsCsv = createCsvAdapter({
  key: 'fda-cosmetics-csv',
  entityType: 'cosmetic_ingredient',
  limitations: [
    'قائمة مركّبة من صفحة FDA الرسمية؛ لا تنسخ جداول أو صورًا من جهات ثالثة.',
    'المجموعات (مثل مركبات الزئبق) تُحفظ كمراجع تنظيمية، لا كمواد كيميائية منفردة.',
    'لا يُستنتج أن منتجًا مخالف لمجرد احتوائه مادة مقيدة؛ السياق والاستثناءات مطلوبة.',
  ],
  map: mapFdaRow,
});

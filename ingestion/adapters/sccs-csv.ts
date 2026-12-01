import type { ImportRow } from '../types';
import { createCsvAdapter, str } from './lib/csv-adapter';

/**
 * SCCS opinions index. The CSV is extracted from the official SCCS opinions
 * page; it stores the opinion identifier, title, substance, dates and URL.
 * It does not copy the opinion text or its conclusions.
 */

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

function isoDate(value: string | null): string | null {
  if (!value) return null;
  const named = value.match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (named) {
    const month = MONTHS.indexOf(named[2].toLowerCase());
    if (month >= 0) {
      const day = Number(named[1]);
      const year = Number(named[3]);
      const utc = new Date(Date.UTC(year, month, day));
      return utc.toISOString().slice(0, 10);
    }
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  // Date-only official labels must not shift by the server timezone.
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(
    parsed.getDate(),
  ).padStart(2, '0')}`;
}

export function mapSccsRow(row: Record<string, string>): ImportRow | null {
  const opinionId = str(row.opinion_id);
  const title = str(row.title);
  if (!opinionId || !title) return null;
  const substance = str(row.substance) ?? title;
  const adopted = str(row.adopted);
  const url = str(row.url);

  return {
    entityType: 'scientific_assessment',
    sourceRecordId: opinionId,
    payload: {
      substanceName: substance,
      cas: str(row.cas),
      ec: str(row.ec),
      body: 'SCCS',
      assessmentId: opinionId,
      title,
      opinionDate: isoDate(adopted),
      url,
      jurisdiction: 'EU',
      sourceDocumentExternalId: opinionId,
      sourceDocumentTitle: title,
      sourceDocumentUrl: url,
      sourceDocumentDate: isoDate(adopted),
      verificationState: 'machine_checked',
      metadata: {
        source: 'sccs',
        category: str(row.category),
        adopted_label: adopted,
        note: 'فهرس آراء SCCS الرسمي؛ لا يُنسخ نص الرأي أو استنتاجه.',
      },
    },
  };
}

export const sccsCsv = createCsvAdapter({
  key: 'sccs-csv',
  entityType: 'scientific_assessment',
  limitations: [
    'يسجّل فهرس الآراء (المعرّف والعنوان والتاريخ والرابط) فقط.',
    'لا يستخرج الاستنتاج أو حدود التعرض من نص الرأي؛ تبقى في الوثيقة الأصلية.',
    'حالة التحقق machine_checked لأن الفهرس مستخرج آليًا من صفحة رسمية.',
  ],
  map: mapSccsRow,
});

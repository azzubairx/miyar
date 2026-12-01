import { readFile } from 'node:fs/promises';
import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';

/**
 * CIR reports are copyrighted. This adapter stores only a bibliographic link
 * (report id, title, ingredient, year, URL) and never copies report text or
 * conclusions. The source is `restricted`, so the licence gate refuses the
 * import; the adapter exists for controlled, permissioned use only.
 */

export interface CirRecord {
  report_id: string;
  title: string;
  ingredient?: string | null;
  cas?: string | null;
  year?: string | number | null;
  url?: string | null;
}

export function rowsFromCir(records: CirRecord[]): ImportRow[] {
  return records
    .filter((record) => record.report_id && record.title)
    .map((record) => ({
      entityType: 'reference',
      sourceRecordId: record.report_id,
      payload: {
        referenceId: `CIR-${record.report_id}`,
        authority: 'CIR',
        titleEn: record.title,
        documentNumber: record.report_id,
        referenceType: 'scientific_report',
        url: record.url ?? null,
        publishedLabel: record.year ? String(record.year) : null,
        noteAr: 'رابط ببليوغرافي فقط؛ نص التقرير محمي بحقوق نشر ولا يُنسخ.',
        verificationState: 'unverified',
        metadata: {
          source: 'cir',
          ingredient: record.ingredient ?? null,
          cas: record.cas ?? null,
          link_only: true,
        },
      },
    }));
}

export const cirLinkedJson: SourceAdapter = {
  key: 'cir-linked-json',
  entityType: 'reference',
  extensions: ['.json'],
  limitations: [
    'لا ينسخ نص تقارير CIR أو استنتاجاتها؛ يسجّل رابطًا ببليوغرافيًا فقط.',
    'المصدر restricted؛ لا يُستورد إلى الإنتاج دون إذن صريح.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const records = JSON.parse(await readFile(path, 'utf8')) as CirRecord[];
    let count = 0;
    for (const row of rowsFromCir(records)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

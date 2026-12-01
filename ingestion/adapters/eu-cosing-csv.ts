import type { CosmeticIngredientPayload, ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readCsv, splitList } from './lib/read';

function str(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function firstIdentifier(value: string | undefined): string | null {
  return splitList(value?.replace(/\//g, ';'))[0] ?? null;
}

/**
 * Maps one row of the European Commission CosIng export.
 *
 * The raw restriction text is preserved in metadata for review; this adapter
 * never turns it into a regulatory limit on its own.
 */
export function mapCosingRow(row: Record<string, string>): ImportRow {
  const inciName = str(row.inci_name) ?? '';
  const synonyms = [
    ...splitList(row.inn_name),
    ...splitList(row.chemical_name),
    ...splitList(row.identifier),
  ].filter((name) => name.toLowerCase() !== inciName.toLowerCase());

  const payload: CosmeticIngredientPayload = {
    inciName,
    cas: firstIdentifier(row.cas_no),
    ec: firstIdentifier(row.ec_no),
    functions: splitList(row.function),
    description: str(row.description),
    synonyms: [...new Set(synonyms)],
  };

  return {
    entityType: 'cosmetic_ingredient',
    sourceRecordId: str(row.cosing_ref_no) ?? inciName,
    payload: {
      ...payload,
      verificationState: 'machine_checked',
      metadata: {
        source: 'eu-cosing',
        restriction_raw: str(row.restriction),
        update_date: str(row.update_date),
        note: 'تصدير رسمي من CosIng؛ النص التنظيمي محفوظ للمراجعة ولا يُفسَّر آليًا.',
      },
    },
  };
}

export const euCosingCsv: SourceAdapter = {
  key: 'eu-cosing-csv',
  entityType: 'cosmetic_ingredient',
  extensions: ['.csv', '.csv.gz'],
  limitations: [
    'النص التنظيمي الخام يُحفظ للمراجعة ولا يتحول تلقائيًا إلى حد تنظيمي.',
    'الوظائف والمكونات كما وردت في التصدير دون تفسير.',
    'لا تُنشأ أحكام سلامة من هذا الملف.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    let count = 0;
    for await (const row of readCsv(path)) {
      yield mapCosingRow(row);
      count += 1;
      if (options.maxRows && count >= options.maxRows) return;
    }
  },
};

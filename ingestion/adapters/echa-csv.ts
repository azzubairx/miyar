import type { ImportRow } from '../types';
import { createCsvAdapter, str } from './lib/csv-adapter';

/**
 * ECHA substance identity and hazard classification index. The CSV is built
 * from an official ECHA export; classification text is preserved verbatim and
 * is not converted into a product-level risk judgment.
 */

export function mapEchaRow(row: Record<string, string>): ImportRow | null {
  const name = str(row.name) ?? str(row.substance_name);
  if (!name) return null;
  const cas = str(row.cas);
  const ec = str(row.ec);
  const url = str(row.url) ?? str(row.source_url);

  return {
    entityType: 'cosmetic_ingredient',
    sourceRecordId: `echa:${cas ?? ec ?? name}`,
    payload: {
      inciName: str(row.inci_name) ?? name,
      cas,
      ec,
      functions: [],
      synonyms: [name],
      verificationState: 'unverified',
      metadata: {
        source: 'echa',
        hazard_class: str(row.hazard_class),
        regulatory_status: str(row.status),
        notes: str(row.notes),
        source_url: url,
        note: 'تصنيف خطر للمادة، وليس حكمًا على منتج كامل.',
      },
    },
  };
}

export const echaCsv = createCsvAdapter({
  key: 'echa-csv',
  entityType: 'cosmetic_ingredient',
  limitations: [
    'يستورد الهوية وتصنيف الخطر فقط.',
    'لا يحوّل تصنيف الخطر إلى حكم على منتج أو على استخدام تجميلي بعينه.',
    'الترخيص قيد المراجعة؛ الاستيراد للإنتاج محجوب.',
  ],
  map: mapEchaRow,
});

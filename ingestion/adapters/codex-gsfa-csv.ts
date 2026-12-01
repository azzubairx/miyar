import type { ImportRow } from '../types';
import { createCsvAdapter, num, str } from './lib/csv-adapter';

/**
 * Codex GSFA provisions. The official database exposes a per-additive
 * "Download CSV (Tables)" export; this adapter reads that export, not a
 * hand-copied table.
 */

function level(value: string | null, explicitUnit: string | null): { amount: number | null; unit: string | null } {
  if (!value) return { amount: null, unit: explicitUnit };
  if (/^gmp$/i.test(value.trim())) return { amount: null, unit: explicitUnit };
  const match = value.match(/([\d.,]+)\s*([a-zA-Z/%µμ]+(?:\s*\/\s*[a-zA-Z]+)?)/);
  if (!match) return { amount: num(value), unit: explicitUnit };
  return {
    amount: num(match[1]),
    unit: explicitUnit ?? match[2].replace(/\s+/g, ''),
  };
}

export function mapCodexRow(row: Record<string, string>): ImportRow | null {
  const additive = str(row.additive) ?? str(row.name);
  if (!additive) return null;
  const ins = str(row.ins);
  const foodCategory = str(row.food_category) ?? str(row.category);
  const rawLevel = str(row.max_level) ?? str(row.level);
  const { amount, unit } = level(rawLevel, str(row.unit));
  const notes = str(row.notes) ?? str(row.conditions);
  const sourceUrl =
    str(row.source_url) ??
    'https://codex.fao.org/codex-texts/codex-online-databases/gsfa';

  return {
    entityType: 'regulatory_limit',
    sourceRecordId: `codex:${ins ?? additive}:${foodCategory ?? 'all'}:${rawLevel ?? 'condition'}`,
    payload: {
      substanceName: additive,
      jurisdiction: 'CODEX',
      context: 'food_additive',
      foodCategory,
      limitKind: amount !== null ? 'max_level' : 'condition',
      legalStatus: 'permitted',
      maxValue: amount,
      unit,
      conditionsEn: notes,
      sourceDocumentExternalId: 'CXS 192-1995',
      sourceDocumentTitle: 'Codex General Standard for Food Additives (CXS 192-1995)',
      sourceDocumentUrl: sourceUrl,
      verificationState: 'unverified',
      metadata: {
        source: 'codex-gsfa',
        ins,
        functional_class: str(row.functional_class),
        raw_max_level: rawLevel,
        note: 'من تصدير قاعدة GSFA الرسمية؛ شرط Codex لا يعني تلقائيًا قانونية المنتج في كل ولاية.',
      },
    },
  };
}

export const codexGsfaCsv = createCsvAdapter({
  key: 'codex-gsfa-csv',
  entityType: 'regulatory_limit',
  limitations: [
    'يقرأ تصدير CSV الرسمي لكل إضافة؛ لا يزحف إلى قاعدة الويب.',
    'شرط Codex دولي ولا يُسقط على ولاية أخرى دون تحقق.',
    'GMP أو الشروط النصية لا تتحول إلى حد رقمي.',
  ],
  map: mapCodexRow,
});

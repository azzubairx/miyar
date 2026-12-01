import { readLines } from './lib/read';
import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';

/**
 * PubChem identity enrichment.
 *
 * The input is a JSONL file produced by `scripts/fetch-pubchem.ts`. Only
 * identifiers and computed properties are imported; contributed annotations
 * are deliberately excluded because their licences differ.
 */

export interface PubchemRecord {
  query: string;
  kind: 'food' | 'cosmetic';
  status: 'ok' | 'not_found' | 'error';
  cid?: number | null;
  title?: string | null;
  cas?: string | null;
  synonyms?: string[];
  molecularFormula?: string | null;
  molecularWeight?: number | null;
  canonicalSmiles?: string | null;
  iupacName?: string | null;
  fetchedAt?: string | null;
  error?: string | null;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value && value.trim())))];
}

export function rowsFromPubchem(records: PubchemRecord[]): ImportRow[] {
  const rows: ImportRow[] = [];

  for (const record of records) {
    if (record.status !== 'ok' || !record.cid) continue;
    const synonyms = unique([record.title, ...(record.synonyms ?? []), record.iupacName]);
    const metadata = {
      source: 'pubchem',
      cid: record.cid,
      molecular_formula: record.molecularFormula ?? null,
      molecular_weight: record.molecularWeight ?? null,
      canonical_smiles: record.canonicalSmiles ?? null,
      iupac_name: record.iupacName ?? null,
      fetched_at: record.fetchedAt ?? null,
      note: 'معرّفات وخصائص محسوبة فقط؛ لا تُستورد تعليقات PubChem المساهمة.',
    };

    if (record.kind === 'food') {
      rows.push({
        entityType: 'food_additive',
        sourceRecordId: `pubchem:${record.cid}`,
        payload: {
          canonicalName: record.title ?? record.query,
          cas: record.cas ?? null,
          functionalClasses: [],
          synonyms,
          verificationState: 'machine_checked',
          metadata,
        },
      });
    } else {
      rows.push({
        entityType: 'cosmetic_ingredient',
        sourceRecordId: `pubchem:${record.cid}`,
        payload: {
          inciName: record.title ?? record.query,
          cas: record.cas ?? null,
          functions: [],
          synonyms,
          verificationState: 'machine_checked',
          metadata,
        },
      });
    }
  }

  return rows;
}

export const pubchemJsonl: SourceAdapter = {
  key: 'pubchem-jsonl',
  entityType: 'cosmetic_ingredient',
  extensions: ['.jsonl', '.ndjson'],
  limitations: [
    'يستورد المعرّفات والخصائص المحسوبة فقط.',
    'لا يستورد التعليقات المساهمة أو البيانات الببليوغرافية ذات الترخيص المنفصل.',
    'لا يقرر الصلة التنظيمية؛ يثري الهوية فقط.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const records: PubchemRecord[] = [];
    for await (const { line, lineNumber } of readLines(path)) {
      try {
        records.push(JSON.parse(line) as PubchemRecord);
      } catch {
        throw new Error(`${path}:${lineNumber}: سطر JSON غير صالح.`);
      }
    }
    let count = 0;
    for (const row of rowsFromPubchem(records)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

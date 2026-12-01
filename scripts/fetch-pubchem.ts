import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PubchemRecord } from '../ingestion/adapters/pubchem-jsonl';

/**
 * Fetches PubChem identifiers and computed properties for the curated food
 * additives and cosmetic ingredients. It writes one JSONL record per query,
 * including failures, so a later run can audit what was missing.
 *
 * Usage:
 *   npx tsx scripts/fetch-pubchem.ts [--max 20] [--out data/raw/pubchem.jsonl]
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';

interface FoodAdditive {
  id: string;
  name_en: string;
  cas_number?: string;
}

interface CosmeticIngredient {
  id: string;
  name_en: string;
  inci_name: string;
  cas_number?: string;
}

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function json<T>(url: string): Promise<T | null> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'miyar-data-ingestion/0.4 (https://azzubair.ly/miyar/)' },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`${url} → HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

async function lookup(query: string): Promise<Omit<PubchemRecord, 'query' | 'kind' | 'fetchedAt'>> {
  const encoded = encodeURIComponent(query);
  const property = await json<{
    PropertyTable?: {
      Properties?: Array<{
        CID?: number;
        Title?: string;
        MolecularFormula?: string;
        MolecularWeight?: string | number;
        ConnectivitySMILES?: string;
        IUPACName?: string;
      }>;
    };
  }>(
    `${PUG}/compound/name/${encoded}/property/Title,MolecularFormula,MolecularWeight,ConnectivitySMILES,IUPACName/JSON`,
  );
  const properties = property?.PropertyTable?.Properties?.[0];
  if (!properties?.CID) return { status: 'not_found' };

  await sleep(250);
  let synonyms: string[] = [];
  try {
    const synonymResponse = await json<{
      InformationList?: { Information?: Array<{ Synonym?: string[] }> };
    }>(`${PUG}/compound/cid/${properties.CID}/synonyms/JSON`);
    synonyms = synonymResponse?.InformationList?.Information?.[0]?.Synonym ?? [];
  } catch {
    // Synonyms are optional enrichment; the identifier record is still valid.
  }

  return {
    status: 'ok',
    cid: properties.CID,
    title: properties.Title ?? null,
    molecularFormula: properties.MolecularFormula ?? null,
    molecularWeight:
      properties.MolecularWeight === undefined ? null : Number(properties.MolecularWeight),
    canonicalSmiles: properties.ConnectivitySMILES ?? null,
    iupacName: properties.IUPACName ?? null,
    synonyms: synonyms.slice(0, 40),
  };
}

async function main(): Promise<void> {
  const max = Number(argValue('--max') ?? 0);
  const out = resolve(ROOT, argValue('--out') ?? 'data/raw/pubchem.jsonl');

  const food = JSON.parse(
    await readFile(resolve(ROOT, 'src/database/food/additives.json'), 'utf8'),
  ) as { foodAdditives: FoodAdditive[] };
  const cosmetics = JSON.parse(
    await readFile(resolve(ROOT, 'src/database/cosmetics/ingredients.json'), 'utf8'),
  ) as { cosmeticIngredients: CosmeticIngredient[] };

  const queries: Array<{ query: string; kind: 'food' | 'cosmetic'; cas: string | null }> = [
    ...food.foodAdditives.map((entry) => ({
      query: entry.cas_number || entry.name_en,
      kind: 'food' as const,
      cas: entry.cas_number ?? null,
    })),
    ...cosmetics.cosmeticIngredients.map((entry) => ({
      query: entry.cas_number || entry.inci_name,
      kind: 'cosmetic' as const,
      cas: entry.cas_number ?? null,
    })),
  ];

  const seen = new Set<string>();
  const selected = queries
    .filter((entry) => {
      const key = entry.query.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max > 0 ? max : undefined);

  const records: PubchemRecord[] = [];
  for (const [index, entry] of selected.entries()) {
    const fetchedAt = new Date().toISOString();
    try {
      const result = await lookup(entry.query);
      records.push({ ...result, query: entry.query, kind: entry.kind, cas: entry.cas, fetchedAt });
    } catch (error) {
      records.push({
        query: entry.query,
        kind: entry.kind,
        cas: entry.cas,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        fetchedAt,
      });
    }
    process.stdout.write(`\r${index + 1}/${selected.length} ${entry.query.slice(0, 40)}`);
    await sleep(250);
  }

  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
  const ok = records.filter((record) => record.status === 'ok').length;
  console.log(`\nكُتب ${records.length} سجلًا في ${out} (${ok} ناجح).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

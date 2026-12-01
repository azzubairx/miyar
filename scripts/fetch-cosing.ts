import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Fetches the official CosIng ingredient inventory through the European
 * Commission's public EU Search API, the same surface the CosIng web app
 * uses. It writes a CSV compatible with `ingestion/adapters/eu-cosing-csv.ts`.
 *
 * The search backend caps deep paging at 10,000 results, so the inventory is
 * partitioned by indexed tokens (A* … Z*, 0* … 9*) and de-duplicated by the
 * official substance id. A partition never exceeds that window.
 *
 * Usage:
 *   npx tsx scripts/fetch-cosing.ts [--max 500] [--out data/raw/cosing.csv]
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEARCH_URL = 'https://webgate.ec.europa.eu/es/search-api/rest/search';
// Public application key shipped to every browser by the CosIng web app.
const PUBLIC_KEY = '285a77fd-1257-4271-8507-f0c6b2961203';
const PARTITIONS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
const PAGE_SIZE = 200;

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function first(values: unknown): string {
  return Array.isArray(values) && typeof values[0] === 'string' ? values[0] : '';
}

function join(values: unknown, separator = '; '): string {
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string').join(separator)
    : '';
}

function ids(values: unknown): string {
  return (Array.isArray(values) ? values : [])
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.split('/')[0]?.trim() ?? '')
    .filter((value) => value && value !== '-')
    .join('; ');
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

interface SearchResult {
  metadata?: Record<string, unknown>;
}

interface SearchResponse {
  totalResults: number;
  pageNumber: number;
  pageSize: number;
  results: SearchResult[];
}

async function search(pageNumber: number, partition: string): Promise<SearchResponse> {
  const url = `${SEARCH_URL}?apiKey=${encodeURIComponent(PUBLIC_KEY)}&text=&pageSize=${PAGE_SIZE}&pageNumber=${pageNumber}`;
  const body = new FormData();
  body.append(
    'query',
    new Blob(
      [
        JSON.stringify({
          bool: {
            must: [
              { term: { itemType: 'ingredient' } },
              { text: { query: `${partition}*`, fields: ['inciName'] } },
            ],
          },
        }),
      ],
      { type: 'application/json' },
    ),
  );
  const response = await fetch(url, {
    method: 'POST',
    body,
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`CosIng search → HTTP ${response.status}`);
  return (await response.json()) as SearchResponse;
}

async function main(): Promise<void> {
  const max = Number(argValue('--max') ?? 0);
  const out = resolve(ROOT, argValue('--out') ?? 'data/raw/cosing.csv');
  const header = [
    'cosing_ref_no',
    'inci_name',
    'inn_name',
    'cas_no',
    'ec_no',
    'chemical_name',
    'description',
    'restriction',
    'function',
    'update_date',
  ];
  const lines: string[] = [header.join(',')];
  const seen = new Set<string>();
  let total = 0;

  for (const partition of PARTITIONS) {
    let page = 1;
    let partitionTotal = Number.POSITIVE_INFINITY;
    while (true) {
      const response = await search(page, partition);
      partitionTotal = response.totalResults;
      if (response.results.length === 0) break;

      for (const result of response.results) {
        const m = result.metadata ?? {};
        const id = first(m.substanceId) || first(m.reference);
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const restriction = [first(m.cosmeticRestriction), join(m.otherRestrictions)]
          .filter(Boolean)
          .join('; ');
        const row = [
          id,
          first(m.inciName) || first(m.nameOfCommonIngredientsGlossary),
          join(m.innName),
          ids(m.casNo),
          ids(m.ecNo),
          join(m.chemicalName),
          first(m.chemicalDescription),
          restriction,
          join(m.functionName),
          first(m.esDA_IngestDate).slice(0, 10),
        ];
        lines.push(row.map(csvCell).join(','));
        total += 1;
        if (max > 0 && total >= max) break;
      }

      process.stdout.write(`\r${partition}: ${total} سجلًا (${page}/${Math.ceil(partitionTotal / PAGE_SIZE)})`);
      if (max > 0 && total >= max) break;
      if (page * PAGE_SIZE >= partitionTotal) break;
      page += 1;
      await sleep(200);
    }
    if (max > 0 && total >= max) break;
  }

  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${lines.join('\n')}\n`, 'utf8');
  console.log(`\nكُتب ${total} سجلًا في ${out}.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

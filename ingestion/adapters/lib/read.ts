import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { parse } from 'csv-parse';

export function isGzip(path: string): boolean {
  return path.toLowerCase().endsWith('.gz');
}

export function readStream(path: string): NodeJS.ReadableStream {
  const stream = createReadStream(path);
  return isGzip(path) ? stream.pipe(createGunzip()) : stream;
}

/** Yields non-empty lines with a 1-based line number for error messages. */
export async function* readLines(
  path: string,
): AsyncGenerator<{ line: string; lineNumber: number }> {
  const reader = createInterface({ input: readStream(path), crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of reader) {
    lineNumber += 1;
    if (line.trim()) yield { line, lineNumber };
  }
}

export function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Streams CSV rows as objects keyed by normalized headers. */
export async function* readCsv(
  path: string,
  delimiter?: string,
): AsyncGenerator<Record<string, string>> {
  const actualDelimiter = delimiter ?? (await detectDelimiter(path));
  const parser = readStream(path).pipe(
    parse({
      bom: true,
      delimiter: actualDelimiter,
      columns: (header: string[]) => header.map(normalizeHeader),
      skip_empty_lines: true,
      relax_column_count: true,
      relax_quotes: true,
      trim: true,
    }),
  );
  for await (const record of parser) {
    yield record as Record<string, string>;
  }
}

/** Counts candidate separators in the header line, ignoring quoted text. */
export async function detectDelimiter(path: string): Promise<string> {
  const candidates = [',', ';', '\t'];
  for await (const { line } of readLines(path)) {
    let inQuotes = false;
    const counts = new Map(candidates.map((candidate) => [candidate, 0]));
    for (const character of line) {
      if (character === '"') inQuotes = !inQuotes;
      else if (!inQuotes && counts.has(character)) {
        counts.set(character, (counts.get(character) ?? 0) + 1);
      }
    }
    let best = ',';
    let bestCount = 0;
    for (const candidate of candidates) {
      const count = counts.get(candidate) ?? 0;
      if (count > bestCount) {
        best = candidate;
        bestCount = count;
      }
    }
    return best;
  }
  return ',';
}

export function splitList(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;,|]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function firstValue(value: string | null | undefined): string | null {
  return splitList(value)[0] ?? null;
}

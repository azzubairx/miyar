import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCsv } from '../ingestion/adapters/lib/read';

/**
 * Joins a USDA FoodData Central download directory into one JSONL record per
 * food, including its nutrient amounts. The official CSVs are never modified.
 *
 * Usage:
 *   npx tsx scripts/join-usda.ts --dir data/raw/usda-foundation --kind foundation
 *   npx tsx scripts/join-usda.ts --dir data/raw/usda-branded --kind branded
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_TYPES: Record<string, string> = {
  foundation: 'foundation_food',
  sr_legacy: 'sr_legacy_food',
  fndds: 'survey_fndds_food',
  branded: 'branded_food',
};

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

function num(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function main(): Promise<void> {
  const dir = resolve(ROOT, argValue('--dir') ?? '');
  const kind = argValue('--kind') ?? 'foundation';
  const dataType = DATA_TYPES[kind];
  if (!dataType) throw new Error(`نوع USDA غير معروف: ${kind}`);
  const max = Number(argValue('--max') ?? 0);
  const out = resolve(ROOT, argValue('--out') ?? `data/raw/usda-${kind}.jsonl`);

  const nutrients = new Map<string, { name: string; unit: string }>();
  for await (const row of readCsv(join(dir, 'nutrient.csv'))) {
    if (!row.id) continue;
    nutrients.set(row.id, {
      name: row.name ?? row.id,
      unit: row.unit_name ?? '',
    });
  }

  const categories = new Map<string, string>();
  try {
    for await (const row of readCsv(join(dir, 'food_category.csv'))) {
      if (row.id && row.description) categories.set(row.id, row.description);
    }
  } catch {
    // Some releases omit the category table.
  }

  const branded = new Map<string, Record<string, string>>();
  if (kind === 'branded') {
    try {
      for await (const row of readCsv(join(dir, 'branded_food.csv'))) {
        if (row.fdc_id) branded.set(row.fdc_id, row);
      }
    } catch {
      // Branded fields are optional for other kinds.
    }
  }

  interface JoinedFood {
    fdcId: string;
    dataType: string;
    description: string;
    brand: string | null;
    category: string | null;
    barcode: string | null;
    ingredients: string | null;
    servingSize: number | null;
    servingSizeUnit: string | null;
    nutrients: Array<{
      code: string;
      name: string;
      amount: number | null;
      unit: string;
      basis: '100g';
    }>;
  }

  const selected = new Map<string, JoinedFood>();
  for await (const row of readCsv(join(dir, 'food.csv'))) {
    if (row.data_type !== dataType || !row.fdc_id) continue;
    const extra = branded.get(row.fdc_id);
    selected.set(row.fdc_id, {
      fdcId: row.fdc_id,
      dataType: row.data_type,
      description: row.description ?? extra?.description ?? row.fdc_id,
      brand: extra?.brand_owner ?? extra?.brand_name ?? null,
      category: extra?.branded_food_category ?? categories.get(row.food_category_id ?? '') ?? null,
      barcode: extra?.gtin_upc ?? null,
      ingredients: extra?.ingredients ?? null,
      servingSize: num(extra?.serving_size),
      servingSizeUnit: extra?.serving_size_unit ?? null,
      nutrients: [],
    });
    if (max > 0 && selected.size >= max) break;
  }

  for await (const row of readCsv(join(dir, 'food_nutrient.csv'))) {
    const record = row.fdc_id ? selected.get(row.fdc_id) : undefined;
    if (!record || !row.nutrient_id) continue;
    const definition = nutrients.get(row.nutrient_id);
    if (!definition?.unit) continue;
    record.nutrients.push({
      code: `usda_${row.nutrient_id}`,
      name: definition.name,
      amount: num(row.amount),
      unit: definition.unit,
      basis: '100g',
    });
  }

  await mkdir(dirname(out), { recursive: true });
  const stream = createWriteStream(out, { encoding: 'utf8' });
  for (const record of selected.values()) {
    stream.write(`${JSON.stringify(record)}\n`);
  }
  await new Promise<void>((resolveEnd, reject) => {
    stream.end(() => resolveEnd());
    stream.on('error', reject);
  });

  console.log(`كُتب ${selected.size} سجلًا في ${out}.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Converts an official USDA FoodData Central JSON download (Foundation Foods)
 * into the joined JSONL shape consumed by `usda-fdc-jsonl`.
 *
 * Foundation releases no longer ship `food_nutrient.csv`, so the JSON release
 * is the only complete nutrient source for that data type.
 *
 * Usage:
 *   npx tsx scripts/usda-json-jsonl.ts --file <download.json> [--out data/raw/usda-foundation.jsonl]
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function argValue(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? (process.argv[index + 1] ?? null) : null;
}

interface FoodNutrient {
  amount?: number;
  nutrient?: {
    id?: number;
    name?: string;
    unitName?: string;
  };
}

interface FoundationFood {
  fdcId?: number | string;
  dataType?: string;
  description?: string;
  foodCategory?: { description?: string } | null;
  foodNutrients?: FoodNutrient[];
}

async function main(): Promise<void> {
  const file = argValue('--file');
  if (!file) throw new Error('مرّر --file لملف USDA JSON.');
  const out = resolve(ROOT, argValue('--out') ?? 'data/raw/usda-foundation.jsonl');

  const raw = JSON.parse(await readFile(resolve(ROOT, file), 'utf8')) as {
    FoundationFoods?: FoundationFood[];
    foundationFoods?: FoundationFood[];
  };
  const foods = raw.FoundationFoods ?? raw.foundationFoods ?? [];

  await mkdir(dirname(out), { recursive: true });
  const stream = createWriteStream(out, { encoding: 'utf8' });
  let written = 0;

  for (const food of foods) {
    if (food.fdcId === undefined || !food.description) continue;
    const nutrients = (food.foodNutrients ?? [])
      .filter((item) => item.nutrient?.name && item.nutrient.unitName)
      .map((item) => ({
        code: `usda_${item.nutrient?.id ?? item.nutrient?.name}`,
        name: item.nutrient?.name ?? '',
        amount: typeof item.amount === 'number' ? item.amount : null,
        unit: item.nutrient?.unitName ?? '',
        basis: '100g' as const,
      }));

    stream.write(
      `${JSON.stringify({
        fdcId: String(food.fdcId),
        dataType: food.dataType ?? 'foundation_food',
        description: food.description,
        brand: null,
        category: food.foodCategory?.description ?? null,
        barcode: null,
        ingredients: null,
        servingSize: null,
        servingSizeUnit: null,
        nutrients,
      })}\n`,
    );
    written += 1;
  }

  await new Promise<void>((resolveEnd, reject) => {
    stream.end(() => resolveEnd());
    stream.on('error', reject);
  });
  console.log(`كُتب ${written} سجلًا في ${out}.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

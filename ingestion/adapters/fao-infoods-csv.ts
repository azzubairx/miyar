import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { num, str } from './lib/csv-adapter';
import { readCsv } from './lib/read';

/**
 * FAO/INFOODS long-format table. INFOODS is a collection of national and
 * regional tables with different licences, so each imported dataset must be
 * registered separately. The adapter reads one registered table at a time.
 */

interface FoodAccumulator {
  code: string;
  name: string;
  group: string | null;
  country: string | null;
  nutrients: Array<{
    code: string;
    name: string;
    amount: number | null;
    unit: string;
    basis: '100g' | '100ml' | 'serving';
    servingSize: null;
    raw: string | null;
  }>;
}

/** Pure long-to-wide mapping, exported for tests. */
export function rowsFromInfoods(rows: Iterable<Record<string, string>>): ImportRow[] {
  const byFood = new Map<string, FoodAccumulator>();

  for (const row of rows) {
    const code = str(row.food_code) ?? str(row.code);
    const name = str(row.name) ?? str(row.food_name);
    const nutrientCode = str(row.nutrient_code);
    const nutrientName = str(row.nutrient_name);
    const unit = str(row.unit);
    if (!code || !name || !nutrientCode || !nutrientName || !unit) continue;

    const accumulator =
      byFood.get(code) ??
      ({
        code,
        name,
        group: str(row.group) ?? str(row.food_group),
        country: str(row.country),
        nutrients: [],
      } satisfies FoodAccumulator);

    const basisRaw = (str(row.basis) ?? '100g').toLowerCase();
    const basis: '100g' | '100ml' | 'serving' =
      basisRaw === '100ml' ? '100ml' : basisRaw === 'serving' ? 'serving' : '100g';

    accumulator.nutrients.push({
      code: nutrientCode,
      name: nutrientName,
      amount: num(row.amount),
      unit,
      basis,
      servingSize: null,
      raw: str(row.amount),
    });
    byFood.set(code, accumulator);
  }

  return [...byFood.values()].map((food) => ({
    entityType: 'food_product',
    sourceRecordId: `infoods:${food.code}`,
    payload: {
      barcode: null,
      name: food.name,
      brand: null,
      category: food.group,
      quantity: null,
      countries: food.country ? [food.country] : [],
      ingredientsText: null,
      nutritionText: null,
      nutrients: food.nutrients.sort((left, right) => left.code.localeCompare(right.code)),
      metadata: {
        source: 'fao-infoods',
        food_code: food.code,
        group: food.group,
        country: food.country,
        note: 'جدول تركيبة وطني/إقليمي مسجّل بترخيصه الخاص؛ القيم كما وردت.',
      },
    },
  }));
}

export const faoInfoodsCsv: SourceAdapter = {
  key: 'fao-infoods-csv',
  entityType: 'food_product',
  extensions: ['.csv', '.csv.gz'],
  limitations: [
    'يستورد جدولًا واحدًا مسجلًا في كل مرة؛ لا يخلط جداول بتراخيص مختلفة.',
    'القيم كما وردت؛ لا تُشتق وحدات أو قيم غائبة.',
    'البيانات التركيبية وصفية وليست حكمًا صحيًا.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const rows: Record<string, string>[] = [];
    for await (const row of readCsv(path)) rows.push(row);

    let count = 0;
    for (const row of rowsFromInfoods(rows)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

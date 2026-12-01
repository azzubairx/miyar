import { readLines } from './lib/read';
import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';

/**
 * USDA FoodData Central joined records.
 *
 * `scripts/join-usda.ts` joins food.csv, food_nutrient.csv, nutrient.csv and
 * food_category.csv (or branded_food.csv) into one JSONL record per food.
 * This adapter never invents a nutrient: it imports the joined amounts and
 * units verbatim.
 */

export interface UsdaRecord {
  fdcId: number | string;
  dataType?: string | null;
  description: string;
  brand?: string | null;
  category?: string | null;
  barcode?: string | null;
  ingredients?: string | null;
  servingSize?: number | null;
  servingSizeUnit?: string | null;
  nutrients?: Array<{
    code: string;
    name: string;
    amount: number | null;
    unit: string;
    basis?: '100g' | '100ml' | 'serving';
  }>;
}

function nutrientCode(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function rowsFromUsda(records: UsdaRecord[]): ImportRow[] {
  return records
    .filter((record) => record.fdcId !== undefined && record.description)
    .map((record) => ({
      entityType: 'food_product',
      sourceRecordId: `usda:${record.fdcId}`,
      payload: {
        barcode: record.barcode ?? null,
        name: record.description,
        brand: record.brand ?? null,
        category: record.category ?? null,
        quantity: null,
        countries: ['US'],
        ingredientsText: record.ingredients ?? null,
        nutritionText: null,
        nutrients: (record.nutrients ?? []).map((nutrient) => ({
          code: nutrient.code || nutrientCode(nutrient.name),
          name: nutrient.name,
          amount: nutrient.amount,
          unit: nutrient.unit,
          basis: nutrient.basis ?? '100g',
          servingSize: record.servingSize ?? null,
        })),
        metadata: {
          source: 'usda-fdc',
          fdc_id: record.fdcId,
          data_type: record.dataType ?? null,
          serving_size: record.servingSize ?? null,
          serving_size_unit: record.servingSizeUnit ?? null,
        },
      },
    }));
}

export const usdaFdcJsonl: SourceAdapter = {
  key: 'usda-fdc-jsonl',
  entityType: 'food_product',
  extensions: ['.jsonl', '.ndjson', '.jsonl.gz', '.ndjson.gz'],
  limitations: [
    'يقرأ سجلات USDA المربوطة مسبقًا؛ الربط نفسه في scripts/join-usda.ts.',
    'لا يستنتج قيمة غذائية غائبة ولا يصحح وحدة.',
    'Foundation وSR Legacy وFNDDS وBranded تُستورد ككتالوجات منفصلة، وليست أحكامًا صحية.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const records: UsdaRecord[] = [];
    for await (const { line, lineNumber } of readLines(path)) {
      try {
        records.push(JSON.parse(line) as UsdaRecord);
      } catch {
        throw new Error(`${path}:${lineNumber}: سطر JSON غير صالح.`);
      }
    }
    let count = 0;
    for (const row of rowsFromUsda(records)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

import type { ImportRow, ProductPayload } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readCsv } from './lib/read';

function str(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function num(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Maps one row of USDA FoodData Central `branded_food.csv`.
 *
 * Nutrient joins (food_nutrient.csv) are intentionally not performed here;
 * claiming nutrient values without the join would fabricate data.
 */
export function mapUsdaBrandedRow(row: Record<string, string>): ImportRow {
  const fdcId = str(row.fdc_id) ?? '';
  const composed = [str(row.brand_name), str(row.subbrand_name)].filter(Boolean).join(' ');
  const name =
    str(row.short_description) ??
    str(row.description) ??
    (composed || null) ??
    str(row.brand_owner) ??
    '';

  const payload: ProductPayload = {
    barcode: str(row.gtin_upc),
    name,
    brand: str(row.brand_owner) ?? str(row.brand_name),
    category: str(row.branded_food_category),
    quantity: str(row.package_weight) ?? str(row.household_serving_fulltext),
    countries: str(row.market_country) ? [str(row.market_country) as string] : [],
    ingredientsText: str(row.ingredients),
    nutritionText: null,
    metadata: {
      source: 'usda-fdc-branded',
      data_source: str(row.data_source),
      modified_date: str(row.modified_date),
      available_date: str(row.available_date),
      discontinued_date: str(row.discontinued_date),
      serving_size: num(row.serving_size),
      serving_size_unit: str(row.serving_size_unit),
      household_serving_fulltext: str(row.household_serving_fulltext),
      trade_channel: str(row.trade_channel),
      preparation: str(row.preparation),
    },
  };

  return {
    entityType: 'food_product',
    sourceRecordId: fdcId,
    payload: payload as unknown as Record<string, unknown>,
  };
}

export const usdaFdcBranded: SourceAdapter = {
  key: 'usda-fdc-branded',
  entityType: 'food_product',
  extensions: ['.csv', '.csv.gz'],
  limitations: [
    'يُستورد ملف branded_food.csv فقط؛ قيم العناصر الغذائية تحتاج ربطًا منفصلًا بملف food_nutrient.csv.',
    'لا يُستنتج أي تركيب غذائي غير موجود في الملف.',
    'البيانات وصفية للمنتج وليست حكمًا صحيًا.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    let count = 0;
    for await (const row of readCsv(path)) {
      yield mapUsdaBrandedRow(row);
      count += 1;
      if (options.maxRows && count >= options.maxRows) return;
    }
  },
};

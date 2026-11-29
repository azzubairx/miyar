import type { ImportRow, NutrientPayload, ProductPayload } from '../../types';

type FactsKind = 'food' | 'cosmetic';

interface FactsNutrient {
  code: string;
  name: string;
  unit: string;
}

const FOOD_NUTRIENTS: FactsNutrient[] = [
  { code: 'energy-kcal', name: 'الطاقة (كيلوكالوري)', unit: 'kcal' },
  { code: 'fat', name: 'الدهون', unit: 'g' },
  { code: 'saturated-fat', name: 'الدهون المشبعة', unit: 'g' },
  { code: 'carbohydrates', name: 'الكربوهيدرات', unit: 'g' },
  { code: 'sugars', name: 'السكريات', unit: 'g' },
  { code: 'proteins', name: 'البروتين', unit: 'g' },
  { code: 'salt', name: 'الملح', unit: 'g' },
  { code: 'sodium', name: 'الصوديوم', unit: 'g' },
  { code: 'fiber', name: 'الألياف الغذائية', unit: 'g' },
];

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function tags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry.replace(/^[a-z]{2}:/, '') : ''))
    .filter(Boolean);
}

function extractNutrients(nutriments: unknown): NutrientPayload[] {
  if (!nutriments || typeof nutriments !== 'object') return [];
  const record = nutriments as Record<string, unknown>;
  const nutrients: NutrientPayload[] = [];
  for (const nutrient of FOOD_NUTRIENTS) {
    const amount = num(record[`${nutrient.code}_100g`]);
    if (amount == null) continue;
    nutrients.push({
      code: nutrient.code,
      name: nutrient.name,
      amount,
      unit: nutrient.unit,
      basis: '100g',
    });
  }
  return nutrients;
}

/**
 * Maps one Open Food Facts / Open Beauty Facts product document.
 *
 * Product catalogues are user-contributed: this function only copies fields,
 * it never interprets them as regulatory or scientific evidence.
 */
export function mapOpenFactsProduct(
  raw: Record<string, unknown>,
  kind: FactsKind,
): ImportRow {
  const code = str(raw.code) ?? str(raw._id) ?? '';
  const name =
    str(raw.product_name_ar) ??
    str(raw.product_name) ??
    str(raw.generic_name_ar) ??
    str(raw.generic_name) ??
    str(raw.abbreviated_product_name) ??
    '';

  const payload: ProductPayload = {
    barcode: code || null,
    name,
    brand: str(raw.brands),
    category: str(raw.categories),
    quantity: str(raw.quantity),
    countries: tags(raw.countries_tags),
    ingredientsText:
      str(raw.ingredients_text_ar) ?? str(raw.ingredients_text) ?? str(raw.ingredients_text_en),
    nutritionText: null,
    language: str(raw.lang),
    imageUrl: str(raw.image_front_url) ?? str(raw.image_url),
    imageLicense:
      kind === 'food'
        ? 'CC BY-SA 4.0 (Open Food Facts; per-image licence may differ)'
        : 'CC BY-SA 4.0 (Open Beauty Facts; per-image licence may differ)',
    metadata: {
      source: kind === 'food' ? 'open-food-facts' : 'open-beauty-facts',
      nutriscore_grade: str(raw.nutriscore_grade),
      nova_group: num(raw.nova_group),
      ecoscore_grade: str(raw.ecoscore_grade),
      completeness: num(raw.completeness),
      last_modified_t: num(raw.last_modified_t),
      states: tags(raw.states_tags).slice(0, 12),
    },
  };

  if (kind === 'food') payload.nutrients = extractNutrients(raw.nutriments);

  return {
    entityType: kind === 'food' ? 'food_product' : 'cosmetic_product',
    sourceRecordId: code,
    payload: payload as unknown as Record<string, unknown>,
  };
}

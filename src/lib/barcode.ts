import type { FoodNutritionInput } from '../types';
import { buildV3ProductUrl, interpretV3Response, type FactsLookup } from './barcode-api';
import { validateBarcode, type BarcodeValidation } from './imaging/barcode-format';
import { getCachedProduct, putCachedProduct } from './imaging/storage';

export interface BarcodeImportResult {
  ok: boolean;
  message_ar: string;
  source?: 'open_food_facts' | 'open_beauty_facts';
  barcode?: string;
  name?: string;
  brand?: string;
  packageSize?: string;
  servingSize?: string;
  ingredientsText?: string;
  nutrition?: Partial<FoodNutritionInput>;
  cached?: boolean;
  validation?: BarcodeValidation;
  needsReview?: boolean;
}

export interface BarcodeLookupOptions {
  allowExternal?: boolean;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'string' ? Number(value.replace(',', '.')) : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * API v3 only. A `404` is a normal answer ("no product for this barcode"), not
 * a connection failure: the public instances return a JSON `status: "failure"`
 * body with that status code. Only timeouts, throttling and 5xx are errors.
 */
async function fetchFacts(
  baseUrl: string,
  barcode: string,
  fields: string[],
): Promise<FactsLookup> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(buildV3ProductUrl(baseUrl, barcode, fields), {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });

    if (response.status === 404 || response.status === 400) {
      return interpretV3Response(await readJson(response));
    }
    if (response.status === 429) return { kind: 'error', reason: 'rate_limited' };
    if (!response.ok) return { kind: 'error', reason: 'server' };

    return interpretV3Response(await readJson(response));
  } catch {
    return {
      kind: 'error',
      reason: controller.signal.aborted ? 'timeout' : 'network',
    };
  } finally {
    clearTimeout(timer);
  }
}

function lookupErrorMessage(
  site: 'Open Food Facts' | 'Open Beauty Facts',
  subject: 'البيانات' | 'المنتج' | 'المكونات',
  lookup: Extract<FactsLookup, { kind: 'error' }>,
): string {
  switch (lookup.reason) {
    case 'rate_limited':
      return `خدمة ${site} مزدحمة الآن (طلبات كثيرة). انتظر دقيقة ثم أعد المحاولة، أو أدخل ${subject} يدويًا.`;
    case 'timeout':
      return `انتهت مهلة الاتصال بـ ${site}. تحقق من الشبكة ثم أعد المحاولة، أو أدخل ${subject} يدويًا.`;
    case 'server':
      return `خدمة ${site} غير متاحة مؤقتًا. أعد المحاولة بعد قليل أو أدخل ${subject} يدويًا.`;
    default:
      return `تعذّر الاتصال بقاعدة ${site}. تحقق من اتصال الإنترنت؛ يمكنك إدخال ${subject} يدويًا أو المحاولة لاحقًا.`;
  }
}

function cachedResult(
  kind: 'food' | 'cosmetics',
  cached: NonNullable<Awaited<ReturnType<typeof getCachedProduct>>>,
): BarcodeImportResult {
  return {
    ok: true,
    cached: true,
    needsReview: true,
    message_ar:
      'وُجد المنتج في ذاكرة الجهاز المحلية. لم يُجرَ أي اتصال خارجي، والقيم الخام تحتاج مراجعة قبل التقييم.',
    source: cached.source,
    barcode: cached.barcode,
    name: cached.name,
    brand: cached.brand,
    ingredientsText: cached.ingredientsText,
    nutrition: cached.nutrition,
  };
}

function invalidResult(validation: BarcodeValidation): BarcodeImportResult {
  return {
    ok: false,
    validation,
    message_ar: validation.message_ar,
  };
}

export async function importFoodBarcode(
  barcodeInput: string,
  options: BarcodeLookupOptions = {},
): Promise<BarcodeImportResult> {
  const validation = validateBarcode(barcodeInput);
  if (!validation.valid) return invalidResult(validation);
  const barcode = validation.digits;

  const cached = await getCachedProduct('food', barcode);
  if (cached) return cachedResult('food', cached);

  if (options.allowExternal === false) {
    return {
      ok: false,
      validation,
      message_ar:
        'البحث الخارجي معطّل. الباركود صالح، لكن لا توجد نسخة محلية من المنتج. فعّل Open Food Facts أو أدخل البيانات يدويًا.',
    };
  }

  const fields = [
    'product_name',
    'product_name_ar',
    'product_name_en',
    'brands',
    'quantity',
    'serving_size',
    'ingredients_text',
    'ingredients_text_ar',
    'ingredients_text_en',
    'nutriments',
  ];
  const lookup = await fetchFacts('https://world.openfoodfacts.org', barcode, fields);
  if (lookup.kind === 'not_found') {
    return {
      ok: false,
      validation,
      message_ar:
        'لم يُعثر على هذا الباركود في Open Food Facts. تأكد من الرقم، أو أدخل البيانات يدويًا.',
    };
  }
  if (lookup.kind === 'error') {
    return {
      ok: false,
      validation,
      message_ar: lookupErrorMessage('Open Food Facts', 'البيانات', lookup),
    };
  }

  const product = lookup.product;
  const nutriments = (product.nutriments ?? {}) as Record<string, unknown>;
  const sodiumGrams = toNumber(nutriments['sodium_100g']);
  const nutrition: Partial<FoodNutritionInput> = {
    energy_kj: toNumber(nutriments['energy-kj_100g']),
    energy_kcal: toNumber(nutriments['energy-kcal_100g']),
    fat_total_g: toNumber(nutriments['fat_100g']),
    fat_saturated_g: toNumber(nutriments['saturated-fat_100g']),
    fat_trans_g: toNumber(nutriments['trans-fat_100g']),
    carbohydrates_g: toNumber(nutriments['carbohydrates_100g']),
    sugars_total_g: toNumber(nutriments['sugars_100g']),
    sugars_added_g: toNumber(nutriments['added-sugars_100g']),
    fibre_g: toNumber(nutriments['fiber_100g']),
    protein_g: toNumber(nutriments['proteins_100g']),
    sodium_mg: sodiumGrams !== null ? sodiumGrams * 1000 : null,
    salt_g: toNumber(nutriments['salt_100g']),
    fruit_veg_nuts_percent: toNumber(
      nutriments['fruits-vegetables-nuts-estimate-from-ingredients_100g'],
    ),
  };

  const result: BarcodeImportResult = {
    ok: true,
    needsReview: true,
    message_ar:
      'استُوردت الحقول الخام فقط من Open Food Facts عبر API v3. لم تُستورد أي درجة أو تصنيف خارجي، ويمكنك تعديل كل قيمة قبل التقييم.',
    source: 'open_food_facts',
    barcode,
    validation,
    name: String(product.product_name_ar || product.product_name || product.product_name_en || ''),
    brand: String(product.brands || ''),
    packageSize: String(product.quantity || ''),
    servingSize: String(product.serving_size || ''),
    ingredientsText: String(
      product.ingredients_text_ar || product.ingredients_text || product.ingredients_text_en || '',
    ),
    nutrition,
  };

  try {
    await putCachedProduct({
      kind: 'food',
      barcode,
      name: result.name ?? '',
      brand: result.brand ?? '',
      ingredientsText: result.ingredientsText ?? '',
      nutrition,
      source: 'open_food_facts',
      fetched_at: new Date().toISOString(),
    });
  } catch {
    // Caching is best-effort: a storage failure must not hide the imported product.
  }

  return result;
}

export async function importCosmeticsBarcode(
  barcodeInput: string,
  options: BarcodeLookupOptions = {},
): Promise<BarcodeImportResult> {
  const validation = validateBarcode(barcodeInput);
  if (!validation.valid) return invalidResult(validation);
  const barcode = validation.digits;

  const cached = await getCachedProduct('cosmetics', barcode);
  if (cached) return cachedResult('cosmetics', cached);

  if (options.allowExternal === false) {
    return {
      ok: false,
      validation,
      message_ar:
        'البحث الخارجي معطّل. الباركود صالح، لكن لا توجد نسخة محلية من المنتج. فعّل Open Beauty Facts أو أدخل المكونات يدويًا.',
    };
  }

  const fields = [
    'product_name',
    'product_name_ar',
    'product_name_en',
    'brands',
    'quantity',
    'ingredients_text',
    'ingredients_text_ar',
    'ingredients_text_en',
  ];
  const lookup = await fetchFacts('https://world.openbeautyfacts.org', barcode, fields);
  if (lookup.kind === 'not_found') {
    return {
      ok: false,
      validation,
      message_ar:
        'لم يُعثر على هذا الباركود في Open Beauty Facts. تأكد من الرقم، أو أدخل المكونات يدويًا.',
    };
  }
  if (lookup.kind === 'error') {
    return {
      ok: false,
      validation,
      message_ar: lookupErrorMessage('Open Beauty Facts', 'المكونات', lookup),
    };
  }

  const product = lookup.product;
  const result: BarcodeImportResult = {
    ok: true,
    needsReview: true,
    message_ar:
      'استُوردت البيانات الخام فقط من Open Beauty Facts عبر API v3. لا تُستورد أي درجات أو تصنيفات خارجية، ويمكنك تعديل القائمة قبل التقييم.',
    source: 'open_beauty_facts',
    barcode,
    validation,
    name: String(product.product_name_ar || product.product_name || product.product_name_en || ''),
    brand: String(product.brands || ''),
    packageSize: String(product.quantity || ''),
    ingredientsText: String(
      product.ingredients_text_ar || product.ingredients_text || product.ingredients_text_en || '',
    ),
  };

  try {
    await putCachedProduct({
      kind: 'cosmetics',
      barcode,
      name: result.name ?? '',
      brand: result.brand ?? '',
      ingredientsText: result.ingredientsText ?? '',
      source: 'open_beauty_facts',
      fetched_at: new Date().toISOString(),
    });
  } catch {
    // Caching is best-effort: a storage failure must not hide the imported product.
  }

  return result;
}

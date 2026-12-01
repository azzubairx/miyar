import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readXlsxSheets, textCell, numberCell, type CellValue, type Matrix } from './lib/xlsx';

/**
 * UK CoFID 2021 (McCance and Widdowson's Composition of Foods Integrated
 * Dataset). The workbook is split across sheets by nutrient group; foods are
 * joined on the official Food Code.
 *
 * Values marked `Tr` (trace) or `N` (no reliable data) are preserved in
 * metadata and are never turned into zero.
 */

const SHEETS = {
  proximates: '1.3 Proximates',
  inorganics: '1.4 Inorganics',
  vitamins: '1.5 Vitamins',
} as const;

const CODE_MAP: Record<string, string> = {
  WATER: 'water_g',
  PROT: 'protein_g',
  FAT: 'fat_total_g',
  CHO: 'carbohydrates_g',
  KCALS: 'energy_kcal',
  KJ: 'energy_kj',
  TOTSUG: 'sugars_total_g',
  ENGFIB: 'fibre_nsp_g',
  AOACFIB: 'fibre_aoac_g',
  SATFODx6: 'fat_saturated_g',
  FODTRANS: 'fat_trans_g',
  CHOL: 'cholesterol_mg',
  STAR: 'starch_g',
  OLIGO: 'oligosaccharide_g',
  GLUC: 'glucose_g',
  GALACT: 'galactose_g',
  FRUCT: 'fructose_g',
  SUCR: 'sucrose_g',
  MALT: 'maltose_g',
  LACT: 'lactose_g',
  ALCO: 'alcohol_g',
  NA: 'sodium_mg',
  K: 'potassium_mg',
  CA: 'calcium_mg',
  MG: 'magnesium_mg',
  P: 'phosphorus_mg',
  FE: 'iron_mg',
  CU: 'copper_mg',
  ZN: 'zinc_mg',
  CL: 'chloride_mg',
  MN: 'manganese_mg',
  SE: 'selenium_ug',
  I: 'iodine_ug',
  RET: 'retinol_ug',
  CAREQU: 'carotene_ug',
  RETEQU: 'retinol_equivalent_ug',
  VITD: 'vitamin_d_ug',
  VITE: 'vitamin_e_mg',
  VITK1: 'vitamin_k1_ug',
  THIA: 'thiamin_mg',
  RIBO: 'riboflavin_mg',
  NIAC: 'niacin_mg',
  NIACEQU: 'niacin_equivalent_mg',
  VITB6: 'vitamin_b6_mg',
  VITB12: 'vitamin_b12_ug',
  FOLT: 'folate_ug',
  PANTO: 'pantothenate_mg',
  BIOT: 'biotin_ug',
  VITC: 'vitamin_c_mg',
};

function unitFromHeader(header: string | null): string | null {
  if (!header) return null;
  const match = header.match(/\((kcal|kJ|mg|µg|ug|g)\)/i);
  if (!match) return null;
  const unit = match[1];
  return unit === 'ug' ? 'µg' : unit;
}

function nutrientName(header: string | null, code: string): string {
  if (!header) return code;
  return header.replace(/\s*\([^)]*\)\s*$/, '').trim() || code;
}

interface NutrientColumn {
  index: number;
  code: string;
  name: string;
  unit: string;
}

function nutrientColumns(header: CellValue[], codes: CellValue[]): NutrientColumn[] {
  const columns: NutrientColumn[] = [];
  const width = Math.max(header.length, codes.length);
  for (let index = 7; index < width; index += 1) {
    const code = textCell(codes[index]);
    const headerText = textCell(header[index]);
    const unit = unitFromHeader(headerText);
    if (!code || !unit) continue;
    columns.push({
      index,
      code: CODE_MAP[code] ?? `cofid_${code.toLowerCase()}`,
      name: nutrientName(headerText, code),
      unit,
    });
  }
  return columns;
}

interface SheetRows {
  code: string;
  name: string;
  values: Map<string, { amount: number | null; raw: string | null; unit: string; name: string }>;
}

function parseSheet(matrix: Matrix): SheetRows[] {
  if (matrix.length < 4) return [];
  const header = matrix[0] ?? [];
  const codes = matrix[1] ?? [];
  const columns = nutrientColumns(header, codes);
  const rows: SheetRows[] = [];

  for (let rowIndex = 3; rowIndex < matrix.length; rowIndex += 1) {
    const row = matrix[rowIndex];
    if (!row) continue;
    const code = textCell(row[0]);
    const name = textCell(row[1]);
    if (!code || !name) continue;

    const values = new Map<
      string,
      { amount: number | null; raw: string | null; unit: string; name: string }
    >();
    for (const column of columns) {
      const raw = textCell(row[column.index]);
      if (raw === null) continue;
      values.set(column.code, {
        amount: numberCell(row[column.index]),
        raw,
        unit: column.unit,
        name: column.name,
      });
    }
    rows.push({ code, name, values });
  }
  return rows;
}

export interface CofidSheets {
  proximates: Matrix;
  inorganics: Matrix;
  vitamins: Matrix;
}

/** Pure mapping, exported for tests. */
export function rowsFromCofidSheets(sheets: CofidSheets): ImportRow[] {
  const proximates = parseSheet(sheets.proximates);
  const inorganics = new Map(parseSheet(sheets.inorganics).map((row) => [row.code, row]));
  const vitamins = new Map(parseSheet(sheets.vitamins).map((row) => [row.code, row]));

  return proximates.map((food) => {
    const all = new Map(food.values);
    for (const other of [inorganics.get(food.code), vitamins.get(food.code)]) {
      if (!other) continue;
      for (const [code, value] of other.values) all.set(code, value);
    }

    const nutrients = [...all.entries()]
      .map(([code, value]) => ({
        code,
        name: value.name,
        amount: value.amount,
        unit: value.unit,
        basis: '100g' as const,
        servingSize: null,
        raw: value.raw,
      }))
      .sort((left, right) => left.code.localeCompare(right.code));

    return {
      entityType: 'food_product',
      sourceRecordId: `cofid:${food.code}`,
      payload: {
        barcode: null,
        name: food.name,
        brand: null,
        category: null,
        quantity: null,
        countries: ['GB'],
        ingredientsText: null,
        nutritionText: null,
        nutrients,
        metadata: {
          source: 'uk-cofid',
          cofid_food_code: food.code,
          // CoFID expresses most values per 100 g; alcoholic beverages are the
          // documented exception and are per 100 ml.
          basis_note: 'per 100g; CoFID notes alcoholic beverages are per 100ml',
        },
      },
    };
  });
}

export const ukCofidXlsx: SourceAdapter = {
  key: 'uk-cofid-xlsx',
  entityType: 'food_product',
  extensions: ['.xlsx'],
  limitations: [
    'ينقل القيم كما وردت؛ `Tr` و`N` يبقيان بلا قيمة رقمية ولا يتحولان إلى صفر.',
    'الربط بين أوراق المغذيات يتم بمعرّف Food Code الرسمي فقط.',
    'لا تُشتق قيمة ملح من الصوديوم ولا تُضاف قيم غائبة.',
    'ملف CoFID يغطي تركيبة الأغذية البريطانية، وليس منتجات تجارية بباركود.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const [proximates, inorganics, vitamins] = await readXlsxSheets(path, [
      SHEETS.proximates,
      SHEETS.inorganics,
      SHEETS.vitamins,
    ]);

    let count = 0;
    for (const row of rowsFromCofidSheets({ proximates, inorganics, vitamins })) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

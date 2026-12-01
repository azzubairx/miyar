import { readFile } from 'node:fs/promises';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';

/**
 * ANSES Ciqual 2020 (French food composition table).
 *
 * The official distribution is a ZIP of four XML tables encoded in
 * windows-1252: foods, nutrient definitions, compositions and food groups.
 * This adapter joins them by the official codes and never invents a value for
 * a missing or trace composition entry.
 */

interface XmlRecord {
  [key: string]: unknown;
}

interface CiqualFood {
  alim_code: string | number;
  alim_nom_fr?: string;
  alim_nom_eng?: string;
  alim_grp_code?: string | number;
  alim_ssgrp_code?: string | number;
}

interface CiqualConst {
  const_code: string | number;
  const_nom_fr?: string;
  const_nom_eng?: string;
}

interface CiqualCompo {
  alim_code: string | number;
  const_code: string | number;
  teneur?: string | number;
  code_confiance?: string;
  source_code?: string | number;
}

interface CiqualGroup {
  alim_grp_code?: string | number;
  alim_grp_nom_eng?: string;
  alim_grp_nom_fr?: string;
  alim_ssgrp_code?: string | number;
  alim_ssgrp_nom_eng?: string;
  alim_ssgrp_nom_fr?: string;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).replace(/\u00a0/g, ' ').trim();
  return trimmed ? trimmed : null;
}

function code(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  return raw.padStart(2, '0');
}

function parseNumber(value: unknown): number | null {
  const raw = text(value);
  if (!raw) return null;
  const normalized = raw.replace(/\s+/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function unitFromConst(name: string | null): string | null {
  if (!name) return null;
  const match = name.match(/\((kcal|kJ|mg|µg|ug|g)\s*\/\s*100\s*(?:g|ml)\)/i);
  if (!match) return null;
  return match[1] === 'ug' ? 'µg' : match[1];
}

function canonicalCode(name: string | null, unit: string | null): string {
  const lower = (name ?? '').toLowerCase();
  if (lower.includes('energy') && unit === 'kJ') return 'energy_kj';
  if (lower.includes('energy') && unit === 'kcal') return 'energy_kcal';
  if (lower.includes('protein')) return 'protein_g';
  if (lower.includes('carbohydrate')) return 'carbohydrates_g';
  if (lower.includes('sugar')) return 'sugars_total_g';
  if (lower.includes('fibre') || lower.includes('fiber')) return 'fibre_g';
  if (lower.includes('saturated') && lower.includes('fatty')) return 'fat_saturated_g';
  if (lower.includes('fat') && !lower.includes('fatty')) return 'fat_total_g';
  if (lower.includes('sodium')) return 'sodium_mg';
  if (lower.includes('salt')) return 'salt_g';
  if (lower.includes('water')) return 'water_g';
  return '';
}

function decodeXml(buffer: Buffer): string {
  return new TextDecoder('windows-1252').decode(buffer);
}

interface CiqualXmlDocument {
  TABLE?: {
    ALIM?: CiqualFood | CiqualFood[];
    CONST?: CiqualConst | CiqualConst[];
    COMPO?: CiqualCompo | CiqualCompo[];
    ALIM_GRP?: CiqualGroup | CiqualGroup[];
  };
}

function parseXml(buffer: Buffer): CiqualXmlDocument {
  const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    trimValues: true,
    maxNestedTags: 10_000,
    isArray: (name) => ['ALIM', 'CONST', 'COMPO', 'ALIM_GRP'].includes(name),
  });
  return parser.parse(decodeXml(buffer)) as CiqualXmlDocument;
}

function tagValue(block: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = block.indexOf(open);
  if (start < 0) return undefined;
  const end = block.indexOf(close, start + open.length);
  if (end < 0) return undefined;
  return block.slice(start + open.length, end);
}

/**
 * The composition table is a flat list of hundreds of thousands of small
 * records. Parsing it as one DOM is needlessly expensive, so it is scanned
 * record by record while the other three tables use the XML parser.
 */
/**
 * The food table is a flat list of thousands of tiny records. Scanning the
 * blocks is both faster and immune to parser nesting limits.
 */
function parseFoods(buffer: Buffer): CiqualFood[] {
  const xml = decodeXml(buffer);
  const records: CiqualFood[] = [];
  let cursor = 0;
  while (true) {
    const start = xml.indexOf('<ALIM>', cursor);
    if (start < 0) break;
    const end = xml.indexOf('</ALIM>', start);
    if (end < 0) break;
    const block = xml.slice(start, end);
    records.push({
      alim_code: tagValue(block, 'alim_code') ?? '',
      alim_nom_fr: tagValue(block, 'alim_nom_fr'),
      alim_nom_eng: tagValue(block, 'alim_nom_eng'),
      alim_grp_code: tagValue(block, 'alim_grp_code'),
      alim_ssgrp_code: tagValue(block, 'alim_ssgrp_code'),
    });
    cursor = end + '</ALIM>'.length;
  }
  return records;
}

function parseCompositions(buffer: Buffer): CiqualCompo[] {
  const xml = decodeXml(buffer);
  const records: CiqualCompo[] = [];
  let cursor = 0;
  while (true) {
    const start = xml.indexOf('<COMPO>', cursor);
    if (start < 0) break;
    const end = xml.indexOf('</COMPO>', start);
    if (end < 0) break;
    const block = xml.slice(start, end);
    records.push({
      alim_code: tagValue(block, 'alim_code') ?? '',
      const_code: tagValue(block, 'const_code') ?? '',
      teneur: tagValue(block, 'teneur'),
      code_confiance: tagValue(block, 'code_confiance'),
      source_code: tagValue(block, 'source_code'),
    });
    cursor = end + '</COMPO>'.length;
  }
  return records;
}

export interface CiqualTables {
  foods: CiqualFood[];
  constants: CiqualConst[];
  compositions: CiqualCompo[];
  groups: CiqualGroup[];
}

/** Pure mapping, exported for tests. */
export function rowsFromCiqualTables(tables: CiqualTables): ImportRow[] {
  const groupNames = new Map<string, string>();
  const subGroupNames = new Map<string, string>();
  for (const group of tables.groups) {
    const groupCode = code(group.alim_grp_code);
    if (groupCode) {
      groupNames.set(
        groupCode,
        text(group.alim_grp_nom_eng) ?? text(group.alim_grp_nom_fr) ?? groupCode,
      );
    }
    const subCode = code(group.alim_ssgrp_code);
    if (subCode && subCode !== '00') {
      subGroupNames.set(
        subCode,
        text(group.alim_ssgrp_nom_eng) ?? text(group.alim_ssgrp_nom_fr) ?? subCode,
      );
    }
  }

  const constants = new Map<string, { name: string; unit: string; canonical: string }>();
  for (const constant of tables.constants) {
    const constCode = text(constant.const_code);
    if (!constCode) continue;
    const nameEn = text(constant.const_nom_eng);
    const nameFr = text(constant.const_nom_fr);
    const unit = unitFromConst(nameEn) ?? unitFromConst(nameFr);
    if (!unit) continue;
    constants.set(constCode, {
      name: nameEn ?? nameFr ?? constCode,
      unit,
      canonical: canonicalCode(nameEn ?? nameFr, unit),
    });
  }

  const byFood = new Map<string, CiqualCompo[]>();
  for (const composition of tables.compositions) {
    const foodCode = text(composition.alim_code);
    if (!foodCode) continue;
    const list = byFood.get(foodCode) ?? [];
    list.push(composition);
    byFood.set(foodCode, list);
  }

  return tables.foods.map((food) => {
    const foodCode = text(food.alim_code) ?? '';
    const nutrients = (byFood.get(foodCode) ?? [])
      .map((composition) => {
        const constCode = text(composition.const_code);
        if (!constCode) return null;
        const definition = constants.get(constCode);
        if (!definition) return null;
        const raw = text(composition.teneur);
        return {
          code: definition.canonical || `ciqual_${constCode}`,
          name: definition.name,
          amount: parseNumber(composition.teneur),
          unit: definition.unit,
          basis: '100g' as const,
          servingSize: null,
          raw,
          confidence: text(composition.code_confiance),
          sourceCode: text(composition.source_code),
        };
      })
      .filter((nutrient): nutrient is NonNullable<typeof nutrient> => nutrient !== null)
      .sort((left, right) => left.code.localeCompare(right.code));

    const groupCode = code(food.alim_grp_code);
    const subCode = code(food.alim_ssgrp_code);

    return {
      entityType: 'food_product',
      sourceRecordId: `ciqual:${foodCode}`,
      payload: {
        barcode: null,
        name: text(food.alim_nom_eng) ?? text(food.alim_nom_fr) ?? foodCode,
        brand: null,
        category: groupCode ? (groupNames.get(groupCode) ?? groupCode) : null,
        quantity: null,
        countries: ['FR'],
        ingredientsText: null,
        nutritionText: null,
        nutrients,
        metadata: {
          source: 'anses-ciqual',
          ciqual_code: foodCode,
          name_fr: text(food.alim_nom_fr),
          group_code: groupCode,
          group: groupCode ? (groupNames.get(groupCode) ?? null) : null,
          subgroup_code: subCode,
          subgroup: subCode ? (subGroupNames.get(subCode) ?? null) : null,
        },
      },
    };
  });
}

function findEntry(zip: AdmZip, pattern: RegExp): Buffer {
  const entry = zip
    .getEntries()
    .find((candidate) => pattern.test(candidate.entryName.toLowerCase()));
  if (!entry) throw new Error(`لم يُعثر على ملف مطابق لـ ${pattern} داخل أرشيف Ciqual.`);
  return entry.getData();
}

export const ansesCiqualXml: SourceAdapter = {
  key: 'anses-ciqual-xml',
  entityType: 'food_product',
  extensions: ['.zip'],
  limitations: [
    'يقرأ أرشيف Ciqual الرسمي (ZIP/XML) فقط؛ لا يقرأ Excel.',
    'القيم الغائبة أو `<` أو `traces` تبقى بلا قيمة رقمية.',
    'لا يحوّل الصوديوم إلى ملح ولا العكس.',
    'البيانات فرنسية لتركيبة الأغذية، وليست منتجات تجارية بباركود.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const zip = new AdmZip(await readFile(path));
    const foods = parseFoods(findEntry(zip, /^alim_\d/));
    const constantsXml = parseXml(findEntry(zip, /^const_/));
    const groupsXml = parseXml(findEntry(zip, /^alim_grp_/));

    const tables: CiqualTables = {
      foods,
      constants: asArray(constantsXml.TABLE?.CONST as CiqualConst | CiqualConst[] | undefined),
      compositions: parseCompositions(findEntry(zip, /^compo_/)),
      groups: asArray(
        groupsXml.TABLE?.ALIM_GRP as CiqualGroup | CiqualGroup[] | undefined,
      ),
    };

    let count = 0;
    for (const row of rowsFromCiqualTables(tables)) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

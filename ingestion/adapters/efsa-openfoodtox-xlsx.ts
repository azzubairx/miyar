import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readXlsxSheets, textCell, numberCell, type CellValue, type Matrix } from './lib/xlsx';

/**
 * EFSA OpenFoodTox 3.0. The official Zenodo release is a multi-sheet IUCLID
 * export. This adapter reads substance identity (SUB/REF_SUB) and human-health
 * reference values (FLEX_SUM.ToxRefValues), preserving the original range and
 * qualifiers in metadata.
 *
 * Licence note: the Zenodo record is CC BY-ND 4.0. Commercial reuse is allowed,
 * but derivative works are restricted; production import therefore requires a
 * legal decision. The adapter is used for staging/audit only.
 */

const SOURCE_URL = 'https://doi.org/10.5281/zenodo.19388272';

function columnIndex(headers: string[], suffix: string): number {
  return headers.findIndex((header) => header.endsWith(suffix));
}

function headerRow(matrix: Matrix): string[] {
  return (matrix[0] ?? []).map((value) => textCell(value) ?? '');
}

function cell(row: Matrix[number], index: number): CellValue | undefined {
  if (index < 0) return null;
  return row[index] ?? null;
}

interface Substance {
  name: string;
  cas: string | null;
}

export interface OpenFoodToxTables {
  sub: Matrix;
  refSub: Matrix;
  toxRef: Matrix;
}

function buildSubstances(tables: OpenFoodToxTables): Map<string, Substance> {
  const substances = new Map<string, Substance>();

  const refHeaders = headerRow(tables.refSub);
  const refUuid = columnIndex(refHeaders, 'Document UUID');
  const refCas = columnIndex(refHeaders, 'Inventory.CASNumber');
  const refName = columnIndex(refHeaders, 'IupacName');
  for (const row of tables.refSub.slice(1)) {
    const uuid = textCell(cell(row, refUuid));
    const name = textCell(cell(row, refName));
    if (!uuid || !name) continue;
    substances.set(uuid, { name, cas: textCell(cell(row, refCas)) });
  }

  const subHeaders = headerRow(tables.sub);
  const subUuid = columnIndex(subHeaders, 'Document UUID');
  const subName = columnIndex(subHeaders, 'ChemicalName');
  const subParent = columnIndex(subHeaders, 'Parent UUID');
  const subRef = columnIndex(subHeaders, 'ReferenceSubstance.ReferenceSubstance');
  for (const row of tables.sub.slice(1)) {
    const uuid = textCell(cell(row, subUuid));
    const name = textCell(cell(row, subName));
    if (!uuid || !name) continue;
    const parent = textCell(cell(row, subRef)) ?? textCell(cell(row, subParent));
    const parentSubstance = parent ? substances.get(parent) : undefined;
    substances.set(uuid, { name, cas: parentSubstance?.cas ?? null });
  }

  return substances;
}

function pickValue(
  row: Matrix[number],
  lower: number,
  upper: number,
): { value: number | null; lowerValue: number | null; upperValue: number | null } {
  return {
    value: numberCell(cell(row, upper)) ?? numberCell(cell(row, lower)),
    lowerValue: numberCell(cell(row, lower)),
    upperValue: numberCell(cell(row, upper)),
  };
}

/** Pure mapping, exported for tests. */
export function rowsFromOpenFoodTox(tables: OpenFoodToxTables): ImportRow[] {
  const substances = buildSubstances(tables);
  const headers = headerRow(tables.toxRef);
  const parent = columnIndex(headers, 'Parent UUID');
  const uuid = columnIndex(headers, 'Document UUID');

  const adiLower = columnIndex(headers, 'AcceptableDailyIntake.Adi.lowerValue');
  const adiUpper = columnIndex(headers, 'AcceptableDailyIntake.Adi.upperValue');
  const adiUnit = columnIndex(headers, 'AcceptableDailyIntake.Adi.Unit');
  const adiBody = columnIndex(headers, 'AcceptableDailyIntake.AssessmentBody');
  const adiCritical = columnIndex(headers, 'AcceptableDailyIntake.CriticalEndpoint');
  const adiNoAllocated = columnIndex(headers, 'AcceptableDailyIntake.NoAllocated');
  const adiPopulation = columnIndex(headers, 'AcceptableDailyIntake.Population');

  const aoelValue = columnIndex(headers, 'AcceptableOperatorExposureLevel.Aoel.Value');
  const aoelUnit = columnIndex(headers, 'AcceptableOperatorExposureLevel.Aoel.Unit');
  const aoelCritical = columnIndex(headers, 'AcceptableOperatorExposureLevel.CriticalEndpoint');

  const arfdLower = columnIndex(headers, 'AcuteReferenceDose.Arfd.lowerValue');
  const arfdUpper = columnIndex(headers, 'AcuteReferenceDose.Arfd.upperValue');
  const arfdUnit = columnIndex(headers, 'AcuteReferenceDose.Arfd.Unit');
  const arfdCritical = columnIndex(headers, 'AcuteReferenceDose.CriticalEndpoint');

  const otherLower = columnIndex(headers, 'OtherReferenceValues.RefValue.lowerValue');
  const otherUpper = columnIndex(headers, 'OtherReferenceValues.RefValue.upperValue');
  const otherUnit = columnIndex(headers, 'OtherReferenceValues.RefValue.Unit');
  const otherCritical = columnIndex(headers, 'OtherReferenceValues.CriticalEndpoint');

  const rows: ImportRow[] = [];

  for (const row of tables.toxRef.slice(1)) {
    const parentUuid = textCell(cell(row, parent));
    const substance = parentUuid ? substances.get(parentUuid) : undefined;
    if (!substance) continue;
    const recordUuid = textCell(cell(row, uuid)) ?? `${parentUuid}:${rows.length}`;
    const sourceDocumentExternalId = `OpenFoodTox:${recordUuid}`;
    const sourceDocumentTitle = `OpenFoodTox 3.0 — ${substance.name}`;

    const candidates: Array<{
      endpointType: string;
      value: number | null;
      unit: string | null;
      criticalEndpoint: string | null;
      metadata: Record<string, unknown>;
    }> = [];

    if (!textCell(cell(row, adiNoAllocated)) || textCell(cell(row, adiNoAllocated)) === 'false') {
      const adi = pickValue(row, adiLower, adiUpper);
      candidates.push({
        endpointType: 'adi',
        value: adi.value,
        unit: textCell(cell(row, adiUnit)),
        criticalEndpoint: textCell(cell(row, adiCritical)),
        metadata: {
          range: { lower: adi.lowerValue, upper: adi.upperValue },
          assessment_body: textCell(cell(row, adiBody)),
          population: textCell(cell(row, adiPopulation)),
        },
      });
    }

    candidates.push({
      endpointType: 'aoel',
      value: numberCell(cell(row, aoelValue)),
      unit: textCell(cell(row, aoelUnit)),
      criticalEndpoint: textCell(cell(row, aoelCritical)),
      metadata: {},
    });

    const arfd = pickValue(row, arfdLower, arfdUpper);
    candidates.push({
      endpointType: 'arfd',
      value: arfd.value,
      unit: textCell(cell(row, arfdUnit)),
      criticalEndpoint: textCell(cell(row, arfdCritical)),
      metadata: { range: { lower: arfd.lowerValue, upper: arfd.upperValue } },
    });

    const other = pickValue(row, otherLower, otherUpper);
    candidates.push({
      endpointType: 'other_reference_value',
      value: other.value,
      unit: textCell(cell(row, otherUnit)),
      criticalEndpoint: textCell(cell(row, otherCritical)),
      metadata: { range: { lower: other.lowerValue, upper: other.upperValue } },
    });

    for (const candidate of candidates) {
      if (candidate.value === null || !candidate.unit) continue;
      rows.push({
        entityType: 'toxicological_endpoint',
        sourceRecordId: `${sourceDocumentExternalId}:${candidate.endpointType}`,
        payload: {
          substanceName: substance.name,
          cas: substance.cas,
          endpointType: candidate.endpointType,
          value: candidate.value,
          unit: candidate.unit,
          referencePoint: candidate.criticalEndpoint,
          adi: candidate.endpointType === 'adi' ? candidate.value : null,
          tolerableIntake: null,
          sourceDocumentExternalId,
          sourceDocumentTitle,
          sourceDocumentUrl: SOURCE_URL,
          verificationState: 'unverified',
          metadata: {
            source: 'efsa-openfoodtox',
            record_uuid: recordUuid,
            critical_endpoint: candidate.criticalEndpoint,
            ...candidate.metadata,
            note: 'القيمة كما وردت في OpenFoodTox؛ النطاق محفوظ في metadata.',
          },
        },
      });
    }
  }

  return rows;
}

export const efsaOpenFoodToxXlsx: SourceAdapter = {
  key: 'efsa-openfoodtox-xlsx',
  entityType: 'toxicological_endpoint',
  extensions: ['.xlsx'],
  limitations: [
    'يقرأ ملف Zenodo الرسمي متعدد الأوراق؛ لا يزحف إلى واجهة Power BI.',
    'يحفظ النطاق والشروط الأصلية ولا يحوّل النطاق إلى قيمة واحدة صامتة.',
    'ترخيص CC BY-ND 4.0 يقيّد الأعمال المشتقة؛ الإنتاج يحتاج قرارًا قانونيًا.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    const [sub, refSub, toxRef] = await readXlsxSheets(path, [
      'SUB',
      'REF_SUB',
      'FLEX_SUM.ToxRefValues',
    ]);
    let count = 0;
    for (const row of rowsFromOpenFoodTox({ sub, refSub, toxRef })) {
      if (options.maxRows && count >= options.maxRows) return;
      count += 1;
      yield row;
    }
  },
};

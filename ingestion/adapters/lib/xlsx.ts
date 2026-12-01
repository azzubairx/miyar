import { createRequire } from 'node:module';
import type ExcelJS from 'exceljs';

/**
 * Loading ExcelJS through `createRequire` avoids tsx transforming its large
 * CommonJS bundle, which makes official workbooks parse in seconds instead of
 * minutes.
 */
const require = createRequire(import.meta.url);
const ExcelJSModule = require('exceljs') as typeof ExcelJS;

export type CellValue = string | number | boolean | null;
export type Matrix = CellValue[][];

function cellText(value: ExcelJS.CellValue): CellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join('');
    }
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('result' in value) return cellText(value.result as ExcelJS.CellValue);
    if ('formula' in value) return null;
    if ('error' in value) return null;
  }
  return String(value);
}

function matrixFromSheet(sheet: ExcelJS.Worksheet): Matrix {
  const matrix: Matrix = [];
  // ExcelJS computes rowCount/columnCount lazily; reading them inside the
  // cell loops turns a linear scan into minutes of repeated work.
  const rowCount = sheet.rowCount;
  const columnCount = sheet.columnCount;
  for (let rowNumber = 1; rowNumber <= rowCount; rowNumber += 1) {
    // `row.values` is one 1-indexed read per row and avoids millions of
    // getCell calls on large official workbooks.
    const values = sheet.getRow(rowNumber).values as ExcelJS.CellValue[];
    const row: CellValue[] = [];
    for (let column = 1; column <= columnCount; column += 1) {
      row.push(cellText(values[column]));
    }
    while (row.length > 0 && row[row.length - 1] === null) row.pop();
    matrix.push(row);
  }
  return matrix;
}

/**
 * Reads several worksheets from one workbook with a single file parse. The
 * official datasets frequently split one table across sheets.
 */
export async function readXlsxSheets(path: string, sheetNames: string[]): Promise<Matrix[]> {
  const workbook = new ExcelJSModule.Workbook();
  await workbook.xlsx.readFile(path);
  return sheetNames.map((sheetName) => {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) {
      throw new Error(`ورقة «${sheetName}» غير موجودة في ${path}.`);
    }
    return matrixFromSheet(sheet);
  });
}

/**
 * Reads one worksheet as a dense matrix. Empty trailing cells are trimmed so
 * callers can reason about the actual header width.
 */
export async function readXlsxMatrix(path: string, sheetName: string): Promise<Matrix> {
  const [matrix] = await readXlsxSheets(path, [sheetName]);
  return matrix;
}

export function textCell(value: CellValue | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).replace(/\u00a0/g, ' ').trim();
  return trimmed ? trimmed : null;
}

export function numberCell(value: CellValue | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const normalized = String(value).replace(/\s+/g, '').replace(',', '.');
  // A "<x" value is a detection limit, not a measurement; keep it textual.
  if (normalized.startsWith('<') || normalized.startsWith('>')) return null;
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

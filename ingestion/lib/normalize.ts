import { createHash } from 'node:crypto';

const ARABIC_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;

/**
 * Normalization used for matching only. Display values keep their original
 * spelling and are stored separately.
 */
export function normalizeName(value: string): string {
  return value
    .normalize('NFKC')
    .replace(ARABIC_DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function normalizeIdentifierValue(
  scheme: string,
  value: string,
): string {
  const compact = value.normalize('NFKC').trim();
  switch (scheme) {
    case 'cas':
      return compact.replace(/\s+/g, '').replace(/[^0-9-]/g, '');
    case 'ec':
      return compact.replace(/\s+/g, '').replace(/[^0-9-]/g, '');
    case 'e_number': {
      const digits = compact.replace(/^E[\s-]*/i, '').replace(/\D/g, '');
      return digits ? `E${digits}` : '';
    }
    case 'ins':
      return compact.replace(/^INS[\s-]*/i, '').replace(/\D/g, '');
    case 'pubchem_cid':
      return compact.replace(/\D/g, '');
    case 'inchikey':
      return compact.toUpperCase();
    case 'inci':
      return normalizeName(compact).toUpperCase();
    default:
      return compact;
  }
}

export function isCasNumber(value: string): boolean {
  const match = /^(\d{2,7})-(\d{2})-(\d)$/.exec(value);
  if (!match) return false;
  const digits = `${match[1]}${match[2]}`;
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    sum += Number(digits[digits.length - 1 - index]) * (index + 1);
  }
  return sum % 10 === Number(match[3]);
}

export function isEcNumber(value: string): boolean {
  return /^\d{3}-\d{3}-\d$/.test(value);
}

export function gs1CheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  for (let index = 0; index < digitsWithoutCheck.length; index += 1) {
    const digit = Number(digitsWithoutCheck[digitsWithoutCheck.length - 1 - index]);
    sum += digit * (index % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Barcodes are identifiers, not numbers: leading zeros must survive.
 */
export function canonicalBarcode(value: string): string | null {
  const digits = value
    .normalize('NFKC')
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  const check = gs1CheckDigit(digits.slice(0, -1));
  if (check !== Number(digits[digits.length - 1])) return null;
  return digits;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)]),
    );
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function hashRecord(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function fileSha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

import type { ImportRow, ValidationIssue } from '../types';
import { canonicalBarcode } from './normalize';

export interface RowValidation {
  valid: boolean;
  issues: ValidationIssue[];
  warnings: ValidationIssue[];
  /** Normalized payload ready for staging. */
  payload: Record<string, unknown>;
}

const VERIFICATION_STATES = [
  'unverified',
  'machine_checked',
  'manually_verified',
  'disputed',
  'deprecated',
] as const;

function issue(field: string, message: string): ValidationIssue {
  return { field, message };
}

/** The curated payload must stay a JSON object; it is exported verbatim. */
function ensureMetadata(payload: Record<string, unknown>): void {
  const value = payload.metadata;
  if (value === undefined || value === null) {
    payload.metadata = {};
  } else if (typeof value !== 'object' || Array.isArray(value)) {
    payload.metadata = {};
  }
}

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value.trim() : '';
}

function optionalText(payload: Record<string, unknown>, key: string): string | null {
  const value = text(payload, key);
  return value ? value : null;
}

export function validateRow(row: ImportRow): RowValidation {
  const issues: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const payload: Record<string, unknown> = { ...row.payload };

  const oneOf = (key: string, allowed: readonly string[]) => {
    const value = text(payload, key);
    if (value && !allowed.includes(value)) {
      issues.push(issue(key, `قيمة غير مسموحة لـ ${key}: ${value}`));
    }
  };

  if (!row.sourceRecordId || !row.sourceRecordId.trim()) {
    issues.push(issue('sourceRecordId', 'معرّف السجل في المصدر مطلوب.'));
  }

  switch (row.entityType) {
    case 'food_product':
    case 'cosmetic_product': {
      const name = text(payload, 'name');
      if (!name) issues.push(issue('name', 'اسم المنتج مطلوب.'));
      payload.name = name;
      payload.brand = optionalText(payload, 'brand');
      payload.category = optionalText(payload, 'category');
      payload.quantity = optionalText(payload, 'quantity');

      const rawBarcode = text(payload, 'barcode');
      if (rawBarcode) {
        const canonical = canonicalBarcode(rawBarcode);
        if (canonical) {
          payload.barcode = canonical;
        } else {
          payload.barcode = rawBarcode.replace(/\s+/g, '');
          warnings.push(
            issue(
              'barcode',
              `الباركود «${rawBarcode}» لا يطابق صيغة GS1 المعروفة؛ حُفظ كما هو دون تحقق.`,
            ),
          );
        }
      } else {
        payload.barcode = null;
      }

      if (!Array.isArray(payload.nutrients)) payload.nutrients = [];
      break;
    }
    case 'cosmetic_ingredient': {
      const inciName = text(payload, 'inciName');
      if (!inciName) issues.push(issue('inciName', 'اسم INCI مطلوب.'));
      payload.inciName = inciName;
      if (!Array.isArray(payload.functions)) payload.functions = [];
      if (!Array.isArray(payload.synonyms)) payload.synonyms = [];
      ensureMetadata(payload);
      oneOf('verificationState', VERIFICATION_STATES);
      break;
    }
    case 'food_additive': {
      const canonicalName = text(payload, 'canonicalName');
      if (!canonicalName) issues.push(issue('canonicalName', 'اسم المادة مطلوب.'));
      payload.canonicalName = canonicalName;
      if (!Array.isArray(payload.functionalClasses)) payload.functionalClasses = [];
      if (!Array.isArray(payload.synonyms)) payload.synonyms = [];
      ensureMetadata(payload);
      oneOf('verificationState', VERIFICATION_STATES);
      break;
    }
    case 'reference': {
      for (const field of ['referenceId', 'authority']) {
        if (!text(payload, field)) issues.push(issue(field, `الحقل ${field} مطلوب.`));
      }
      ensureMetadata(payload);
      oneOf('verificationState', VERIFICATION_STATES);
      break;
    }
    case 'toxicological_endpoint': {
      for (const field of ['endpointType', 'sourceDocumentExternalId']) {
        if (!text(payload, field)) issues.push(issue(field, `الحقل ${field} مطلوب.`));
      }
      if (!text(payload, 'substanceId') && !text(payload, 'substanceName')) {
        issues.push(issue('substance', 'يجب تحديد المادة (substanceId أو substanceName).'));
      }
      const value = payload.value;
      if (value != null && (typeof value !== 'number' || value < 0)) {
        issues.push(issue('value', 'قيمة النقطة يجب أن تكون رقمًا غير سالب أو فارغة.'));
      }
      ensureMetadata(payload);
      oneOf('verificationState', VERIFICATION_STATES);
      break;
    }
    case 'regulatory_limit': {
      for (const field of ['jurisdiction', 'context', 'limitKind', 'legalStatus', 'sourceDocumentExternalId']) {
        if (!text(payload, field)) issues.push(issue(field, `الحقل ${field} مطلوب.`));
      }
      if (!text(payload, 'substanceId') && !text(payload, 'substanceName')) {
        issues.push(issue('substance', 'يجب تحديد المادة (substanceId أو substanceName).'));
      }
      oneOf('context', ['food_additive', 'cosmetic', 'contaminant', 'other']);
      oneOf('limitKind', ['prohibition', 'max_concentration', 'max_level', 'condition', 'labelling', 'other']);
      oneOf('legalStatus', ['prohibited', 'restricted', 'permitted', 'conditional', 'not_listed']);
      oneOf('exposureRoute', ['oral', 'leave_on', 'rinse_off', 'inhalation', 'other']);
      const maxValue = payload.maxValue;
      if (maxValue != null && (typeof maxValue !== 'number' || maxValue < 0)) {
        issues.push(issue('maxValue', 'الحد الأقصى يجب أن يكون رقمًا غير سالب أو فارغًا.'));
      }
      break;
    }
    case 'scientific_assessment': {
      for (const field of ['body', 'title', 'sourceDocumentExternalId']) {
        if (!text(payload, field)) issues.push(issue(field, `الحقل ${field} مطلوب.`));
      }
      if (!text(payload, 'substanceId') && !text(payload, 'substanceName')) {
        issues.push(issue('substance', 'يجب تحديد المادة (substanceId أو substanceName).'));
      }
      break;
    }
    default:
      issues.push(issue('entityType', `نوع كيان غير مدعوم: ${row.entityType}`));
  }

  return { valid: issues.length === 0, issues, warnings, payload };
}

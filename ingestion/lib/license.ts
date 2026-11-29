import type { SourceDefinition } from '../types';

export type ImportMode = 'production' | 'staging';

export interface LicenseDecision {
  allowed: boolean;
  mode: ImportMode;
  reason: string;
}

/**
 * A licence gate, not legal advice. Production imports require a maintainer to
 * mark the source `verified`. Sources under review may only be staged for
 * inspection, and restricted/unknown sources are refused entirely.
 */
export function decideImport(source: SourceDefinition): LicenseDecision {
  const { status } = source.license;
  if (status === 'verified') {
    return {
      allowed: true,
      mode: 'production',
      reason: `ترخيص موثّق: ${source.license.name ?? 'غير مسمى'}.`,
    };
  }
  if (status === 'needs_review') {
    return {
      allowed: true,
      mode: 'staging',
      reason:
        'الترخيص قيد المراجعة. يُسمح بالتحميل إلى منطقة staging فقط، ولا تُكتب أي سجلات في جداول الإنتاج.',
    };
  }
  if (status === 'restricted') {
    return {
      allowed: false,
      mode: 'staging',
      reason: 'الترخيص يمنع إعادة الاستخدام أو يتطلب إذنًا صريحًا. لا يُسمح بالاستيراد.',
    };
  }
  return {
    allowed: false,
    mode: 'staging',
    reason: 'حالة الترخيص غير معروفة. لا يُسمح بالاستيراد قبل التحقق منها.',
  };
}

export function requiresAttribution(source: SourceDefinition): boolean {
  return source.license.attribution_required !== false;
}

export function hasShareAlike(source: SourceDefinition): boolean {
  return source.license.share_alike === true;
}

export function attributionLine(source: SourceDefinition): string {
  return `${source.name} — ${source.organization} — ${source.homepage}`;
}

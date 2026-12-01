import type { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import { createPool, describeError, readQuality, type QualitySnapshot } from './db';

const OVERVIEW_LABELS: Record<string, string> = {
  food_products: 'منتجات غذائية',
  cosmetic_products: 'منتجات تجميلية',
  food_ingredient_records: 'سجلات مكونات غذائية (ملصقات)',
  food_additive_records: 'سجلات إضافات غذائية',
  cosmetic_ingredient_records: 'سجلات مكونات تجميلية',
  chemical_substances: 'مواد كيميائية',
  synonyms: 'أسماء مرادفة',
  regulatory_records: 'سجلات تنظيمية',
  scientific_assessments: 'تقييمات علمية',
  verified_sources: 'مصادر موثّقة الترخيص',
  registered_sources: 'مصادر مسجّلة',
  records_with_verified_source: 'سجلات مرتبطة بمصدر موثّق',
  records_awaiting_verification: 'سجلات تنتظر التحقق',
  duplicate_records: 'سجلات مكررة محتملة',
  substances_missing_identifiers: 'مواد بلا معرّفات',
  stale_records: 'سجلات قديمة تحتاج مراجعة',
};

function cell(value: unknown): string {
  if (value == null) return '—';
  return String(value).replace(/\|/g, '\\|');
}

function timestamp(value: unknown): string {
  if (value == null || value === '') return '—';
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? cell(value) : date.toISOString();
}

export function qualityToMarkdown(snapshot: QualitySnapshot): string {
  const lines: string[] = [];
  lines.push('# تقرير جودة قاعدة البيانات');
  lines.push('');
  lines.push(`تاريخ التوليد: ${snapshot.generatedAt}`);
  lines.push('');
  lines.push('> كل رقم أدناه مقروء من الجداول نفسها. قاعدة فارغة تُظهر أصفارًا، ولا يعني ذلك أن مصدرًا استُورد.');
  lines.push('');
  lines.push('## نظرة عامة');
  lines.push('');
  lines.push('| المقياس | القيمة |');
  lines.push('| --- | ---: |');
  for (const [key, value] of Object.entries(snapshot.overview)) {
    lines.push(`| ${cell(OVERVIEW_LABELS[key] ?? key)} | ${cell(value)} |`);
  }
  lines.push('');
  lines.push('## الجودة حسب المصدر');
  lines.push('');
  lines.push('| المصدر | الترخيص | المستورد | آخر استيراد | النسخة الحالية | النسخ | نجح | فشل |');
  lines.push('| --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const row of snapshot.bySource) {
    lines.push(
      `| ${cell(row.name)} | ${cell(row.license_status)} | ${cell(row.adapter)} | ${timestamp(
        row.last_import_at,
      )} | ${cell(row.latest_version)} | ${cell(row.version_count)} | ${cell(
        row.completed_imports,
      )} | ${cell(row.failed_imports)} |`,
    );
  }
  lines.push('');
  lines.push('## قراءة التقرير');
  lines.push('');
  lines.push('- «سجلات تنتظر التحقق» تشمل كل ما لم يُراجَع يدويًا، وليس خطأً بحد ذاته.');
  lines.push('- «سجلات مكررة محتملة» إشارة لمراجعة، وليست حكمًا بالتكرار.');
  lines.push('- المصادر ذات الترخيص `needs_review` أو `restricted` لا تظهر في جداول الإنتاج.');
  return `${lines.join('\n')}\n`;
}

export async function buildQualityReport(pool: Pool): Promise<QualitySnapshot> {
  return readQuality(pool);
}

async function main(): Promise<void> {
  const asJson = process.argv.includes('--json');
  const pool = createPool();
  try {
    const snapshot = await readQuality(pool);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    } else {
      process.stdout.write(qualityToMarkdown(snapshot));
    }
  } catch (error) {
    process.stderr.write(
      `تعذّر قراءة تقرير الجودة: ${describeError(error)}\n`,
    );
    process.stderr.write('تحقق من DATABASE_URL ومن تنفيذ ترحيل المخطط أولًا.\n');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

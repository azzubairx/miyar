import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { adapterKeys } from './adapters';
import { ImportRefusedError, loadRegistry, runImport } from './pipeline';
import { createPool, describeError, readQuality } from './db';
import { qualityToMarkdown } from './quality-report';
import { migrate } from './migrate';

const HELP = `مِعيار — استيراد البيانات العلمية

الاستخدام:
  npm run ingest -- sources [--json]
  npm run ingest -- ingest --source <key> --file <path> --version <label> [خيارات]
  npm run ingest -- quality [--json]
  npm run ingest -- migrate

خيارات الاستيراد:
  --source <key>       مفتاح المصدر من ingestion/sources.json
  --file <path>        الملف الأصلي المحفوظ (لا يُعدَّل)
  --version <label>    إصدار مجموعة البيانات، مثل 2026-11
  --staging-only       تحميل إلى staging فقط حتى لو كان الترخيص موثّقًا
  --dry-run            تحليل وتحقق دون أي كتابة في قاعدة البيانات
  --force              إعادة استيراد نسخة سبق استيرادها بنفس البصمة
  --max-rows <n>       حد أقصى للسجلات المقروءة (اختبار سريع)
  --json               إخراج الملخص بصيغة JSON

متغيرات البيئة:
  DATABASE_URL         سلسلة اتصال PostgreSQL
`;

function line(label: string, value: unknown): string {
  return `${label}: ${value ?? '—'}`;
}

async function listSources(asJson: boolean): Promise<void> {
  const registry = await loadRegistry();
  const implemented = new Set(adapterKeys());
  const rows = registry.sources.map((source) => ({
    key: source.key,
    name: source.name,
    organization: source.organization,
    license: source.license.status,
    adapter: source.adapter,
    implemented: implemented.has(source.adapter),
  }));
  if (asJson) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${line('المصادر المسجّلة', rows.length)}\n\n`);
  for (const row of rows) {
    process.stdout.write(
      `${row.implemented ? '✓' : '·'} ${row.key} — ${row.name}\n` +
        `  الترخيص: ${row.license} | المستورد: ${row.adapter}${row.implemented ? '' : ' (غير منفّذ)'}\n`,
    );
  }
}

async function ingest(values: Record<string, unknown>): Promise<number> {
  const sourceKey = values.source as string | undefined;
  const filePath = values.file as string | undefined;
  const versionLabel = values.version as string | undefined;
  if (!sourceKey || !filePath || !versionLabel) {
    process.stderr.write('المطلوب: --source و--file و--version\n');
    return 2;
  }

  const maxRowsRaw = values['max-rows'] as string | undefined;
  const maxRows = maxRowsRaw ? Number(maxRowsRaw) : undefined;
  if (maxRowsRaw && (!Number.isFinite(maxRows) || (maxRows as number) <= 0)) {
    process.stderr.write('--max-rows يجب أن يكون عددًا موجبًا.\n');
    return 2;
  }

  const summary = await runImport({
    sourceKey,
    filePath,
    versionLabel,
    stagingOnly: values['staging-only'] === true,
    dryRun: values['dry-run'] === true,
    force: values.force === true,
    maxRows,
  });

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`المصدر: ${summary.sourceKey}\n`);
  process.stdout.write(`الإصدار: ${summary.versionLabel}\n`);
  process.stdout.write(`وضع الترخيص: ${summary.licenseMode} — ${summary.licenseReason}\n`);
  process.stdout.write(line('السجلات المقروءة', summary.recordsRead) + '\n');
  process.stdout.write(line('السجلات المرحّلة إلى staging', summary.recordsStaged) + '\n');
  process.stdout.write(line('السجلات المستوردة', summary.recordsImported) + '\n');
  process.stdout.write(line('السجلات المرفوضة', summary.recordsRejected) + '\n');
  process.stdout.write(line('مكررة داخل الدفعة', summary.duplicates) + '\n');
  process.stdout.write(line('دون تغيير', summary.unchanged) + '\n');
  process.stdout.write(line('محفوظة دون استبدال', summary.preserved) + '\n');
  if (summary.dryRun) process.stdout.write('تشغيل تجريبي: لم تُكتب أي بيانات.\n');
  if (summary.stagingOnly && !summary.dryRun) {
    process.stdout.write('تحميل إلى staging فقط؛ لم تُكتب جداول الإنتاج.\n');
  }
  if (summary.skipped) process.stdout.write('تم تخطي النسخة: سبق استيرادها بنفس البصمة.\n');
  return 0;
}

async function quality(asJson: boolean): Promise<number> {
  const pool = createPool();
  try {
    const snapshot = await readQuality(pool);
    if (asJson) process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    else process.stdout.write(qualityToMarkdown(snapshot));
    return 0;
  } catch (error) {
    process.stderr.write(
      `تعذّر قراءة تقرير الجودة: ${describeError(error)}\n`,
    );
    return 1;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: 'string' },
      file: { type: 'string' },
      version: { type: 'string' },
      'staging-only': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      'max-rows': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const command = positionals[0] ?? 'help';
  const asJson = values.json === true;

  switch (command) {
    case 'sources':
    case 'list':
      await listSources(asJson);
      return 0;
    case 'ingest':
      return ingest(values);
    case 'quality':
      return quality(asJson);
    case 'migrate':
      await migrate();
      process.stdout.write('تم تطبيق المخطط والعروض بنجاح.\n');
      return 0;
    case 'help':
    default:
      process.stdout.write(HELP);
      return command === 'help' ? 0 : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof ImportRefusedError) {
        process.stderr.write(`رُفض الاستيراد: ${error.message}\n`);
        process.exitCode = 2;
        return;
      }
      process.stderr.write(
        `فشل الاستيراد: ${describeError(error)}\n`,
      );
      process.exitCode = 1;
    });
}

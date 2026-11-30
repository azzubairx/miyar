import { pathToFileURL } from 'node:url';
import { migrate } from '../ingestion/migrate';
import { runImport } from '../ingestion/pipeline';
import { BUNDLE_PATH, writeCuratedBundle } from './bundle-kb';

/**
 * Seeds PostgreSQL from the hand-reviewed knowledge base, then leaves the
 * rules export to `npm run rules:export`. The import goes through the same
 * licence gate, staging table and audit log as every external source.
 */
export async function seedKnowledgeBase(force = false) {
  await migrate();
  const bundle = await writeCuratedBundle();
  return runImport({
    sourceKey: 'curated-kb',
    filePath: BUNDLE_PATH,
    versionLabel: bundle.kb_version,
    force,
  });
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const summary = await seedKnowledgeBase(force);
  process.stdout.write('بُذرت قاعدة المعرفة في PostgreSQL.\n');
  process.stdout.write(`الإصدار: ${summary.versionLabel}\n`);
  process.stdout.write(`مقروء: ${summary.recordsRead} | مرحّل: ${summary.recordsStaged} | مستورد: ${summary.recordsImported}\n`);
  process.stdout.write(`مرفوض: ${summary.recordsRejected} | دون تغيير: ${summary.unchanged}\n`);
  if (summary.skipped) process.stdout.write('تم التخطي: نفس البصمة سبق استيرادها. استخدم --force لإعادة البذر.\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`فشل بذر قاعدة المعرفة: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

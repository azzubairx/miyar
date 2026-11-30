import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const readJson = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));

export const BUNDLE_PATH = resolve(root, 'data/raw/curated-kb.json');

export interface CuratedBundleFile {
  schema_version: number;
  kb_version: string;
  generated_at: string;
  references: unknown[];
  foodAdditives: unknown[];
  cosmeticIngredients: unknown[];
}

export function buildCuratedBundle(now = new Date()): CuratedBundleFile {
  const meta = readJson('src/database/meta.json');
  return {
    schema_version: 1,
    kb_version: String(meta.version),
    generated_at: now.toISOString(),
    references: readJson('src/database/references/references.json').references,
    foodAdditives: readJson('src/database/food/additives.json').foodAdditives,
    cosmeticIngredients: readJson('src/database/cosmetics/ingredients.json').cosmeticIngredients,
  };
}

export async function writeCuratedBundle(): Promise<CuratedBundleFile> {
  const bundle = buildCuratedBundle();
  await mkdir(dirname(BUNDLE_PATH), { recursive: true });
  await writeFile(BUNDLE_PATH, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  return bundle;
}

async function main(): Promise<void> {
  const bundle = await writeCuratedBundle();
  process.stdout.write(`كُتبت حزمة قاعدة المعرفة: ${BUNDLE_PATH}\n`);
  process.stdout.write(
    `المراجع: ${bundle.references.length} | الإضافات: ${bundle.foodAdditives.length} | المكونات: ${bundle.cosmeticIngredients.length}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

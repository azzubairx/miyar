import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createPool, describeError, withTransaction } from './db';

const SCHEMA_URL = new URL('../db/schema.sql', import.meta.url);
const VIEWS_URL = new URL('../db/views.sql', import.meta.url);

/**
 * Applies the schema and views in order. PostgreSQL DDL is transactional, so a
 * failed migration rolls back instead of leaving a half-created database.
 */
export async function migrate(): Promise<void> {
  const schema = await readFile(SCHEMA_URL, 'utf8');
  const views = await readFile(VIEWS_URL, 'utf8');
  const pool = createPool();
  try {
    await withTransaction(pool, async (client) => {
      await client.query(schema);
      await client.query(views);
    });
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  try {
    await migrate();
    process.stdout.write('تم تطبيق المخطط والعروض بنجاح.\n');
  } catch (error) {
    process.stderr.write(
      `فشل الترحيل: ${describeError(error)}\n`,
    );
    process.stderr.write(
      'تأكد من DATABASE_URL، ومن صلاحية إنشاء الامتدادات pgcrypto وpg_trgm.\n',
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

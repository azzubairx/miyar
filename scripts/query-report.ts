import { pathToFileURL } from 'node:url';
import { createPool, describeError } from '../ingestion/db';

/**
 * Query-performance report. Counts and timings come from PostgreSQL itself.
 *
 * `pg_stat_statements` is optional: if it is not preloaded, the report falls
 * back to `pg_stat_database`, `pg_stat_user_tables` and long-running sessions,
 * which need no extension. See docs/DATABASE-SERVER.md for enabling it.
 */

interface OverviewRow {
  size: string;
  connections: string;
  cache_hit: string;
  long_running: string;
}

interface StatementRow {
  query: string;
  calls: string;
  total_exec_ms: string;
  mean_exec_ms: string;
  rows: string;
}

interface TableRow {
  table_name: string;
  seq_scan: string;
  idx_scan: string;
  n_live_tup: string;
}

function cell(value: unknown): string {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 140);
}

async function main(): Promise<void> {
  const json = process.argv.includes('--json');
  const pool = createPool();
  try {
    const overview = await pool.query<OverviewRow>(`
      SELECT
        pg_size_pretty(pg_database_size(current_database())) AS size,
        (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS connections,
        round(
          100 * sum(blks_hit)::numeric / nullif(sum(blks_hit + blks_read), 0), 2
        )::text AS cache_hit,
        (SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database()
            AND state <> 'idle'
            AND now() - query_start > interval '30 seconds') AS long_running
      FROM pg_stat_database
      WHERE datname = current_database()
      GROUP BY datname
    `);

    const statements = await pool
      .query<StatementRow>(`
        SELECT query, calls, round(total_exec_time::numeric, 2)::text AS total_exec_ms,
               round(mean_exec_time::numeric, 2)::text AS mean_exec_ms,
               rows
        FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        ORDER BY total_exec_time DESC
        LIMIT 20
      `)
      .catch(() => null);

    const tables = await pool.query<TableRow>(`
      SELECT relname AS table_name, seq_scan, idx_scan, n_live_tup
      FROM pg_stat_user_tables
      ORDER BY seq_scan DESC, n_live_tup DESC
      LIMIT 15
    `);

    const payload = {
      generatedAt: new Date().toISOString(),
      overview: overview.rows[0] ?? null,
      pgStatStatements: statements ? statements.rows : null,
      tables: tables.rows,
    };

    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return;
    }

    const lines: string[] = [];
    lines.push('# تقرير أداء الاستعلامات');
    lines.push('');
    lines.push(`تاريخ التوليد: ${payload.generatedAt}`);
    lines.push('');
    if (payload.overview) {
      lines.push('| المقياس | القيمة |');
      lines.push('| --- | ---: |');
      lines.push(`| حجم قاعدة البيانات | ${cell(payload.overview.size)} |`);
      lines.push(`| الاتصالات | ${cell(payload.overview.connections)} |`);
      lines.push(`| نسبة إصابة الذاكرة المؤقتة | ${cell(payload.overview.cache_hit)}% |`);
      lines.push(`| استعلامات تعمل أكثر من 30 ثانية | ${cell(payload.overview.long_running)} |`);
      lines.push('');
    }

    lines.push('## أكثر الاستعلامات استهلاكًا للوقت');
    lines.push('');
    if (!payload.pgStatStatements) {
      lines.push(
        '`pg_stat_statements` غير مثبّت. فعّله من `docs/DATABASE-SERVER.md` للحصول على أزمنة كل استعلام. ' +
          'البيانات أدناه من إحصاءات الجداول وتكفي لرصد المسح التسلسلي المكلف.',
      );
    } else if (payload.pgStatStatements.length === 0) {
      lines.push('الامتداد مثبّت لكن لا توجد استعلامات مسجّلة بعد.');
    } else {
      lines.push('| الاستعلام | الاستدعاءات | الزمن الكلي (ms) | المتوسط (ms) | الصفوف |');
      lines.push('| --- | ---: | ---: | ---: | ---: |');
      for (const row of payload.pgStatStatements) {
        lines.push(
          `| \`${cell(row.query)}\` | ${cell(row.calls)} | ${cell(row.total_exec_ms)} | ${cell(
            row.mean_exec_ms,
          )} | ${cell(row.rows)} |`,
        );
      }
    }

    lines.push('');
    lines.push('## الجداول الأكثر مسحًا تسلسليًا');
    lines.push('');
    lines.push('| الجدول | مسح تسلسلي | مسح فهرس | صفوف حية |');
    lines.push('| --- | ---: | ---: | ---: |');
    for (const row of payload.tables) {
      lines.push(
        `| ${cell(row.table_name)} | ${cell(row.seq_scan)} | ${cell(row.idx_scan)} | ${cell(
          row.n_live_tup,
        )} |`,
      );
    }
    lines.push('');
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch (error) {
    process.stderr.write(`تعذّر قراءة أداء الاستعلامات: ${describeError(error)}\n`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}

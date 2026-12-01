import { describe, expect, it } from 'vitest';
import { qualityToMarkdown } from '../ingestion/quality-report';

describe('quality report', () => {
  it('prints the current dataset version and the record-level source count', () => {
    const markdown = qualityToMarkdown({
      generatedAt: '2026-12-01T00:00:00.000Z',
      overview: {
        food_products: 10,
        cosmetic_products: 2,
        food_ingredient_records: 3,
        records_with_verified_source: 9,
      },
      bySource: [
        {
          name: 'Fixture source',
          license_status: 'verified',
          adapter: 'fixture-adapter',
          last_import_at: '2026-12-01T01:02:03.000Z',
          version_count: 2,
          latest_version: 'fixture-2026-12',
          completed_imports: 2,
          failed_imports: 0,
        },
      ],
    });

    expect(markdown).toContain('| النسخة الحالية |');
    expect(markdown).toContain('fixture-2026-12');
    expect(markdown).toContain('2026-12-01T01:02:03.000Z');
    expect(markdown).toContain('سجلات مكونات غذائية (ملصقات)');
    expect(markdown).toContain('سجلات مرتبطة بمصدر موثّق');
  });

  it('does not hide a missing version behind a dash', () => {
    const markdown = qualityToMarkdown({
      generatedAt: '2026-12-01T00:00:00.000Z',
      overview: {},
      bySource: [{ name: 'Never imported', latest_version: null }],
    });

    expect(markdown).toContain('| Never imported | — | — | — | — | — | — | — |');
  });
});

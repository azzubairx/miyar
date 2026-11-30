import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideImport } from '../ingestion/lib/license';
import {
  canonicalBarcode,
  hashRecord,
  isCasNumber,
  isEcNumber,
  normalizeIdentifierValue,
  normalizeName,
} from '../ingestion/lib/normalize';
import { validateRow } from '../ingestion/lib/validate';
import type { SourceDefinition, SourceRegistry } from '../ingestion/types';
import { adapterKeys, getAdapter } from '../ingestion/adapters';
import { mapOpenFactsProduct } from '../ingestion/adapters/lib/open-facts';
import { mapUsdaBrandedRow } from '../ingestion/adapters/usda-fdc-branded';
import { mapCosingRow } from '../ingestion/adapters/eu-cosing-csv';
import { rowsFromCuratedBundle, type CuratedBundle } from '../ingestion/adapters/curated-kb';
import referencesJson from '../src/database/references/references.json';
import foodJson from '../src/database/food/additives.json';
import cosmeticsJson from '../src/database/cosmetics/ingredients.json';
import { ImportRefusedError, loadRegistry, runImport } from '../ingestion/pipeline';
import { detectIdentifier } from '../server/api';

function sourceWithLicense(
  status: SourceDefinition['license']['status'],
  adapter = 'open-food-facts-jsonl',
): SourceDefinition {
  return {
    key: 'fixture',
    name: 'Fixture',
    organization: 'Test',
    homepage: 'https://example.org',
    jurisdiction: 'INTL',
    license: {
      name: 'Test licence',
      url: 'https://example.org/licence',
      status,
      commercial_reuse: null,
      attribution_required: null,
      share_alike: null,
      text_license: null,
      image_license: null,
    },
    retrieval: { method: 'bulk', api_endpoint: null, bulk_url: null },
    adapter,
    notes: '',
  };
}

describe('license gate', () => {
  it('allows production only for a verified licence', () => {
    const decision = decideImport(sourceWithLicense('verified'));
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe('production');
  });

  it('downgrades a source under review to staging only', () => {
    const decision = decideImport(sourceWithLicense('needs_review'));
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe('staging');
  });

  it('refuses restricted and unknown licences', () => {
    expect(decideImport(sourceWithLicense('restricted')).allowed).toBe(false);
    expect(decideImport(sourceWithLicense('unknown')).allowed).toBe(false);
  });
});

describe('normalization', () => {
  it('normalizes Arabic spelling for matching without changing display text', () => {
    expect(normalizeName('أَحْمَدٌ')).toBe('احمد');
    expect(normalizeName('فيتامين أ')).toBe('فيتامين ا');
    expect(normalizeName('Titanium-Dioxide')).toBe('titanium dioxide');
  });

  it('validates CAS and EC check formats', () => {
    expect(isCasNumber('50-00-0')).toBe(true);
    expect(isCasNumber('50-00-1')).toBe(false);
    expect(isEcNumber('200-001-8')).toBe(true);
    expect(isEcNumber('200-001')).toBe(false);
  });

  it('keeps leading zeros in barcodes and rejects bad check digits', () => {
    expect(canonicalBarcode('4006381333931')).toBe('4006381333931');
    expect(canonicalBarcode('0123456789012')).toBe('0123456789012');
    expect(canonicalBarcode('4006381333932')).toBeNull();
    expect(canonicalBarcode('12345')).toBeNull();
  });

  it('canonicalizes identifiers consistently', () => {
    expect(normalizeIdentifierValue('e_number', 'e 102')).toBe('E102');
    expect(normalizeIdentifierValue('cas', ' 50-00-0 ')).toBe('50-00-0');
    expect(normalizeIdentifierValue('inchikey', 'lfqscwfljhtthz-uhfffaoysa-n')).toBe(
      'LFQSCWFLJHTTHZ-UHFFFAOYSA-N',
    );
  });

  it('hashes objects independent of key order', () => {
    expect(hashRecord({ a: 1, b: [2, 3] })).toBe(hashRecord({ b: [2, 3], a: 1 }));
    expect(hashRecord({ a: 1 })).not.toBe(hashRecord({ a: 2 }));
  });
});

describe('row validation', () => {
  it('accepts a product with a valid barcode and canonicalizes it', () => {
    const result = validateRow({
      entityType: 'food_product',
      sourceRecordId: '1',
      payload: { name: 'منتج', barcode: '4006381333931' },
    });
    expect(result.valid).toBe(true);
    expect(result.payload.barcode).toBe('4006381333931');
  });

  it('rejects a product without a name', () => {
    const result = validateRow({
      entityType: 'food_product',
      sourceRecordId: '1',
      payload: { name: '   ' },
    });
    expect(result.valid).toBe(false);
    expect(result.issues.some((issue) => issue.field === 'name')).toBe(true);
  });

  it('keeps an invalid barcode as a warning, not a silent correction', () => {
    const result = validateRow({
      entityType: 'food_product',
      sourceRecordId: '1',
      payload: { name: 'منتج', barcode: '4006381333932' },
    });
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.payload.barcode).toBe('4006381333932');
  });

  it('requires INCI name for a cosmetic ingredient', () => {
    const result = validateRow({
      entityType: 'cosmetic_ingredient',
      sourceRecordId: 'x',
      payload: {},
    });
    expect(result.valid).toBe(false);
    expect(result.issues.some((issue) => issue.field === 'inciName')).toBe(true);
  });

  it('requires a substance and a valid legal status for a regulatory limit', () => {
    const missingSubstance = validateRow({
      entityType: 'regulatory_limit',
      sourceRecordId: 'r1',
      payload: {
        jurisdiction: 'EU',
        context: 'food_additive',
        limitKind: 'max_level',
        legalStatus: 'permitted',
        sourceDocumentExternalId: 'reg-1',
      },
    });
    expect(missingSubstance.valid).toBe(false);

    const badStatus = validateRow({
      entityType: 'regulatory_limit',
      sourceRecordId: 'r1',
      payload: {
        substanceId: '00000000-0000-0000-0000-000000000000',
        jurisdiction: 'EU',
        context: 'food_additive',
        limitKind: 'max_level',
        legalStatus: 'allowed-ish',
        sourceDocumentExternalId: 'reg-1',
      },
    });
    expect(badStatus.valid).toBe(false);
    expect(badStatus.issues.some((issue) => issue.field === 'legalStatus')).toBe(true);
  });
});

describe('source adapters', () => {
  it('maps an Open Food Facts product without inventing nutrients', () => {
    const row = mapOpenFactsProduct(
      {
        code: '4006381333931',
        product_name: 'Test',
        product_name_ar: 'اختبار',
        brands: 'Brand',
        countries_tags: ['en:germany', 'en:france'],
        nutriments: { 'fat_100g': 3.5, 'proteins_100g': 'bad', 'salt_100g': 0 },
        ingredients_text: 'Sugar, water',
        image_front_url: 'https://example.org/p.jpg',
      },
      'food',
    );
    expect(row.entityType).toBe('food_product');
    expect(row.sourceRecordId).toBe('4006381333931');
    expect(row.payload.name).toBe('اختبار');
    expect(row.payload.countries).toEqual(['germany', 'france']);
    const nutrients = row.payload.nutrients as Array<{ code: string; amount: number }>;
    expect(nutrients.map((nutrient) => nutrient.code)).toEqual(['fat', 'salt']);
    expect(nutrients[1].amount).toBe(0);
  });

  it('maps an Open Beauty Facts product as cosmetic', () => {
    const row = mapOpenFactsProduct(
      { code: '12345678', product_name: 'Cream', ingredients_text: 'Aqua, Glycerin' },
      'cosmetic',
    );
    expect(row.entityType).toBe('cosmetic_product');
    expect(row.payload.ingredientsText).toBe('Aqua, Glycerin');
    expect(row.payload.nutrients).toBeUndefined();
  });

  it('maps USDA branded rows and preserves UPC leading zeros', () => {
    const row = mapUsdaBrandedRow({
      fdc_id: '123',
      brand_owner: 'Owner',
      brand_name: 'Brand',
      subbrand_name: 'Sub',
      gtin_upc: '00012345678905',
      short_description: 'A food',
      branded_food_category: 'Snacks',
      ingredients: 'Corn, salt',
      market_country: 'United States',
    });
    expect(row.sourceRecordId).toBe('123');
    expect(row.payload.barcode).toBe('00012345678905');
    expect(row.payload.name).toBe('A food');
    expect(row.payload.countries).toEqual(['United States']);
  });

  it('maps CosIng rows and keeps restriction text for review only', () => {
    const row = mapCosingRow({
      cosing_ref_no: '12345',
      inci_name: 'Titanium Dioxide',
      inn_name: '',
      cas_no: '13463-67-7; 1317-80-2',
      ec_no: '236-675-5',
      chemical_name: 'Titania',
      description: 'Pigment',
      restriction: 'See Annex IV',
      function: 'COLORANT; UV FILTER',
      update_date: '2025-01-01',
    });
    expect(row.entityType).toBe('cosmetic_ingredient');
    expect(row.payload.inciName).toBe('Titanium Dioxide');
    expect(row.payload.cas).toBe('13463-67-7');
    expect(row.payload.functions).toEqual(['COLORANT', 'UV FILTER']);
    expect(row.payload.synonyms).toContain('Titania');
    expect((row.payload.metadata as Record<string, unknown>).restriction_raw).toBe('See Annex IV');
  });
});

describe('source registry', () => {
  it('has a valid licence status for every source', async () => {
    const registry = await loadRegistry();
    const allowed = new Set(['verified', 'needs_review', 'restricted', 'unknown']);
    for (const source of registry.sources) {
      expect(allowed.has(source.license.status)).toBe(true);
    }
    expect(registry.sources.some((source) => source.key === 'cir' && source.license.status === 'restricted')).toBe(
      true,
    );
    expect(
      registry.sources.some(
        (source) => source.key === 'open-food-facts' && source.license.status === 'verified',
      ),
    ).toBe(true);
  });

  it('only maps adapter keys that actually exist', async () => {
    const registry = await loadRegistry();
    const implemented = new Set(adapterKeys());
    for (const source of registry.sources) {
      if (source.adapter === 'planned') continue;
      expect(implemented.has(source.adapter)).toBe(true);
      expect(getAdapter(source.adapter)?.key).toBe(source.adapter);
    }
  });
});

describe('import pipeline refusals', () => {
  it('refuses a restricted source before touching the database', async () => {
    await expect(
      runImport({ sourceKey: 'cir', filePath: '/nonexistent', versionLabel: 'test' }),
    ).rejects.toBeInstanceOf(ImportRefusedError);
  });

  it('refuses a source whose adapter is still planned', async () => {
    await expect(
      runImport({ sourceKey: 'efsa-openfoodtox', filePath: '/nonexistent', versionLabel: 'test' }),
    ).rejects.toBeInstanceOf(ImportRefusedError);
  });

  it('parses and validates a dry run without a database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'miyar-ingest-'));
    const file = join(directory, 'products.jsonl');
    await writeFile(
      file,
      [
        JSON.stringify({ code: '4006381333931', product_name: 'One' }),
        JSON.stringify({ code: '4006381333932', product_name: '' }),
        JSON.stringify({ code: '0123456789012', product_name: 'Three' }),
      ].join('\n'),
    );
    try {
      const summary = await runImport({
        sourceKey: 'open-food-facts',
        filePath: file,
        versionLabel: 'test',
        dryRun: true,
      });
      expect(summary.dryRun).toBe(true);
      expect(summary.recordsRead).toBe(3);
      expect(summary.recordsRejected).toBe(1);
      expect(summary.recordsStaged).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('search identifier detection', () => {
  it('detects exact identifiers before fuzzy search', () => {
    expect(detectIdentifier('50-00-0')).toEqual({ scheme: 'cas', value: '50-00-0' });
    expect(detectIdentifier('E 102')).toEqual({ scheme: 'e_number', value: 'E102' });
    expect(detectIdentifier('CID:2244')).toEqual({ scheme: 'pubchem_cid', value: '2244' });
    expect(detectIdentifier('LFQSCWFLJHTTHZ-UHFFFAOYSA-N')).toEqual({
      scheme: 'inchikey',
      value: 'LFQSCWFLJHTTHZ-UHFFFAOYSA-N',
    });
  });

  it('does not treat an ordinary name as an identifier', () => {
    expect(detectIdentifier('titanium dioxide')).toBeNull();
    expect(detectIdentifier('ثاني أكسيد التيتانيوم')).toBeNull();
  });
});

describe('curated knowledge base adapter', () => {
  const bundle: CuratedBundle = {
    schema_version: 1,
    kb_version: '1.0.0',
    generated_at: '2026-11-29T00:00:00.000Z',
    references: referencesJson.references,
    foodAdditives: foodJson.foodAdditives,
    cosmeticIngredients: cosmeticsJson.cosmeticIngredients,
  } as unknown as CuratedBundle;

  it('maps every curated record, including nested evidence, to a valid row', () => {
    const rows = rowsFromCuratedBundle(bundle);
    expect(rows).toHaveLength(319);
    expect(rows.filter((row) => row.entityType === 'reference')).toHaveLength(56);
    expect(rows.filter((row) => row.entityType === 'food_additive')).toHaveLength(21);
    expect(rows.filter((row) => row.entityType === 'cosmetic_ingredient')).toHaveLength(50);
    expect(rows.filter((row) => row.entityType === 'toxicological_endpoint')).toHaveLength(21);

    const invalid = rows
      .map((row) => ({ row, validation: validateRow(row) }))
      .filter((entry) => !entry.validation.valid);
    expect(invalid).toEqual([]);
  });

  it('keeps the full original record for the rules export', () => {
    const rows = rowsFromCuratedBundle(bundle);
    const additive = rows.find(
      (row) => row.entityType === 'food_additive' && row.sourceRecordId === 'FOOD-ADD-0001',
    );
    expect(additive?.payload.canonicalName).toBe('Tartrazine');
    expect((additive?.payload.metadata as { e_number?: string }).e_number).toBe('E 102');
    expect(additive?.payload.verificationState).toBe('manually_verified');
  });

  it('rejects a reference without an authority and an endpoint without a value type', () => {
    expect(
      validateRow({
        entityType: 'reference',
        sourceRecordId: 'REF-X',
        payload: { referenceId: 'REF-X' },
      }).valid,
    ).toBe(false);
    expect(
      validateRow({
        entityType: 'toxicological_endpoint',
        sourceRecordId: 'EP-X',
        payload: { endpointType: 'adi', sourceDocumentExternalId: 'DOC', substanceName: 'X', value: '7.5' },
      }).valid,
    ).toBe(false);
  });
});

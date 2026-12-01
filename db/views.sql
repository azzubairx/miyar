-- ============================================================================
-- مِعيار — Database quality views
-- ============================================================================
-- Every number in these views comes from the tables themselves. An empty
-- database returns zeros; the quality report must say so instead of claiming
-- that a source was imported.
-- ============================================================================

CREATE OR REPLACE VIEW v_quality_by_source AS
SELECT
  s.key,
  s.name,
  s.license_status,
  s.adapter,
  (SELECT max(v.retrieved_at) FROM source_versions v WHERE v.source_id = s.id) AS last_import_at,
  (SELECT count(*) FROM source_versions v WHERE v.source_id = s.id) AS version_count,
  (SELECT count(*) FROM data_import_logs l WHERE l.source_id = s.id AND l.status = 'completed') AS completed_imports,
  (SELECT count(*) FROM data_import_logs l WHERE l.source_id = s.id AND l.status = 'failed') AS failed_imports,
  (SELECT max(v.version_label) FROM source_versions v WHERE v.source_id = s.id) AS latest_version
FROM source_registry s
ORDER BY s.key;

CREATE OR REPLACE VIEW v_duplicate_substances AS
SELECT 'cas' AS match_type, cas_primary AS match_value, count(*) AS record_count, array_agg(id) AS record_ids
FROM chemical_substances
WHERE cas_primary IS NOT NULL
GROUP BY cas_primary
HAVING count(*) > 1
UNION ALL
SELECT 'ec', ec_primary, count(*), array_agg(id)
FROM chemical_substances
WHERE ec_primary IS NOT NULL
GROUP BY ec_primary
HAVING count(*) > 1
UNION ALL
SELECT 'pubchem_cid', pubchem_cid, count(*), array_agg(id)
FROM chemical_substances
WHERE pubchem_cid IS NOT NULL
GROUP BY pubchem_cid
HAVING count(*) > 1
UNION ALL
SELECT 'inchikey', inchikey, count(*), array_agg(id)
FROM chemical_substances
WHERE inchikey IS NOT NULL
GROUP BY inchikey
HAVING count(*) > 1
UNION ALL
SELECT 'identifier:' || scheme::text, value, count(DISTINCT substance_id), array_agg(DISTINCT substance_id)
FROM substance_identifiers
GROUP BY scheme, value
HAVING count(DISTINCT substance_id) > 1;

CREATE OR REPLACE VIEW v_missing_identifiers AS
SELECT s.id, s.canonical_name, s.canonical_name_ar, s.role
FROM chemical_substances s
WHERE s.cas_primary IS NULL
  AND s.ec_primary IS NULL
  AND s.pubchem_cid IS NULL
  AND s.inchikey IS NULL
  AND NOT EXISTS (SELECT 1 FROM substance_identifiers i WHERE i.substance_id = s.id);

CREATE OR REPLACE VIEW v_unverified_by_table AS
SELECT 'chemical_substances' AS table_name, count(*) AS total,
       count(*) FILTER (WHERE verification_state <> 'manually_verified') AS not_verified
FROM chemical_substances
UNION ALL
SELECT 'food_additives', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM food_additives
UNION ALL
SELECT 'cosmetic_ingredients', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM cosmetic_ingredients
UNION ALL
SELECT 'food_products', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM food_products
UNION ALL
SELECT 'cosmetic_products', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM cosmetic_products
UNION ALL
SELECT 'regulatory_limits', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM regulatory_limits
UNION ALL
SELECT 'scientific_assessments', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM scientific_assessments
UNION ALL
SELECT 'toxicological_endpoints', count(*), count(*) FILTER (WHERE verification_state <> 'manually_verified') FROM toxicological_endpoints;

CREATE OR REPLACE VIEW v_regulatory_conflicts AS
SELECT
  substance_id,
  jurisdiction_code,
  context,
  coalesce(food_category, '') AS food_category,
  coalesce(product_type, '') AS product_type,
  coalesce(exposure_route, '') AS exposure_route,
  limit_kind,
  count(*) AS record_count,
  count(DISTINCT
    coalesce(max_value::text, '') || '|' || coalesce(unit, '') || '|' || legal_status::text
  ) AS distinct_conditions,
  array_agg(id) AS record_ids
FROM regulatory_limits
GROUP BY substance_id, jurisdiction_code, context, coalesce(food_category, ''),
         coalesce(product_type, ''), coalesce(exposure_route, ''), limit_kind
HAVING count(DISTINCT
  coalesce(max_value::text, '') || '|' || coalesce(unit, '') || '|' || legal_status::text
) > 1;

CREATE OR REPLACE VIEW v_stale_records AS
SELECT 'chemical_substances' AS table_name, id, canonical_name AS label, last_reviewed_at
FROM chemical_substances
WHERE last_reviewed_at IS NULL OR last_reviewed_at < (current_date - interval '24 months')
UNION ALL
SELECT 'food_additives', a.id, s.canonical_name, a.last_reviewed_at
FROM food_additives a JOIN chemical_substances s ON s.id = a.substance_id
WHERE a.last_reviewed_at IS NULL OR a.last_reviewed_at < (current_date - interval '24 months')
UNION ALL
SELECT 'cosmetic_ingredients', c.id, c.inci_name, c.last_reviewed_at
FROM cosmetic_ingredients c
WHERE c.last_reviewed_at IS NULL OR c.last_reviewed_at < (current_date - interval '24 months')
UNION ALL
SELECT 'regulatory_limits', r.id, coalesce(r.conditions_en, r.conditions_ar, r.limit_kind::text), r.last_reviewed_at
FROM regulatory_limits r
WHERE r.last_reviewed_at IS NULL OR r.last_reviewed_at < (current_date - interval '24 months')
UNION ALL
SELECT 'scientific_assessments', a.id, a.title, a.last_reviewed_at
FROM scientific_assessments a
WHERE a.last_reviewed_at IS NULL OR a.last_reviewed_at < (current_date - interval '24 months');

CREATE OR REPLACE VIEW v_substance_search AS
SELECT
  s.id,
  s.canonical_name,
  s.canonical_name_ar,
  s.role,
  s.cas_primary,
  s.ec_primary,
  s.pubchem_cid,
  s.inchikey,
  s.verification_state,
  coalesce(
    array_agg(DISTINCT i.scheme::text || ':' || i.value) FILTER (WHERE i.id IS NOT NULL),
    '{}'
  ) AS identifiers,
  coalesce(
    array_agg(DISTINCT sy.name) FILTER (WHERE sy.id IS NOT NULL),
    '{}'
  ) AS synonyms
FROM chemical_substances s
LEFT JOIN substance_identifiers i ON i.substance_id = s.id
LEFT JOIN substance_synonyms sy ON sy.substance_id = s.id
GROUP BY s.id;

-- Food ingredient declarations. The label record is the source of truth for
-- a product's ingredient text; additive-level interpretation stays in
-- food_additives so a label is never promoted to a scientific fact.
CREATE OR REPLACE VIEW food_ingredients AS
SELECT
  l.id,
  l.food_product_id,
  p.barcode,
  p.name AS product_name,
  l.raw_ingredients_text AS declared_ingredients,
  l.label_language,
  l.image_url,
  l.image_license,
  l.source_id,
  l.source_record_id,
  l.source_version_id,
  l.retrieved_at,
  l.verification_state
FROM product_label_records l
JOIN food_products p ON p.id = l.food_product_id
WHERE l.product_kind = 'food';

-- Cosmetic regulatory conditions, kept separate from food-additive limits.
-- A cosmetic rule is a row in regulatory_limits with context = 'cosmetic'.
CREATE OR REPLACE VIEW cosmetic_regulations AS
SELECT
  r.id,
  r.substance_id,
  ci.inci_name,
  r.jurisdiction_code,
  r.product_type,
  r.exposure_route,
  r.limit_kind,
  r.legal_status,
  r.max_value,
  r.unit,
  r.conditions_ar,
  r.conditions_en,
  r.effective_from,
  r.effective_to,
  r.source_document_id,
  r.source_version_id,
  r.source_record_id,
  r.verification_state,
  r.confidence,
  r.retrieved_at,
  r.last_reviewed_at
FROM regulatory_limits r
LEFT JOIN cosmetic_ingredients ci
  ON ci.id = r.cosmetic_ingredient_id
  OR (r.cosmetic_ingredient_id IS NULL AND ci.substance_id = r.substance_id)
WHERE r.context = 'cosmetic';

-- Records whose provenance points at a licence-verified source. This is a
-- record count, not a source count: the dashboard reports both.
CREATE OR REPLACE VIEW v_verified_source_records AS
SELECT 'chemical_substances'::text AS table_name, c.id
FROM chemical_substances c
JOIN source_registry s ON s.id = c.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'food_additives', a.id
FROM food_additives a
JOIN source_registry s ON s.id = a.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'cosmetic_ingredients', c.id
FROM cosmetic_ingredients c
JOIN source_registry s ON s.id = c.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'food_products', p.id
FROM food_products p
JOIN source_registry s ON s.id = p.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'cosmetic_products', p.id
FROM cosmetic_products p
JOIN source_registry s ON s.id = p.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'product_label_records', l.id
FROM product_label_records l
JOIN source_registry s ON s.id = l.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'nutrient_composition', n.id
FROM nutrient_composition n
JOIN source_registry s ON s.id = n.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'regulatory_limits', r.id
FROM regulatory_limits r
JOIN source_documents d ON d.id = r.source_document_id
JOIN source_registry s ON s.id = d.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'scientific_assessments', a.id
FROM scientific_assessments a
JOIN source_documents d ON d.id = a.source_document_id
JOIN source_registry s ON s.id = d.source_id
WHERE s.license_status = 'verified'
UNION ALL
SELECT 'toxicological_endpoints', e.id
FROM toxicological_endpoints e
JOIN source_documents d ON d.id = e.source_document_id
JOIN source_registry s ON s.id = d.source_id
WHERE s.license_status = 'verified';

-- Created last: depends on the helper views above.
-- Dropped first because the column list is extended; CREATE OR REPLACE cannot
-- reorder an existing view's columns.
DROP VIEW IF EXISTS v_quality_overview;
CREATE OR REPLACE VIEW v_quality_overview AS
SELECT
  (SELECT count(*) FROM food_products)                                  AS food_products,
  (SELECT count(*) FROM cosmetic_products)                              AS cosmetic_products,
  (SELECT count(*) FROM food_ingredients)                               AS food_ingredient_records,
  (SELECT count(*) FROM food_additives)                                 AS food_additive_records,
  (SELECT count(*) FROM cosmetic_ingredients)                           AS cosmetic_ingredient_records,
  (SELECT count(*) FROM chemical_substances)                            AS chemical_substances,
  (SELECT count(*) FROM substance_synonyms)                             AS synonyms,
  (SELECT count(*) FROM regulatory_limits)                              AS regulatory_records,
  (SELECT count(*) FROM scientific_assessments)                         AS scientific_assessments,
  (SELECT count(*) FROM source_registry WHERE license_status = 'verified') AS verified_sources,
  (SELECT count(*) FROM source_registry)                                AS registered_sources,
  (SELECT count(*) FROM v_verified_source_records)                      AS records_with_verified_source,
  (SELECT coalesce(sum(not_verified), 0) FROM v_unverified_by_table)    AS records_awaiting_verification,
  (SELECT coalesce(sum(record_count), 0) FROM v_duplicate_substances)   AS duplicate_records,
  (SELECT count(*) FROM v_missing_identifiers)                          AS substances_missing_identifiers,
  (SELECT count(*) FROM v_stale_records)                                AS stale_records;

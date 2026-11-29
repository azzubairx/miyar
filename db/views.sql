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

-- Created last: depends on the helper views above.
CREATE OR REPLACE VIEW v_quality_overview AS
SELECT
  (SELECT count(*) FROM food_products)                                  AS food_products,
  (SELECT count(*) FROM cosmetic_products)                              AS cosmetic_products,
  (SELECT count(*) FROM food_additives)                                 AS food_additive_records,
  (SELECT count(*) FROM cosmetic_ingredients)                           AS cosmetic_ingredient_records,
  (SELECT count(*) FROM chemical_substances)                            AS chemical_substances,
  (SELECT count(*) FROM substance_synonyms)                             AS synonyms,
  (SELECT count(*) FROM regulatory_limits)                              AS regulatory_records,
  (SELECT count(*) FROM scientific_assessments)                         AS scientific_assessments,
  (SELECT count(*) FROM source_registry WHERE license_status = 'verified') AS verified_sources,
  (SELECT count(*) FROM source_registry)                                AS registered_sources,
  (SELECT coalesce(sum(not_verified), 0) FROM v_unverified_by_table)    AS records_awaiting_verification,
  (SELECT coalesce(sum(record_count), 0) FROM v_duplicate_substances)   AS duplicate_records,
  (SELECT count(*) FROM v_missing_identifiers)                          AS substances_missing_identifiers,
  (SELECT count(*) FROM v_stale_records)                                AS stale_records;

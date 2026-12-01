export type LicenseStatus = 'verified' | 'needs_review' | 'restricted' | 'unknown';

export interface SourceLicense {
  name: string | null;
  url: string | null;
  status: LicenseStatus;
  commercial_reuse: boolean | null;
  attribution_required: boolean | null;
  share_alike: boolean | null;
  text_license: string | null;
  image_license: string | null;
}

export interface SourceDefinition {
  key: string;
  name: string;
  organization: string;
  homepage: string;
  jurisdiction: string;
  license: SourceLicense;
  retrieval: {
    method: 'api' | 'bulk' | 'manual' | 'linked';
    api_endpoint: string | null;
    bulk_url: string | null;
  };
  adapter: string;
  notes: string;
}

export interface SourceRegistry {
  schema_version: number;
  reviewed_at: string;
  note: string;
  sources: SourceDefinition[];
}

export type EntityType =
  | 'food_product'
  | 'cosmetic_product'
  | 'food_additive'
  | 'cosmetic_ingredient'
  | 'regulatory_limit'
  | 'scientific_assessment'
  | 'reference'
  | 'toxicological_endpoint';

export interface ImportRow {
  entityType: EntityType;
  sourceRecordId: string;
  payload: Record<string, unknown>;
}

export interface NutrientPayload {
  code: string;
  name: string;
  amount: number | null;
  unit: string;
  basis: '100g' | '100ml' | 'serving';
  servingSize?: number | null;
}

export interface ProductPayload {
  barcode?: string | null;
  name: string;
  brand?: string | null;
  category?: string | null;
  quantity?: string | null;
  countries?: string[];
  ingredientsText?: string | null;
  nutritionText?: string | null;
  nutrients?: NutrientPayload[];
  imageUrl?: string | null;
  imageLicense?: string | null;
  language?: string | null;
  metadata?: Record<string, unknown>;
}

export type IdentifierScheme =
  | 'cas'
  | 'ec'
  | 'e_number'
  | 'ins'
  | 'inci'
  | 'pubchem_cid'
  | 'inchikey'
  | 'unii'
  | 'other';

export interface SubstanceIdentifierPayload {
  scheme: IdentifierScheme;
  value: string;
}

export interface SubstanceSynonymPayload {
  name: string;
  language?: string;
  type?: 'inci' | 'common' | 'chemical' | 'trade' | 'arabic' | 'other';
}

export interface CosmeticIngredientPayload {
  inciName: string;
  cas?: string | null;
  ec?: string | null;
  functions?: string[];
  description?: string | null;
  synonyms?: string[];
}

export interface FoodAdditivePayload {
  eNumber?: string | null;
  insNumber?: string | null;
  canonicalName: string;
  nameAr?: string | null;
  functionalClasses?: string[];
  cas?: string | null;
  ec?: string | null;
  synonyms?: string[];
  /** Full curated record, preserved verbatim for the rules export. */
  metadata?: Record<string, unknown>;
  verificationState?: 'unverified' | 'machine_checked' | 'manually_verified' | 'disputed' | 'deprecated';
}

export interface ReferencePayload {
  referenceId: string;
  authority: string;
  titleAr?: string | null;
  titleEn?: string | null;
  documentNumber?: string | null;
  referenceType?: string | null;
  url?: string | null;
  publishedLabel?: string | null;
  publishedAt?: string | null;
  sourceUpdatedAt?: string | null;
  accessedAt?: string | null;
  noteAr?: string | null;
  verificationState?: 'unverified' | 'machine_checked' | 'manually_verified' | 'disputed' | 'deprecated';
  metadata?: Record<string, unknown>;
}

export interface ToxicologicalEndpointPayload {
  substanceId?: string | null;
  substanceName?: string | null;
  cas?: string | null;
  ec?: string | null;
  endpointType: string;
  value?: number | null;
  unit?: string | null;
  species?: string | null;
  studyType?: string | null;
  referencePoint?: string | null;
  adi?: number | null;
  tolerableIntake?: number | null;
  genotoxicity?: string | null;
  sourceDocumentExternalId: string;
  sourceDocumentTitle?: string | null;
  sourceDocumentUrl?: string | null;
  sourceDocumentDate?: string | null;
  jurisdiction?: string | null;
  language?: string | null;
  verificationState?: 'unverified' | 'machine_checked' | 'manually_verified' | 'disputed' | 'deprecated';
  metadata?: Record<string, unknown>;
}

export interface ImportContext {
  sourceId: string;
  sourceKey: string;
  sourceVersionId: string | null;
  retrievedAt: Date;
}

export interface ImportSummary {
  sourceKey: string;
  versionLabel: string;
  recordsRead: number;
  recordsStaged: number;
  recordsImported: number;
  recordsRejected: number;
  duplicates: number;
  unchanged: number;
  preserved: number;
  stagingOnly: boolean;
  dryRun: boolean;
  skipped: boolean;
  licenseMode: 'production' | 'staging';
  licenseReason: string;
  importLogId: string | null;
  sourceVersionId: string | null;
}

export interface ValidationIssue {
  field: string;
  message: string;
}

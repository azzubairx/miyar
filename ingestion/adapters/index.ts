import type { SourceAdapter } from './types';
import { openFoodFactsJsonl } from './open-food-facts-jsonl';
import { openBeautyFactsJsonl } from './open-beauty-facts-jsonl';
import { usdaFdcBranded } from './usda-fdc-branded';
import { usdaFdcJsonl } from './usda-fdc-jsonl';
import { euCosingCsv } from './eu-cosing-csv';
import { curatedKb } from './curated-kb';
import { ukCofidXlsx } from './uk-cofid-xlsx';
import { ansesCiqualXml } from './anses-ciqual-xml';
import { pubchemJsonl } from './pubchem-jsonl';
import { fdaCosmeticsCsv } from './fda-cosmetics-csv';
import { sccsCsv } from './sccs-csv';
import { codexGsfaCsv } from './codex-gsfa-csv';
import { jecfaCsv } from './jecfa-csv';
import { faoInfoodsCsv } from './fao-infoods-csv';
import { echaCsv } from './echa-csv';
import { cirLinkedJson } from './cir-linked-json';
import { efsaOpenFoodToxXlsx } from './efsa-openfoodtox-xlsx';

/**
 * Implemented importers only. Any source whose registry entry says
 * `adapter: "planned"` must be refused by the CLI, not silently ignored.
 */
export const adapters: Record<string, SourceAdapter> = {
  [openFoodFactsJsonl.key]: openFoodFactsJsonl,
  [openBeautyFactsJsonl.key]: openBeautyFactsJsonl,
  [usdaFdcBranded.key]: usdaFdcBranded,
  [usdaFdcJsonl.key]: usdaFdcJsonl,
  [euCosingCsv.key]: euCosingCsv,
  [curatedKb.key]: curatedKb,
  [ukCofidXlsx.key]: ukCofidXlsx,
  [ansesCiqualXml.key]: ansesCiqualXml,
  [pubchemJsonl.key]: pubchemJsonl,
  [fdaCosmeticsCsv.key]: fdaCosmeticsCsv,
  [sccsCsv.key]: sccsCsv,
  [codexGsfaCsv.key]: codexGsfaCsv,
  [jecfaCsv.key]: jecfaCsv,
  [faoInfoodsCsv.key]: faoInfoodsCsv,
  [echaCsv.key]: echaCsv,
  [cirLinkedJson.key]: cirLinkedJson,
  [efsaOpenFoodToxXlsx.key]: efsaOpenFoodToxXlsx,
};

export function getAdapter(key: string): SourceAdapter | null {
  return adapters[key] ?? null;
}

export function adapterKeys(): string[] {
  return Object.keys(adapters).sort();
}

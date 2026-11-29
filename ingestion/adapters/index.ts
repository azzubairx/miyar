import type { SourceAdapter } from './types';
import { openFoodFactsJsonl } from './open-food-facts-jsonl';
import { openBeautyFactsJsonl } from './open-beauty-facts-jsonl';
import { usdaFdcBranded } from './usda-fdc-branded';
import { euCosingCsv } from './eu-cosing-csv';

/**
 * Implemented importers only. Any source whose registry entry says
 * `adapter: "planned"` must be refused by the CLI, not silently ignored.
 */
export const adapters: Record<string, SourceAdapter> = {
  [openFoodFactsJsonl.key]: openFoodFactsJsonl,
  [openBeautyFactsJsonl.key]: openBeautyFactsJsonl,
  [usdaFdcBranded.key]: usdaFdcBranded,
  [euCosingCsv.key]: euCosingCsv,
};

export function getAdapter(key: string): SourceAdapter | null {
  return adapters[key] ?? null;
}

export function adapterKeys(): string[] {
  return Object.keys(adapters).sort();
}

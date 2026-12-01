import type { EntityType, ImportRow } from '../../types';
import type { AdapterOptions, SourceAdapter } from '../types';
import { readCsv } from './read';

export interface CsvAdapterConfig {
  key: string;
  entityType: EntityType;
  extensions?: string[];
  limitations: string[];
  /** Return null to skip a row; return several rows when one source row expands. */
  map: (row: Record<string, string>) => ImportRow | ImportRow[] | null;
}

/**
 * Small factory for tabular sources whose official distribution is CSV.
 * Each source keeps its own mapping function so no generic "magic" is used to
 * guess column meanings.
 */
export function createCsvAdapter(config: CsvAdapterConfig): SourceAdapter {
  return {
    key: config.key,
    entityType: config.entityType,
    extensions: config.extensions ?? ['.csv', '.csv.gz'],
    limitations: config.limitations,
    async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
      let count = 0;
      for await (const row of readCsv(path)) {
        const mapped = config.map(row);
        if (!mapped) continue;
        for (const item of Array.isArray(mapped) ? mapped : [mapped]) {
          if (options.maxRows && count >= options.maxRows) return;
          count += 1;
          yield item;
        }
      }
    },
  };
}

export function str(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function num(value: string | undefined): number | null {
  if (!value) return null;
  const normalized = value.replace(/\s+/g, '').replace(',', '.');
  // Never turn a detection limit ("<0.1") into a measured value.
  if (normalized.startsWith('<') || normalized.startsWith('>')) return null;
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function split(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;|]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

import type { EntityType, ImportRow } from '../types';

export interface AdapterOptions {
  /** Stop after this many parsed rows (smoke tests, previews). */
  maxRows?: number;
}

export interface SourceAdapter {
  key: string;
  entityType: EntityType;
  /** File extensions this adapter accepts, for CLI validation. */
  extensions: string[];
  /** Fields the adapter deliberately does not import yet. */
  limitations: string[];
  parseFile(path: string, options?: AdapterOptions): AsyncGenerator<ImportRow>;
}

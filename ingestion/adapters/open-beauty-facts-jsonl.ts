import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readLines } from './lib/read';
import { mapOpenFactsProduct } from './lib/open-facts';

export { mapOpenFactsProduct as mapOpenBeautyFactsProduct } from './lib/open-facts';

export const openBeautyFactsJsonl: SourceAdapter = {
  key: 'open-beauty-facts-jsonl',
  entityType: 'cosmetic_product',
  extensions: ['.jsonl', '.ndjson', '.jsonl.gz', '.ndjson.gz'],
  limitations: [
    'المنتجات مساهمة من المستخدمين وليست دليلًا علميًا.',
    'قائمة المكونات تُحفظ كما وردت وتحتاج مراجعة قبل أي تقييم.',
    'لا تُستورد صور المنتجات.',
  ],
  async *parseFile(path: string, options: AdapterOptions = {}): AsyncGenerator<ImportRow> {
    let count = 0;
    for await (const { line, lineNumber } of readLines(path)) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new Error(`${path}:${lineNumber}: سطر JSON غير صالح.`);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`${path}:${lineNumber}: السجل ليس كائن JSON.`);
      }
      yield mapOpenFactsProduct(raw as Record<string, unknown>, 'cosmetic');
      count += 1;
      if (options.maxRows && count >= options.maxRows) return;
    }
  },
};

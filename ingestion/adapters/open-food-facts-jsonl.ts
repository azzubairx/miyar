import type { ImportRow } from '../types';
import type { AdapterOptions, SourceAdapter } from './types';
import { readLines } from './lib/read';
import { mapOpenFactsProduct } from './lib/open-facts';

export { mapOpenFactsProduct as mapOpenFoodFactsProduct } from './lib/open-facts';

export const openFoodFactsJsonl: SourceAdapter = {
  key: 'open-food-facts-jsonl',
  entityType: 'food_product',
  extensions: ['.jsonl', '.ndjson', '.jsonl.gz', '.ndjson.gz'],
  limitations: [
    'المنتجات مساهمة من المستخدمين وليست دليلًا علميًا.',
    'لا تُستورد الصور أو النصوص الطويلة؛ يُحفظ النص الخام للمراجعة.',
    'قيم التغذية تُنقل كما وردت دون تصحيح أو استنتاج.',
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
      yield mapOpenFactsProduct(raw as Record<string, unknown>, 'food');
      count += 1;
      if (options.maxRows && count >= options.maxRows) return;
    }
  },
};

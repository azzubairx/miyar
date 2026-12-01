import type { ImportRow } from '../types';
import { createCsvAdapter, num, str } from './lib/csv-adapter';

/**
 * JECFA evaluation index. WHO does not provide a bulk API, so this adapter
 * consumes a controlled CSV index of evaluation records (identifier, ADI,
 * report, year and source link) built from the official portal.
 */

/** Treats the literal "NA"/"N/A" placeholders of the published index as absent. */
function clean(value: string | undefined): string | null {
  const text = str(value);
  if (!text) return null;
  return /^(na|n\/a|null|-)$/i.test(text) ? null : text;
}

/** The portal link carries the stable chemical id when no JECFA number exists. */
function idFromUrl(url: string | null): string | null {
  const match = url?.match(/\/Chemical\/(\d+)/i);
  return match?.[1] ?? null;
}

export function mapJecfaRow(row: Record<string, string>): ImportRow | ImportRow[] | null {
  const name = clean(row.jecfa_name) ?? clean(row.name) ?? clean(row.chemical_name);
  const url = clean(row.url);
  const jecfaId =
    clean(row.jecfa_id) ?? clean(row.jecfa_number) ?? clean(row.id) ?? idFromUrl(url);
  if (!name || !jecfaId) return null;

  const adiText = clean(row.adi);
  const adiUnit = clean(row.adi_unit);
  const year = clean(row.evaluation_year) ?? clean(row.year);
  const report = clean(row.report);
  const cas = clean(row.cas_number) ?? clean(row.cas);
  const sourceDocumentExternalId = `JECFA:${jecfaId}`;
  const sourceDocumentTitle = `JECFA evaluation — ${name}`;
  const state = 'unverified';

  const assessment: ImportRow = {
    entityType: 'scientific_assessment',
    sourceRecordId: `jecfa:${jecfaId}`,
    payload: {
      substanceName: name,
      cas,
      body: 'JECFA',
      assessmentId: jecfaId,
      title: sourceDocumentTitle,
      conclusion: adiText ? `ADI: ${adiText}${adiUnit ? ` ${adiUnit}` : ''}` : str(row.notes),
      opinionDate: year && /^\d{4}$/.test(year) ? `${year}-01` : null,
      url,
      jurisdiction: 'INTL',
      sourceDocumentExternalId,
      sourceDocumentTitle,
      sourceDocumentUrl: url,
      verificationState: state,
      metadata: {
        source: 'jecfa',
        ins: clean(row.ins),
        functional_class: clean(row.functional_class),
        report,
        adi_raw: adiText,
        note: 'فهرس تقييمات JECFA؛ لا يُنسخ نص التقييم.',
      },
    },
  };

  const rows: ImportRow[] = [assessment];
  const adi = num(adiText ?? undefined);
  if (adi !== null && adiUnit) {
    rows.push({
      entityType: 'toxicological_endpoint',
      sourceRecordId: `jecfa:${jecfaId}:adi`,
      payload: {
        substanceName: name,
        cas,
        endpointType: 'adi',
        value: adi,
        unit: adiUnit,
        adi,
        sourceDocumentExternalId,
        sourceDocumentTitle,
        sourceDocumentUrl: url,
        verificationState: state,
        metadata: {
          source: 'jecfa',
          adi_raw: adiText,
          report,
        },
      },
    });
  }
  return rows;
}

export const jecfaCsv = createCsvAdapter({
  key: 'jecfa-csv',
  entityType: 'scientific_assessment',
  limitations: [
    'يقرأ فهرسًا مضبوطًا من بوابة JECFA؛ لا يزحف إلى آلاف الصفحات.',
    'لا يستنتج ADI من نص حر؛ يلزم عمود رقمي ووحدة صريحة.',
    'شرط WHO/FAO قد يمنع إعادة الاستخدام التجاري؛ الاستيراد للإنتاج محجوب.',
  ],
  map: mapJecfaRow,
});

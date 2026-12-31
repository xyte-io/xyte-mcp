import type { EndpointSpec } from '../catalog/types.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** undefined for non-lists, null when this page alone cannot establish the total. */
export function filteredTotal(endpoint: EndpointSpec, page: number, data: unknown): number | null | undefined {
  if (!endpoint.queryParams.includes('page') || !record(data)) return;
  if (validCount(data.total_count)) return data.total_count;
  if (record(data.page_info) && validCount(data.page_info.total_count)) return data.page_info.total_count;
  if (!Array.isArray(data.items) || !('next_page' in data || 'has_next_page' in data)) return;
  const last = 'next_page' in data ? data.next_page === null : data.has_next_page === false;
  return page === 1 && last ? data.items.length : null;
}

/** Only project existing item properties. Keep paging metadata and never synthesize restricted fields. */
export function projectItems(data: unknown, fields: string[]): Record<string, unknown> | undefined {
  if (!record(data) || !Array.isArray(data.items) || !data.items.every(record)) return;
  const selected = new Set(fields);
  const items = data.items.map((item) =>
    Object.fromEntries(Object.entries(item).filter(([key]) => selected.has(key)))
  );
  if (items.length && items.every((item) => Object.keys(item).length === 0)) return;
  return { ...data, items };
}

export function pageHint(data: unknown, page: number): string {
  if (!record(data) || !Array.isArray(data.items)) return '';
  const next = 'next_page' in data ? data.next_page : data.has_next_page === true ? page + 1 : null;
  if (next !== page + 1) return '';
  return `Partial list. Page ${page} has ${data.items.length} rows. If all rows were requested, call xyte_api_read ` +
    `again now with query.page=${page + 1}, keeping other arguments unchanged. Keep every page. ` +
    'Return the complete list, using a CSV for long lists if supported. For counts alone use total_count when present.\n';
}

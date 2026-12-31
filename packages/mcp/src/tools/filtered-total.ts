import type { EndpointSpec } from '../catalog/types.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Read this before adding inferred totals or projecting fields.
export function hubHasTotal(data: unknown): boolean | undefined {
  if (!record(data)) return;
  if ('total_count' in data) return validCount(data.total_count);
  if (record(data.page_info)) return validCount(data.page_info.total_count);
  if ('next_page' in data || 'has_next_page' in data) return false;
}

export function countCapped(data: unknown): boolean {
  return record(data) && data.total_count_capped === true;
}

/** undefined for non-lists, null when this page alone cannot establish the total. */
export function filteredTotal(endpoint: EndpointSpec, page: number, data: unknown): number | null | undefined {
  if (!endpoint.queryParams.includes('page') || !record(data)) return;
  if ('total_count' in data) return validCount(data.total_count) ? data.total_count : null;
  if (record(data.page_info)) return validCount(data.page_info.total_count) ? data.page_info.total_count : null;
  if (!Array.isArray(data.items) || !('next_page' in data || 'has_next_page' in data)) return;
  const last = 'next_page' in data ? data.next_page === null : data.has_next_page === false;
  return page === 1 && last && !countCapped(data) ? data.items.length : null;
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
  if (!Number.isSafeInteger(page) || page < 1 || next !== page + 1) return '';
  return `Partial list. Page ${page} has ${data.items.length} rows. If all rows were requested, call xyte_api_read ` +
    `again now with query.page=${page + 1}, keeping other arguments unchanged. Keep every page. ` +
    'Return the complete list, using a CSV for long lists if supported. Use uncapped total_count for exact counts.\n';
}

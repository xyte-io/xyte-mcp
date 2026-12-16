import { describe, expect, it } from 'vitest';
import {
  allEndpoints,
  endpointCount,
  getEndpoint,
  listEndpoints,
  listGroups,
  suggestKeys
} from '../src/catalog/catalog.js';

describe('generated catalog', () => {
  it('loads a non-trivial number of endpoints', () => {
    expect(endpointCount()).toBeGreaterThan(50);
  });

  it('marks exactly the non-get actions as mutating, which the live loops count writes by', () => {
    const mismatched = allEndpoints().filter((endpoint) => endpoint.mutating === endpoint.action.startsWith('get'));
    expect(mismatched.map((endpoint) => endpoint.key)).toEqual([]);
  });

  it('has unique keys', () => {
    const keys = allEndpoints().map((endpoint) => endpoint.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('contains only operator-usable auth scopes', () => {
    // Device-scoped endpoints authenticate as a device, not an operator, and
    // must never reach the catalog.
    const scopes = new Set(allEndpoints().map((endpoint) => endpoint.authScope));
    expect([...scopes].sort()).toEqual(['organization', 'partner']);
  });

  it('is sorted by key, so regenerating produces a reviewable diff', () => {
    const keys = allEndpoints().map((endpoint) => endpoint.key);
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
  });

  it('declares every path template placeholder in pathParams', () => {
    for (const endpoint of allEndpoints()) {
      const fromTemplate = [...endpoint.pathTemplate.matchAll(/:(\w+)/g)].map((m) => m[1]);
      expect(endpoint.pathParams, `${endpoint.key} path params`).toEqual(fromTemplate);
    }
  });

  it('marks non-GET endpoints as mutating', () => {
    for (const endpoint of allEndpoints()) {
      expect(endpoint.mutating, `${endpoint.key}`).toBe(
        !['GET', 'HEAD'].includes(endpoint.method)
      );
    }
  });

  it('uses absolute, placeholder-free base paths', () => {
    for (const endpoint of allEndpoints()) {
      expect(endpoint.pathTemplate.startsWith('/'), endpoint.key).toBe(true);
      expect(endpoint.pathTemplate).not.toContain('{{');
    }
  });

  it('resolves a known endpoint by key', () => {
    const endpoint = getEndpoint('organization.devices.getDevices');
    expect(endpoint).toBeDefined();
    expect(endpoint?.method).toBe('GET');
    expect(endpoint?.authScope).toBe('organization');
    expect(endpoint?.mutating).toBe(false);
  });

  it('returns undefined for an unknown key', () => {
    expect(getEndpoint('organization.nope.nope')).toBeUndefined();
  });
});

describe('listEndpoints', () => {
  it('filters by namespace', () => {
    const partner = listEndpoints({ namespace: 'partner' });
    expect(partner.length).toBeGreaterThan(0);
    expect(partner.every((endpoint) => endpoint.namespace === 'partner')).toBe(true);
  });

  it('filters by method', () => {
    const deletes = listEndpoints({ method: 'DELETE' });
    expect(deletes.length).toBeGreaterThan(0);
    expect(deletes.every((endpoint) => endpoint.method === 'DELETE')).toBe(true);
  });

  it('excludes mutating endpoints when asked', () => {
    const reads = listEndpoints({ includeMutating: false });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.some((endpoint) => endpoint.mutating)).toBe(false);
  });

  it('searches case-insensitively across key, title, path and description', () => {
    const results = listEndpoints({ search: 'INCIDENT' });
    expect(results.length).toBeGreaterThan(0);
    expect(
      results.every((endpoint) =>
        `${endpoint.key} ${endpoint.title} ${endpoint.pathTemplate} ${endpoint.description ?? ''}`
          .toLowerCase()
          .includes('incident')
      )
    ).toBe(true);
  });

  it('finds an endpoint by a word only its description uses', () => {
    // An agent asked to "give 20% off" searches "discount"; only the coupon descriptions say it.
    const createCoupon = getEndpoint('partner.coupons.createCoupon');
    expect(`${createCoupon?.key} ${createCoupon?.title} ${createCoupon?.pathTemplate}`.toLowerCase()).not.toContain('discount');
    const keys = listEndpoints({ search: 'discount' }).map((endpoint) => endpoint.key);
    expect(keys).toContain('partner.coupons.createCoupon');
  });

  it('combines filters conjunctively', () => {
    const results = listEndpoints({ namespace: 'organization', method: 'GET', group: 'devices' });
    expect(results.length).toBeGreaterThan(0);
    for (const endpoint of results) {
      expect(endpoint.namespace).toBe('organization');
      expect(endpoint.method).toBe('GET');
      expect(endpoint.group).toBe('devices');
    }
  });

  it('returns everything when unfiltered', () => {
    expect(listEndpoints()).toHaveLength(endpointCount());
  });
});

describe('discovery helpers', () => {
  it('lists groups', () => {
    expect(listGroups('organization')).toContain('devices');
  });

  it('suggests near-miss keys', () => {
    expect(suggestKeys('organization.devices.getDevice')).toContain(
      'organization.devices.getDevices'
    );
  });

  it('returns no suggestions for nonsense', () => {
    expect(suggestKeys('zzzzzzzz')).toEqual([]);
  });
  // DEV-8263: the MCP rejects undeclared query params, so every paginated list
  // must declare `page` or MCP users only ever see the first page.
  it.each([
    ['partner.devices.getDevices', ['page', 'model_id', 'sn', 'mac']],
    ['partner.devices.getCommands', ['page', 'status']],
    ['partner.devices.getStateHistory', ['page', 'from', 'to', 'status']],
    ['partner.devices.getStateHistoryMultiDevices', ['page', 'from', 'to', 'status']],
    ['organization.commands.getCommands', ['page', 'per_page', 'status']],
    ['organization.tickets.getTickets', ['page', 'per_page']],
    ['organization.incidents.deleteIncident', ['closed_reason']],
    ['organization.auditLogs.getAuditLogs', ['from', 'to', 'cursor', 'per_page']]
  ])('%s accepts its pagination and filter params', (key, params) => {
    expect(getEndpoint(key)?.queryParams).toEqual(expect.arrayContaining(params));
  });

  // Cursor-paged endpoints (next_cursor) page with `cursor` instead; every other paged endpoint needs `page`.
  const isCursorPaged = (endpoint: { description?: string; queryParams: string[] }) =>
    /next_cursor/.test(endpoint.description ?? '') || endpoint.queryParams.includes('cursor');

  it('declares page on every endpoint whose docs show page_info or next_page', () => {
    const missing = allEndpoints()
      .filter((endpoint) => /page_info|next_page/.test(endpoint.description ?? ''))
      .filter((endpoint) => !isCursorPaged(endpoint))
      .filter((endpoint) => !endpoint.queryParams.includes('page'))
      .map((endpoint) => endpoint.key);
    expect(missing).toEqual([]);
  });

  it('declares cursor on every endpoint whose docs show next_cursor', () => {
    const missing = allEndpoints()
      .filter((endpoint) => /next_cursor/.test(endpoint.description ?? ''))
      .filter((endpoint) => !endpoint.queryParams.includes('cursor'))
      .map((endpoint) => endpoint.key);
    expect(missing).toEqual([]);
  });
});

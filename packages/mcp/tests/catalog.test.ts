import { describe, expect, it } from 'vitest';
import {
  allEndpoints,
  getEndpoint,
  listEndpoints,
  listGroups,
  suggestKeys,
  usableEndpointCount
} from '../src/catalog/catalog.js';

describe('generated catalog', () => {
  it('loads a non-trivial number of endpoints', () => {
    expect(usableEndpointCount(true)).toBeGreaterThan(50);
  });

  it('counts every endpoint on a write-enabled server and only the lookups on a read-only one', () => {
    expect(usableEndpointCount(true)).toBe(allEndpoints().length);
    expect(usableEndpointCount(false)).toBe(allEndpoints().filter((endpoint) => !endpoint.mutating).length);
    expect(usableEndpointCount(false)).toBeLessThan(usableEndpointCount(true));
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
    expect(listEndpoints()).toHaveLength(usableEndpointCount(true));
  });
});

describe('listEndpoints phrase search', () => {
  const keysFor = (search: string): string[] => listEndpoints({ search }).map((endpoint) => endpoint.key);

  /** The original rule, kept as the reference: the whole phrase as one substring. */
  const substringKeys = (search: string): string[] =>
    allEndpoints()
      .filter((endpoint) =>
        `${endpoint.key} ${endpoint.title} ${endpoint.pathTemplate} ${endpoint.description ?? ''}`
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      )
      .map((endpoint) => endpoint.key);

  it.each([
    ['send a command', ['organization.commands.sendCommand']],
    ['list devices', ['organization.devices.getDevices', 'partner.devices.getDevices']],
    ['list spaces', ['organization.spaces.getSpaces']],
    [
      'device history',
      [
        'organization.devices.getHistories',
        'organization.devices.getDeviceDetailsHistory',
        'partner.devices.getStateHistory',
        'partner.devices.getStateHistoryMultiDevices'
      ]
    ],
    ['reply to ticket', ['organization.tickets.sendMessage', 'partner.tickets.addComment']],
    ['add note to device', ['organization.notes.createDeviceNote']],
    ['remove user from group', ['organization.groups.removeUsersFromGroup']],
    ['device telemetry', ['partner.devices.getTelemetries']],
    ['close incident', ['organization.incidents.deleteIncident']],
    ['open incidents', ['organization.incidents.getIncidents']]
  ])('finds the endpoints for "%s"', (search, expected) => {
    expect(keysFor(search)).toEqual(expect.arrayContaining(expected));
  });

  it('puts the two device lists first for "list devices", and returns only device endpoints', () => {
    const results = listEndpoints({ search: 'list devices' });
    expect(results.slice(0, 2).map((endpoint) => endpoint.key).sort()).toEqual([
      'organization.devices.getDevices',
      'partner.devices.getDevices'
    ]);
    const unrelated = results.filter(
      (endpoint) =>
        !`${endpoint.key} ${endpoint.title} ${endpoint.pathTemplate}`.toLowerCase().includes('device')
    );
    expect(unrelated.map((endpoint) => endpoint.key)).toEqual([]);
  });

  it('loses no result the whole-phrase substring rule returns', () => {
    const fragments = ['page_info', 'amount_off', '/core/v1/partner', 'read-only', 'ISO 8601', 'Requires the Store plan feature'];
    const searches = [
      ...allEndpoints().flatMap((endpoint) => [endpoint.title, endpoint.key]),
      ...fragments
    ];
    for (const search of searches) expect(substringKeys(search), search).not.toEqual([]);

    const lost = searches.flatMap((search) => {
      const found = new Set(keysFor(search));
      return substringKeys(search)
        .filter((key) => !found.has(key))
        .map((key) => `${search} -> ${key}`);
    });
    expect(lost).toEqual([]);
  });

  it.each(['the', 'to', 'for', 'and'])('still searches for "%s" when it is the only word', (search) => {
    expect(keysFor(search).sort()).toEqual(substringKeys(search).sort());
  });

  it.each(['to the', 'for a', 'from the'])('keeps the whole-phrase rule for the stop words "%s"', (search) => {
    expect(keysFor(search).sort()).toEqual(substringKeys(search).sort());
  });

  it('ranks a search made only of stop words, instead of leaving it in catalog order', () => {
    expect(keysFor('to the').slice(0, 2)).toEqual(['organization.edges.devices.moveDeviceToEdge', 'organization.spaces.getSpace']);
  });

  it('prefers an exact title word over a shorter singular, then a shorter title over an earlier key', () => {
    const tickets = ['organization.tickets.getTickets', 'organization.tickets.getTicket'];
    expect(keysFor('tickets').filter((key) => tickets.includes(key))).toEqual(tickets);
    const reads = ['organization.users.getUser', 'organization.assets.getAsset'];
    expect(keysFor('list').filter((key) => reads.includes(key))).toEqual(reads);
  });

  it('finds the singular for a plural in "-es"', () => {
    expect(keysFor('ping statuses')).toEqual(['organization.edges.devices.getPingStatus']);
    expect(keysFor('statuses')).toContain('organization.edges.devices.getPingStatus');
  });

  it('orders equally good matches by key', () => {
    const tied = ['organization.groups.removeUsersFromGroup', 'partner.organizationTags.removeOrganizationTag'];
    expect(new Set(tied.map((key) => getEndpoint(key)?.title.length)).size).toBe(1);
    expect(keysFor('delete').filter((key) => tied.includes(key))).toEqual(tied);
  });

  it.each(['i', 'me', 'my', 'is', 'are', 'do', 'how', 'what', 'which'])('ignores the filler word "%s"', (word) => {
    expect(keysFor(`${word} list devices`)).toEqual(keysFor('the list devices'));
  });

  // Each row needs its synonym, its filler words or the split on underscores.
  it.each([
    ['show me devices', 'organization.devices.getDevices'],
    ['show my spaces', 'organization.spaces.getSpaces'],
    ['how do i list orders', 'partner.orders.getOrders'],
    ['fetch devices', 'organization.devices.getDevices'],
    ['find devices', 'organization.devices.getDevices'],
    ['view devices', 'organization.devices.getDevices'],
    ['add coupon', 'partner.coupons.createCoupon'],
    ['add device', 'organization.devices.claimDevice'],
    ['create comment', 'partner.tickets.addComment'],
    ['remove space', 'organization.spaces.deleteSpace'],
    ['remove user', 'organization.users.deactivateUser'],
    ['delete tag', 'partner.organizationTags.removeOrganizationTag'],
    ['delete user', 'organization.users.deactivateUser'],
    ['edit device', 'organization.devices.updateDevice'],
    ['change device', 'organization.devices.updateDevice'],
    ['modify device', 'organization.devices.updateDevice'],
    ['resolve incident', 'organization.incidents.deleteIncident'],
    ['message comment', 'partner.tickets.addComment'],
    ['get_devices', 'organization.devices.getDevices']
  ])('puts the best match for "%s" first', (search, first) => {
    expect(keysFor(search)[0]).toBe(first);
  });

  it.each([
    ['close ticket', 'organization.tickets.markResolved'],
    ['comment ticket', 'organization.tickets.sendMessage'],
    ['device history', 'organization.devices.getHistories'],
    ['device histories', 'organization.devices.getDeviceDetailsHistory']
  ])('also finds, for "%s", the endpoint that words it differently', (search, key) => {
    expect(keysFor(search)).toContain(key);
  });

  it('does not take "replaced" in a description for a reply', () => {
    expect(getEndpoint('organization.devices.getDeviceDetailsHistory')?.description).toContain('replaced');
    expect(keysFor('message device')).not.toContain('organization.devices.getDeviceDetailsHistory');
  });

  it('puts an endpoint named in full by its key or title first', () => {
    for (const { key, title } of allEndpoints()) {
      expect(keysFor(key)[0]).toBe(key);
      expect(listEndpoints({ search: title })[0]?.title).toBe(title);
    }
  });

  it('searches only the endpoints the other filters keep', () => {
    const reads = listEndpoints({ search: 'device', namespace: 'partner', includeMutating: false });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((endpoint) => endpoint.namespace !== 'partner' || endpoint.mutating)).toEqual([]);

    const deletes = listEndpoints({ search: 'device', group: 'notes', method: 'DELETE' });
    expect(deletes.map((endpoint) => endpoint.key)).toEqual(['organization.notes.deleteDeviceNote']);
  });

  it.each(['', '   '])('treats a blank search (%j) as no search', (search) => {
    expect(listEndpoints({ search })).toEqual(listEndpoints());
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

  it('leaves mutating keys out of its suggestions when asked', () => {
    const typo = 'organization.devices.deleteDevicez';
    expect(suggestKeys(typo)).toContain('organization.devices.deleteDevice');
    const lookups = suggestKeys(typo, { includeMutating: false });
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.filter((key) => getEndpoint(key)?.mutating)).toEqual([]);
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
    ['organization.incidents.deleteIncident', ['closed_reason']]
  ])('%s accepts its pagination and filter params', (key, params) => {
    expect(getEndpoint(key)?.queryParams).toEqual(expect.arrayContaining(params));
  });

  it('declares page on every endpoint whose docs show page_info or next_page', () => {
    const missing = allEndpoints()
      .filter((endpoint) => /page_info|next_page/.test(endpoint.description ?? ''))
      .filter((endpoint) => !endpoint.queryParams.includes('page'))
      .map((endpoint) => endpoint.key);
    expect(missing).toEqual([]);
  });
});

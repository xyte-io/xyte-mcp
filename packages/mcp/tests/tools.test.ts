import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { apiReadTool, apiWriteTool } from '../src/tools/api-call.js';
import { evaluateWritePolicy } from '../src/write-policy.js';
import { errorResult } from '../src/tools/types.js';
import { endpointDescribeTool } from '../src/tools/endpoint-describe.js';
import { endpointsListOutputSchema, endpointsListTool } from '../src/tools/endpoints-list.js';
import { APPLICATION_PAUSED_HINT, RATE_LIMITED_HINT, XyteError, XyteHttpError } from '../src/http/errors.js';
import { createHttpClient } from '../src/http/client.js';
import { REDACTED } from '../src/redact.js';
import { allEndpoints, getEndpoint, listEndpoints } from '../src/catalog/catalog.js';
import { stubHttp, testContext } from './support/context.js';

const READ_KEY = 'organization.devices.getDevices';
const WRITE_KEY = 'organization.commands.sendCommand';
const PUT_KEY = 'organization.groups.updateGroup';
const DELETE_KEY = 'organization.devices.deleteDevice';
const READ_ONLY = testContext({ allowWrites: false });
const LOOK_ONLY_HINT =
  'Tell the user that this connection is set up to look only and cannot make changes, ' +
  'without naming any setting or variable. Do not try again.';
const CONNECTION_READ_ONLY_HINT =
  'This connection is read-only for your organization, so it cannot make changes. ' +
  'Tell the user that an organization administrator can change this. Do not try again.';

/** The keys of a "Did you mean" line, or none. */
function suggestedKeys(text: string | undefined): string[] {
  const line = text?.split('\n').find((entry) => entry.includes('Did you mean: '));
  return line ? line.split('Did you mean: ')[1]!.split(', ') : [];
}

describe('xyte_endpoints_list', () => {
  it('returns endpoint rows and a total', async () => {
    // Handlers may be sync or async; awaiting covers both.
    const result = await endpointsListTool.handler({}, testContext());
    const structured = result.structuredContent as { count: number; endpoints: unknown[] };
    expect(structured.count).toBeGreaterThan(50);
    expect(structured.endpoints).toHaveLength(structured.count);
    expect(result.isError).toBeUndefined();
  });

  it('shows how to read current devices in both representations without querying Hub', async () => {
    const http = stubHttp(() => new Error('Discovery must stay local'));
    const result = await endpointsListTool.handler(
      { namespace: 'organization', group: 'devices', method: 'GET', readOnly: true },
      testContext({ http, allowWrites: false })
    );
    const rows = result.structuredContent?.endpoints as Array<Record<string, unknown>>;
    const devices = rows.find((row) => row.key === READ_KEY);
    const example = { key: READ_KEY, query: { status: 'offline', page: 1, per_page: 100 } };
    expect(devices).toMatchObject({
      title: 'Get Devices', method: 'GET', pathTemplate: '/core/v1/organization/devices', mutating: false,
      pathParams: [], queryParams: getEndpoint(READ_KEY)!.queryParams,
      description: expect.stringContaining('effective_status'),
      example: { tool: 'xyte_api_read', arguments: example }
    });
    const text = result.content[0]!.text;
    expect(text).toContain('Get Devices');
    expect(devices?.description).toContain('data.total_count');
    expect(text).toContain('data.total_count');
    expect(text).not.toContain('Count items across all pages');
    expect(text).toContain('next_page');
    expect(text).toContain('xyte_api_read');
    expect(text).toContain(JSON.stringify(example));
    expect(text).toContain('device_id');
    expect(text).not.toContain('xyte_api_write');
    expect(http.calls).toHaveLength(0);
  });

  it('keeps lookup guidance aligned with the catalog and leaves change requests alone', async () => {
    const result = await endpointsListTool.handler({}, testContext());
    const rows = result.structuredContent?.endpoints as Array<{
      key: string;
      description?: string;
      example?: { tool: string; arguments: { key: string; query: Record<string, string | number> } };
    }>;
    for (const row of rows) {
      const endpoint = getEndpoint(row.key)!;
      if (endpoint.mutating) {
        expect(row.example).toBeUndefined();
        expect(row.description).toBeUndefined();
        continue;
      }
      expect(row.description, row.key).toBeTruthy();
      expect(row.description, row.key).not.toBe(endpoint.title);
      expect(row).toMatchObject({ pathParams: endpoint.pathParams, queryParams: endpoint.queryParams });
      if (row.example) {
        expect(row.example.tool).toBe('xyte_api_read');
        expect(row.example.arguments.key).toBe(row.key);
        expect(endpoint.pathParams).toEqual([]);
        expect(endpoint.queryParams).toEqual(expect.arrayContaining(Object.keys(row.example.arguments.query)));
      }
    }
  });

  it('shows how to count all active incidents regardless of creation date', async () => {
    const result = await endpointsListTool.handler({ namespace: 'organization', group: 'incidents' }, READ_ONLY);
    const { endpoints } = z.object(endpointsListOutputSchema).parse(result.structuredContent);
    const key = 'organization.incidents.getIncidents';
    const incident = endpoints.find((row) => row.key === key)!;
    const args = { key, query: { status: 'active', from: 0, per_page: 1 } };
    expect(incident.example?.arguments).toEqual(args);
    expect(incident.description).toContain('seven days');
    expect(result.content[0]!.text).toContain(JSON.stringify(args));
  });

  it('distinguishes a filtered space count from the overall organization statistic', async () => {
    const result = await endpointsListTool.handler({ namespace: 'organization', group: 'spaces' }, READ_ONLY);
    const text = result.content[0]!.text;
    expect(text).toContain('data.total_count');
    expect(text).toContain('statistics.spaces');
    expect(text).toContain('top-level fields to ["id","name","parent_id","space_type"]');
    expect(text).toContain('next_page');
    expect(text).toContain('space_type=room');
  });

  it('documents exactly the parameters of every lookup in both formats, without leaking write hints', async () => {
    const result = await endpointsListTool.handler({}, testContext());
    const { endpoints } = z.object(endpointsListOutputSchema).parse(result.structuredContent);
    const text = result.content[0]!.text;
    for (const row of endpoints) {
      const endpoint = getEndpoint(row.key)!;
      const names = [...endpoint.pathParams, ...endpoint.queryParams];
      if (endpoint.mutating || !names.length) {
        expect(row.parameterHints, row.key).toBeUndefined();
        continue;
      }
      const hints = row.parameterHints!;
      expect(Object.keys(hints), row.key).toEqual(names);
      const block = text.split(row.key + '  [GET]')[1]!.split('\n\n')[0]!;
      for (const name of names) {
        expect(hints[name], row.key + '.' + name).toBeTruthy();
        expect(block).toContain(name + ': ' + hints[name]);
      }
    }
  });

  it('distinguishes Unix seconds, ISO datetimes and date-only path values', async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await endpointsListTool.handler({}, READ_ONLY);
    const { endpoints, currentUnixSeconds } = z.object(endpointsListOutputSchema).parse(result.structuredContent);
    const hints = (key: string) => endpoints.find((row) => row.key === key)!.parameterHints!;
    expect(currentUnixSeconds).toBeGreaterThanOrEqual(before);
    expect(currentUnixSeconds).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(result.content[0]!.text).toContain(String(currentUnixSeconds));
    for (const key of ['organization.incidents.getIncidents', 'organization.devices.getHistories']) {
      expect(hints(key).from).toContain('integer Unix seconds');
      expect(hints(key).to).toContain('integer Unix seconds');
    }
    expect(hints('partner.devices.getStateHistory').from).toContain('ISO 8601');
    expect(hints('partner.devices.getStateHistoryMultiDevices').to).toContain('ISO 8601');
    expect(hints('organization.licenses.getLicenses').expires_before).toContain('ISO 8601');
    expect(hints('organization.exports.getExport').date).toContain('YYYY-MM-DD');
    const noEpoch = await endpointsListTool.handler({ namespace: 'partner' }, READ_ONLY);
    expect(noEpoch.structuredContent).not.toHaveProperty('currentUnixSeconds');
    expect(noEpoch.content[0]!.text).not.toContain('Unix seconds');
  });

  it('keeps constraints local to the endpoint even when parameter names repeat', async () => {
    const result = await endpointsListTool.handler({}, READ_ONLY);
    const { endpoints } = z.object(endpointsListOutputSchema).parse(result.structuredContent);
    const hints = (key: string) => endpoints.find((row) => row.key === key)!.parameterHints!;
    expect(hints(READ_KEY).status).toContain('unavailable');
    expect(hints(READ_KEY).per_page).toContain('1-100');
    expect(hints('organization.incidents.getIncidents')).toMatchObject({
      status: expect.stringContaining('active|closed'), per_page: expect.stringContaining('1-500'),
      include_suppressed: expect.stringContaining('boolean')
    });
    expect(hints('organization.commands.getCommands').device_id).toContain('organization.devices.getDevices');
    expect(hints('organization.commands.getCommands').status).toContain('comma-separated');
    expect(hints('partner.devices.getCommands').status).not.toContain('comma-separated');
    expect(hints('organization.spaces.getSpaces').id).toContain('integer');
    expect(hints('organization.groups.getGroup').id).toContain('UUID');
  });

  it('narrows by search', async () => {
    const result = await endpointsListTool.handler({ search: 'incident' }, testContext());
    const structured = result.structuredContent as { count: number };
    const all = (await endpointsListTool.handler({}, testContext())).structuredContent as {
      count: number;
    };
    expect(structured.count).toBeGreaterThan(0);
    expect(structured.count).toBeLessThan(all.count);
  });

  it('reports no matches without erroring, and names the groups', async () => {
    const result = await endpointsListTool.handler({ search: 'zzzznope' }, testContext());
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('No endpoints matched');
    expect(result.content[0]?.text).toContain('devices');
    expect(result.content[0]?.text).toContain('Search for one word');
  });

  it.each([{}, { search: ' ' }])('gives no search advice when nothing was searched (%j)', async (search) => {
    const result = await endpointsListTool.handler({ group: 'zzzznope', ...search }, testContext());
    expect(result.content[0]?.text).toContain('No endpoints matched');
    expect(result.content[0]?.text).not.toContain('Search for one word');
  });

  it('tells the agent how search works', () => {
    const description = endpointsListTool.inputSchema?.search?.description;
    expect(description).toContain('Matches every word');
    expect(description).toContain('Best match first');
  });

  it('finds an endpoint from a phrase, not only an exact substring', async () => {
    const result = await endpointsListTool.handler({ search: 'send a command' }, testContext());
    const structured = result.structuredContent as { endpoints: { key: string }[] };
    expect(structured.endpoints.map((row) => row.key)).toContain(WRITE_KEY);
    expect(result.content[0]?.text).toContain(WRITE_KEY);
  });

  it('describes its readOnly filter in plain words', () => {
    expect(endpointsListTool.inputSchema.readOnly.description).toBe(
      'When true, list only endpoints that only read data.'
    );
  });

  it('is annotated read-only', () => {
    expect(endpointsListTool.annotations(testContext()).readOnlyHint).toBe(true);
  });

  it('lists and counts only lookups on a read-only server', async () => {
    const lookups = listEndpoints({ includeMutating: false }).length;
    const result = await endpointsListTool.handler({}, READ_ONLY);
    const structured = result.structuredContent as {
      count: number;
      totalAvailable: number;
      endpoints: Array<{ mutating: boolean }>;
    };
    expect(structured.endpoints.filter((row) => row.mutating)).toEqual([]);
    expect(structured.count).toBe(lookups);
    expect(structured.totalAvailable).toBe(lookups);
    expect(result.content[0]?.text).not.toContain(' write]');

    const posts = await endpointsListTool.handler({ method: 'POST' }, READ_ONLY);
    expect((posts.structuredContent as { count: number }).count).toBe(0);
  });

  const NO_CHANGES_LINE =
    'Endpoints that make a change are not available on this connection. ' +
    'Look for an endpoint that only reads data instead.';

  it.each([{ method: 'POST' as const }, { search: 'deleteDevice' }])(
    'says changes are not available when only write endpoints match on a read-only server (%j)',
    async (filter) => {
      const result = await endpointsListTool.handler(filter, READ_ONLY);
      expect(result.content[0]?.text?.startsWith(
        `No endpoints matched.\n\n${NO_CHANGES_LINE}\n\nAvailable groups: `
      )).toBe(true);
    }
  );

  it('adds no changes line when nothing would match anyway, or on a write-enabled server', async () => {
    const nothing = await endpointsListTool.handler({ search: 'zzzznope' }, READ_ONLY);
    expect(nothing.content[0]?.text).toContain('No endpoints matched');
    expect(nothing.content[0]?.text).not.toContain(NO_CHANGES_LINE);

    const writeEnabled = await endpointsListTool.handler({ method: 'POST', readOnly: true }, testContext());
    expect(writeEnabled.content[0]?.text).toContain('No endpoints matched');
    expect(writeEnabled.content[0]?.text).not.toContain(NO_CHANGES_LINE);
  });

  it('lists and counts every endpoint, marking writes, on a write-enabled server', async () => {
    const result = await endpointsListTool.handler({}, testContext());
    const structured = result.structuredContent as { count: number; totalAvailable: number };
    expect(structured.count).toBe(allEndpoints().length);
    expect(structured.totalAvailable).toBe(allEndpoints().length);
    expect(result.content[0]?.text).toContain(`${WRITE_KEY}  [POST write]`);
  });

  it('lists only lookups for readOnly: true on a write-enabled server, and still counts every endpoint', async () => {
    const result = await endpointsListTool.handler({ readOnly: true }, testContext());
    const structured = result.structuredContent as {
      count: number;
      totalAvailable: number;
      endpoints: Array<{ mutating: boolean }>;
    };
    expect(structured.endpoints.every((row) => !row.mutating)).toBe(true);
    expect(structured.count).toBe(listEndpoints({ includeMutating: false }).length);
    expect(structured.totalAvailable).toBe(allEndpoints().length);
  });
});

describe('xyte_endpoint_describe', () => {
  it('describes a known endpoint', async () => {
    const result = await endpointDescribeTool.handler({ key: READ_KEY }, testContext());
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.key).toBe(READ_KEY);
    expect(structured.method).toBe('GET');
    expect(structured.mutating).toBe(false);
    expect(structured.url).toContain('https://hub.xyte.io');
  });

  it.each([
    [undefined, 'auth: organization key'],
    [{ organization: { accessToken: 'xoat_abcdef123456' } }, 'auth: organization, signed-in user'],
  ])('names the credential in use (%j)', async (credentials, line) => {
    const result = await endpointDescribeTool.handler(
      { key: READ_KEY },
      testContext(credentials ? { credentials } : {})
    );
    expect(result.content[0]?.text).toContain(line);
  });

  it('errors with suggestions on a near-miss key', async () => {
    // `getDevice` (singular) is a real endpoint, so use a name that truly is not.
    const result = await endpointDescribeTool.handler(
      { key: 'organization.devices.listDevices' },
      testContext()
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Did you mean');
    expect(result.content[0]?.text).toContain('organization.devices.');
  });

  it('answers that changes are not available for a mutating key on a read-only server, with no contract', async () => {
    const result = await endpointDescribeTool.handler({ key: WRITE_KEY }, READ_ONLY);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]?.text).toBe(
      `${WRITE_KEY} makes a change. Changes are not available on this connection.\n\n- ${LOOK_ONLY_HINT}`
    );
  });

  it('still describes a lookup on a read-only server', async () => {
    const result = await endpointDescribeTool.handler({ key: READ_KEY }, READ_ONLY);
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { key: string }).key).toBe(READ_KEY);
  });

  it('shows no example body for a lookup, even when the catalog has one', async () => {
    const key = 'organization.getOrganizationInfo';
    expect(getEndpoint(key)?.bodyExample).toBeTruthy();
    const result = await endpointDescribeTool.handler({ key }, testContext());
    expect(result.content[0]?.text).not.toContain('example body');
    expect(result.structuredContent).not.toHaveProperty('bodyExample');
  });

  it('reports no body type for a lookup, even when the catalog says json', async () => {
    const key = 'organization.getOrganizationInfo';
    expect(getEndpoint(key)?.bodyType).toBe('json');
    const result = await endpointDescribeTool.handler({ key }, testContext());
    expect(result.structuredContent).toHaveProperty('bodyType', 'none');

    const write = await endpointDescribeTool.handler({ key: WRITE_KEY }, testContext());
    expect(write.structuredContent).toHaveProperty('bodyType', 'json');
  });

  it('keeps the example body of a mutating endpoint', async () => {
    const result = await endpointDescribeTool.handler({ key: WRITE_KEY }, testContext());
    expect(result.content[0]?.text).toContain('example body');
    expect(result.structuredContent).toHaveProperty('bodyExample');
  });

  it('names the write tool for a mutating endpoint under the default posture', async () => {
    const result = await endpointDescribeTool.handler({ key: WRITE_KEY }, testContext());
    expect(result.content[0]?.text).toContain('Writes are enabled; run it with xyte_api_write.');
  });

  it('leaves write keys out of its suggestions on a read-only server', async () => {
    const typo = 'organization.devices.deleteDevicez';
    const writeEnabled = suggestedKeys((await endpointDescribeTool.handler({ key: typo }, testContext())).content[0]?.text);
    expect(writeEnabled.some((key) => getEndpoint(key)?.mutating)).toBe(true);

    const readOnly = suggestedKeys((await endpointDescribeTool.handler({ key: typo }, READ_ONLY)).content[0]?.text);
    expect(readOnly.length).toBeGreaterThan(0);
    expect(readOnly.filter((key) => getEndpoint(key)?.mutating)).toEqual([]);
  });

  it('points to live reads without advertising writes on a read-only server', () => {
    expect(endpointDescribeTool.description).toContain('xyte_api_read using the same key');
    expect(endpointDescribeTool.description).not.toContain('xyte_api_write');
  });

  it.each([true, false])('names the read tool for a lookup, never the write tool (writes: %s)', async (allowWrites) => {
    const result = await endpointDescribeTool.handler({ key: READ_KEY }, testContext({ allowWrites }));
    expect(result.content[0]?.text).toContain('\nRun it with xyte_api_read.');
    expect(result.content[0]?.text).toContain(`"${READ_KEY}" as the top-level key`);
    expect(result.content[0]?.text).toContain('xyte_count_devices with {}');
    expect(result.content[0]?.text).not.toContain('xyte_api_write');
  });

  it('tells the caller to pass confirm for a DELETE when writes are on', async () => {
    const context = testContext({ allowWrites: true });
    const result = await endpointDescribeTool.handler(
      { key: 'organization.devices.deleteDevice' },
      context
    );
    const structured = result.structuredContent as { requiresConfirm: boolean };
    expect(structured.requiresConfirm).toBe(true);
    expect(result.content[0]?.text).toContain(
      'Writes are enabled; run it with xyte_api_write and pass confirm: "organization.devices.deleteDevice".'
    );
  });
});

describe('xyte_api_read and xyte_api_write: the split', () => {
  it('gives a directly usable filtered read example without requiring a path', () => {
    const example = apiReadTool.description.match(/[{].*?[}](?=\.)/)?.[0];
    expect(example).toBeDefined();
    const args = z.object(apiReadTool.inputSchema).parse(JSON.parse(example!));
    expect(args.key).toBe(READ_KEY);
    expect(args.query?.status).toBe('online');
    expect(args.path).toBeUndefined();
    expect(apiReadTool.inputSchema.query.description).toContain('name');
    expect(apiReadTool.inputSchema.path.description).toContain('Omit');
    expect(apiWriteTool.inputSchema.query.description).not.toContain('getDevices');
  });

  it('gives the read tool no body and no confirm', () => {
    expect(Object.keys(apiReadTool.inputSchema).sort()).toEqual(['fields', 'key', 'path', 'query']);
    expect(Object.keys(apiWriteTool.inputSchema).sort()).toEqual(['body', 'confirm', 'key', 'path', 'query']);
  });

  it('describes the read tool as a lookup, with no word on bodies, confirm or DELETE', () => {
    for (const text of [apiReadTool.title, apiReadTool.description]) {
      expect(text).not.toMatch(/body|confirm|DELETE/i);
    }
    expect(apiWriteTool.description).toContain("explicit yes");
    expect(apiWriteTool.description).toContain('DELETE additionally requires confirm');
    expect(apiWriteTool.description).not.toContain('read-only');
    expect(apiWriteTool.inputSchema.body.description).toBe('JSON request body.');
  });

  it.each([true, false])('annotates each tool the same whatever the write posture (writes: %s)', (allowWrites) => {
    const context = testContext({ allowWrites });
    expect(apiReadTool.annotations(context)).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    });
    expect(apiWriteTool.annotations(context)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    });
  });

  it('registers only the write tool as needing writes', () => {
    expect(apiWriteTool.requiresWrites).toBe(true);
    expect(apiReadTool.requiresWrites).toBeUndefined();
  });

  it('refuses a mutating key in the read tool on a write-enabled server, naming the write tool, without calling out', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiReadTool.handler({ key: WRITE_KEY, path: { device_id: 'd1' } }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(`${WRITE_KEY} makes a change. Use xyte_api_write for it.`);
    expect(http.calls).toHaveLength(0);
  });

  it('refuses a mutating key in the read tool on a read-only server with the look-only refusal, naming no tool', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiReadTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' } },
      testContext({ http, allowWrites: false })
    );
    const decision = evaluateWritePolicy(getEndpoint(WRITE_KEY)!, undefined, false);
    if (decision.allowed) throw new Error('expected a refusal');
    expect(result).toEqual(errorResult(decision.reason, decision.hints));
    expect(decision.hints).toEqual([
      LOOK_ONLY_HINT,
      'Endpoints that only read data remain available — find one with xyte_endpoints_list.'
    ]);
    expect(result.content[0]?.text).not.toContain('xyte_api_write');
    expect(http.calls).toHaveLength(0);
  });

  it('refuses a lookup key in the write tool, naming the read tool, without calling out', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiWriteTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(`${READ_KEY} only reads data. Use xyte_api_read for it.`);
    expect(http.calls).toHaveLength(0);
  });

  it('never forwards a body sent to the read tool', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const args = { key: READ_KEY, body: { name: 'sneaky' } } as Parameters<typeof apiReadTool.handler>[0];
    const result = await apiReadTool.handler(args, testContext({ http }));
    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.body).toBeUndefined();
  });

  it('refuses a DELETE without confirm through the write tool', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiWriteTool.handler(
      { key: 'organization.devices.deleteDevice', path: { device_id: 'd1' } },
      testContext({ http })
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('deletes require explicit confirmation');
    expect(http.calls).toHaveLength(0);
  });

  it('leaves write keys out of the read tool suggestions on a read-only server', async () => {
    const typo = 'organization.devices.deleteDevicez';
    const writeEnabled = suggestedKeys((await apiReadTool.handler({ key: typo }, testContext())).content[0]?.text);
    expect(writeEnabled.some((key) => getEndpoint(key)?.mutating)).toBe(true);

    const readOnly = suggestedKeys((await apiReadTool.handler({ key: typo }, READ_ONLY)).content[0]?.text);
    expect(readOnly.length).toBeGreaterThan(0);
    expect(readOnly.filter((key) => getEndpoint(key)?.mutating)).toEqual([]);
  });
});

describe('xyte_api_read filtered totals', () => {
  it('projects list rows in text and structured data without changing filters or paging in Hub', async () => {
    const http = stubHttp(() => ({ data: {
      items: [{ id: 101, name: 'Panel', status: 'offline', model: 'unused' }, { id: 102, name: null }],
      next_page: 3, total_count: 232
    } }));
    const result = await apiReadTool.handler({
      key: READ_KEY, query: { status: 'offline,unavailable', page: 2, per_page: 2 },
      fields: ['id', 'name', 'status']
    }, testContext({ http }));
    expect(result.structuredContent?.data).toEqual({
      items: [{ id: 101, name: 'Panel', status: 'offline' }, { id: 102, name: null }],
      next_page: 3, total_count: 232
    });
    expect(result.content[0]!.text).toContain('total_count: 232');
    expect(result.content[0]!.text).toContain('query.page=3');
    expect(result.content[0]!.text).toContain('Partial list');
    expect(result.content[0]!.text).not.toContain('unused');
    expect(http.calls).toHaveLength(1);
    expect(Object.fromEntries(new URL(http.calls[0]!.url).searchParams)).toEqual({
      status: 'offline,unavailable', page: '2', per_page: '2'
    });
  });

  it('redacts projected values and handles an empty result', async () => {
    const fields = ['name', 'token'];
    const http = stubHttp(() => ({ data: { items: [{ token: 'sensitive', name: 'panel' }], next_page: null } }));
    const result = await apiReadTool.handler({ key: READ_KEY, fields }, testContext({ http }));
    expect(result.structuredContent?.data).toMatchObject({ items: [{ token: REDACTED, name: 'panel' }] });
    expect(JSON.stringify(result)).not.toContain('sensitive');
    const empty = stubHttp(() => ({ data: { items: [], next_page: null, total_count: 0 } }));
    const none = await apiReadTool.handler({ key: READ_KEY, fields }, testContext({ http: empty }));
    expect(none.structuredContent?.data).toMatchObject({ items: [], total_count: 0 });
    expect(none.content[0]!.text).not.toContain('Partial list');
  });

  it.each([{ items: [{ id: 'private' }] }, { name: 'private' }, { items: ['private'] }])(
    'never falls back to full records for an unsupported projection (%#)', async (data) => {
      const http = stubHttp(() => ({ data }));
      const result = await apiReadTool.handler({ key: READ_KEY, fields: ['absent'] }, testContext({ http }));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private');
      expect(http.calls).toHaveLength(1);
    }
  );

  it.each([
    { data: { items: [], next_page: null }, expected: 0 },
    { data: { items: [{ id: 1 }, { id: 2 }], next_page: null }, expected: 2 },
    { data: { items: [{ id: 1 }], next_page: 2, total_count: 2300 }, expected: 2300 },
    { data: { items: [], has_next_page: false }, expected: 0 },
    { data: { items: [{ id: 1 }, { id: 2 }], has_next_page: false }, expected: 2 }
  ])('uses complete pages and native counts without extra calls ($expected)', async ({ data, expected }) => {
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.structuredContent?.data).toMatchObject({ total_count: expected });
    expect(result.content[0]!.text).toContain('total_count: ' + expected);
    expect(http.calls).toHaveLength(1);
  });

  it('labels a capped incident total as a lower bound, preserving the flag', async () => {
    const data = { items: [], next_page: 2, total_count: 10000, total_count_capped: true };
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({ key: 'organization.incidents.getIncidents' }, testContext({ http }));
    expect(result.structuredContent?.data).toEqual(data);
    expect(result.content[0]!.text).toContain('at least 10000');
    expect(result.content[0]!.text).not.toContain('all matching records');
  });

  it.each([-1, 1.2, '10'])('never promotes an invalid total %s to an exact count', async (total_count) => {
    for (const next_page of [null, 2]) {
      const data = { items: [{ id: 1 }], next_page, total_count };
      const http = stubHttp(() => ({ data }));
      const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
      expect(result.content[0]!.text).toContain('total_count unavailable');
      expect(result.structuredContent?.data).toEqual(data);
    }
  });

  it('keeps paging on Hub versions without device totals', async () => {
    const data = { items: [{ id: 1 }], next_page: 2 };
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.structuredContent?.data).toEqual(data);
    expect(result.content[0]!.text).toContain('total_count unavailable');
    expect(result.content[0]!.text).toContain('query.page=2');
    expect(http.calls).toHaveLength(1);
  });

  it('suggests the next page for boolean pagination without inferring a partial total', async () => {
    const data = { items: [{ status: 'offline' }], has_next_page: true };
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({ key: 'organization.devices.getHistories' }, testContext({ http }));
    expect(result.structuredContent?.data).toEqual(data);
    expect(result.content[0]!.text).toContain('total_count unavailable');
    expect(result.content[0]!.text).toContain('query.page=2');
    expect(http.calls).toHaveLength(1);
  });

  it.each([{ page: 1, next_page: 5 }, { page: '', next_page: 1 }, { page: true, next_page: 2 }])(
    'omits unreliable page hints for $page to $next_page', async ({ page, next_page }) => {
      const data = { items: [{ id: 1 }], next_page };
      const http = stubHttp(() => ({ data }));
      const result = await apiReadTool.handler({ key: READ_KEY, query: { page } }, testContext({ http }));
      expect(result.content[0]!.text).not.toContain('query.page=');
      expect(result.structuredContent?.data).toEqual(data);
    }
  );

  it('refuses to return unprojected partner data when fields are requested', async () => {
    const http = stubHttp(() => ({ data: { data: [{ name: 'private' }], page_info: { total_count: 1 } } }));
    const result = await apiReadTool.handler({ key: 'partner.devices.getDevices', fields: ['name'] },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('normalizes a partner page_info total without traversing or losing metadata', async () => {
    const data = { data: [], page_info: { has_next: false, total_count: 0 } };
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({ key: 'partner.devices.getDevices' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } }));
    expect(result.structuredContent?.data).toEqual({ ...data, total_count: 0 });
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    { page: 1, next_page: 2 },
    { page: 2, next_page: null }
  ])('keeps page $page without a partial count or supplemental reads', async ({ page, next_page }) => {
    const data = { items: [{ id: 1 }], next_page };
    const http = stubHttp(() => ({ data }));
    const result = await apiReadTool.handler({
      key: 'organization.spaces.getSpaces', query: { page, per_page: 1 }
    }, testContext({ http }));
    expect(result.structuredContent?.data).toEqual(data);
    expect(result.content[0]!.text).toContain('total_count unavailable');
    expect(http.calls).toHaveLength(1);
  });
});

describe('xyte_api_read and xyte_api_write: calls', () => {
  it('calls a read endpoint and returns the payload', async () => {
    const http = stubHttp(() => ({ status: 200, data: { devices: [{ id: 'd1' }] } }));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));

    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.method).toBe('GET');
    const structured = result.structuredContent as { status: number; data: unknown };
    expect(structured.status).toBe(200);
    expect(structured.data).toEqual({ devices: [{ id: 'd1' }] });
    expect(JSON.parse(result.content[0]?.text.split('\n\n').slice(1).join('\n\n') ?? '')).toEqual(structured.data);
  });

  it('refuses a mutating endpoint in read-only mode, without calling out', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiReadTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' } },
      testContext({ http, allowWrites: false })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('read-only');
    expect(http.calls).toHaveLength(0);
  });

  it('performs the mutating call under the default write posture', async () => {
    const http = stubHttp(() => ({ status: 201, data: { id: 'cmd1' } }));
    const result = await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.method).toBe('POST');
    expect(http.calls[0]?.body).toBe('{"name":"reboot"}');
  });

  it('returns data: null for a 204 with no body, so the result matches the output schema', async () => {
    const http = stubHttp(() => ({ status: 204, statusText: 'No Content', data: undefined }));
    const result = await apiWriteTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' }, confirm: 'partner.coupons.deleteCoupon' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(result.isError).toBeUndefined();
    const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, unknown>;
    expect(structured).toHaveProperty('data', null);
    expect(structured).not.toHaveProperty('warning');
    expect(result.content[0]?.text).not.toContain('did not arrive');
    expect(z.object(apiWriteTool.outputSchema ?? {}).safeParse(structured).success).toBe(true);
  });

  it('hints that the endpoint is missing on this hub when the hub does not know the path', async () => {
    const http = stubHttp(
      () => new XyteHttpError(404, 'Not Found', { error: 'Requested path /core/v1/partner/coupons does not exist' }, 'partner.coupons.getCoupons')
    );
    const result = await apiReadTool.handler(
      { key: 'partner.coupons.getCoupons' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('not available on this hub');
    expect(result.content[0]?.text).not.toContain('the resource may not exist');
  });

  it('refuses an unknown endpoint with suggestions', async () => {
    const result = await apiReadTool.handler({ key: 'organization.devices.list' }, testContext());
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Unknown endpoint key');
  });

  it('surfaces a validation failure without calling out', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiReadTool.handler(
      { key: READ_KEY, query: { not_a_param: 1 } },
      testContext({ http })
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('does not accept query parameter');
    expect(http.calls).toHaveLength(0);
  });

  it('turns an HTTP error into a readable result with a hint', async () => {
    const http = stubHttp(
      () => new XyteHttpError(401, 'Unauthorized', { error: 'bad key' }, READ_KEY)
    );
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('401');
    expect(result.content[0]?.text).toContain('revoked');
  });

  const API_KEY_HINT = 'The API key may be invalid, revoked, or lack the required scope.';
  const IDS_HINT =
    'This is not a sign-in problem: check the ids in the request — the item may not be in this organization.';
  const ADMIN_HINT =
    'Only an organization administrator can do this. Ask an administrator of your organization.';
  const NO_ACCESS_HINT =
    'You have no access to this item. Ask an organization administrator for access.';
  const SIGN_IN_HINT =
    'The Xyte sign-in behind this connection has ended. Reconnect the Xyte connector to sign in again.';
  const SIGNED_IN_HINTS = [
    IDS_HINT,
    ADMIN_HINT,
    NO_ACCESS_HINT,
    SIGN_IN_HINT,
    APPLICATION_PAUSED_HINT,
    CONNECTION_READ_ONLY_HINT
  ];

  it.each([401, 403])('keeps the API-key hint on %i in API-key mode', async (status) => {
    const http = stubHttp(() => new XyteHttpError(status, 'Denied', { error: 'nope' }, READ_KEY));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.content[0]?.text).toContain(API_KEY_HINT);
  });

  it.each([
    [403, { error_code: 'organization_administrator_required', error: 'x' }, undefined],
    [403, { error_code: 'application_paused', error: 'x' }, undefined],
    [403, { error_code: 'connection_read_only', error: 'x' }, undefined],
    [401, { error: 'x' }, 'Bearer error="invalid_token"']
  ])(
    'gives only the API-key hint on %i %j %s in API-key mode',
    async (status, body, wwwAuthenticate) => {
      const http = stubHttp(
        () => new XyteHttpError(status, 'Denied', body, READ_KEY, wwwAuthenticate)
      );
      const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
      const text = result.content[0]?.text;
      expect(text).toContain(API_KEY_HINT);
      for (const hint of SIGNED_IN_HINTS) expect(text).not.toContain(hint);
    }
  );

  it.each([
    ['API key', undefined],
    ['signed in', { organization: { accessToken: 'xoat_abcdef123456' } }]
  ])('tells the model to wait on a hub 429 (%s)', async (_mode, credentials) => {
    const http = stubHttp(() => new XyteHttpError(429, 'Too Many Requests', {}, READ_KEY));
    const result = await apiReadTool.handler(
      { key: READ_KEY },
      testContext({ http, ...(credentials ? { credentials } : {}) })
    );
    expect(result.isError).toBe(true);
    // Exactly one hint, the rate limit one: no API-key or sign-in hint.
    expect(result.content[0]?.text).toBe(
      `${READ_KEY} failed: 429 Too Many Requests\n\n{}\n\n- ${RATE_LIMITED_HINT}`
    );
  });

  // A hub redirect (the secret set, XYTE_HUB_URL not the final address) is not an auth or rate problem.
  it.each([
    ['API key', undefined],
    ['signed in', { organization: { accessToken: 'xoat_abcdef123456' } }]
  ])('gives a hub 302 no hint (%s)', async (_mode, credentials) => {
    const http = stubHttp(() => new XyteHttpError(302, 'Found', {}, READ_KEY));
    const result = await apiReadTool.handler(
      { key: READ_KEY },
      testContext({ http, ...(credentials ? { credentials } : {}) })
    );
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text;
    expect(text).toContain('302');
    for (const hint of [RATE_LIMITED_HINT, API_KEY_HINT, ...SIGNED_IN_HINTS]) expect(text).not.toContain(hint);
  });

  describe('signed in with Xyte', () => {
    const signedIn = (error: XyteHttpError) =>
      testContext({
        http: stubHttp(() => error),
        credentials: { organization: { accessToken: 'xoat_abcdef123456' } }
      });
    const expectNoHint = (text: string | undefined) => {
      expect(text).not.toContain('\n- ');
      for (const hint of [API_KEY_HINT, ...SIGNED_IN_HINTS]) expect(text).not.toContain(hint);
    };

    it.each([
      [403, { error_code: 'organization_administrator_required', error: 'x' }, undefined, ADMIN_HINT],
      [403, { error_code: 'no_access_to_resource', error: 'x' }, undefined, NO_ACCESS_HINT],
      [403, { error_code: 'application_paused', error: 'x' }, undefined, APPLICATION_PAUSED_HINT],
      [
        401,
        { error: 'x' },
        'Bearer error="invalid_token", error_description="expired"',
        SIGN_IN_HINT
      ],
      [401, { error: 'x' }, 'Bearer realm="xyte", error="invalid_token"', SIGN_IN_HINT],
      [401, { error: 'x' }, undefined, IDS_HINT],
      [401, { error: 'x' }, '', IDS_HINT]
    ])('%i %j %s gives its own hint', async (status, body, wwwAuthenticate, hint) => {
      const error = new XyteHttpError(status, 'Denied', body, READ_KEY, wwwAuthenticate);
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      const text = result.content[0]?.text;
      expect(text).toContain(hint);
      expect(text).toContain(JSON.stringify(body, null, 2));
      expect(text).not.toContain(API_KEY_HINT);
    });

    it('tells the model a write on a read-only connection needs an organization administrator', async () => {
      const http = stubHttp(
        () => new XyteHttpError(403, 'Forbidden', { error_code: 'connection_read_only', error: 'x' }, WRITE_KEY)
      );
      const result = await apiWriteTool.handler(
        { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
        testContext({ http, credentials: { organization: { accessToken: 'xoat_abcdef123456' } } })
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(`\n\n- ${CONNECTION_READ_ONLY_HINT}`);
      expect(result.content[0]?.text).not.toContain(API_KEY_HINT);
    });

    it('gives no hint on a 401 with another challenge', async () => {
      const error = new XyteHttpError(
        401,
        'Unauthorized',
        { error: 'x' },
        READ_KEY,
        'Bearer error="insufficient_scope"'
      );
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      expect(result.isError).toBe(true);
      expectNoHint(result.content[0]?.text);
    });

    it('gives no hint on another 403', async () => {
      const error = new XyteHttpError(403, 'Forbidden', { error_code: 'other' }, READ_KEY);
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      expect(result.isError).toBe(true);
      expectNoHint(result.content[0]?.text);
    });

    it.each(['Forbidden', null])('gives no hint on a 403 with body %j', async (body) => {
      const error = new XyteHttpError(403, 'Forbidden', body, READ_KEY);
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      expect(result.isError).toBe(true);
      expectNoHint(result.content[0]?.text);
    });

    it('keeps the endpoint-describe hint on 422', async () => {
      const error = new XyteHttpError(422, 'Unprocessable', { error: 'x' }, READ_KEY);
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      const text = result.content[0]?.text;
      expect(text).toContain(`Run xyte_endpoint_describe on ${READ_KEY} to check the expected arguments.`);
      expect(text).not.toContain(API_KEY_HINT);
    });

    it('says the endpoint is not on this hub for the catch-all 404, with no other hint', async () => {
      const error = new XyteHttpError(
        404,
        'Not Found',
        { error: 'Requested path /core/v1/organization/x does not exist' },
        READ_KEY
      );
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      const text = result.content[0]?.text;
      expect(text).toContain('This endpoint is not available on this hub yet.');
      expect(text).not.toContain('Check the path parameter values');
      for (const hint of [API_KEY_HINT, ...SIGNED_IN_HINTS]) expect(text).not.toContain(hint);
    });

    it('keeps the path-parameter hint on 404', async () => {
      const error = new XyteHttpError(404, 'Not Found', { error: 'x' }, READ_KEY);
      const result = await apiReadTool.handler({ key: READ_KEY }, signedIn(error));
      expect(result.content[0]?.text).toContain(
        'Check the path parameter values — the resource may not exist.'
      );
    });
  });

  it('does not print "undefined" for an HTTP error with no body', async () => {
    const http = stubHttp(() => new XyteHttpError(502, 'Bad Gateway', undefined, READ_KEY));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('502');
    expect(result.content[0]?.text).not.toContain('undefined');
    expect(result.content[0]?.text).toContain('no error body received');
  });

  it('never echoes the API key back, even if the API returns it', async () => {
    const secret = 'org-key-abcdef123456';
    const http = stubHttp(() => ({ data: { echoed: secret, api_key: 'something' } }));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));

    const text = JSON.stringify(result);
    expect(text).not.toContain(secret);
    const structured = result.structuredContent as { data: Record<string, unknown> };
    expect(structured.data.echoed).toBe(REDACTED);
    expect(structured.data.api_key).toBe(REDACTED);
  });

});

describe('xyte_api_write log line', () => {
  const SECRET = 'org-key-abcdef123456';
  let stderr: string[];

  beforeEach(() => {
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes one line with key, method, status and duration for a successful write', async () => {
    const http = stubHttp(() => ({ status: 201, data: { id: 'cmd1', secret_note: 'body-xyz' } }));
    await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot-body-abc' } },
      testContext({ http })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(
      new RegExp(`^\\[xyte-mcp\\] write ${WRITE_KEY} POST status=201 duration_ms=\\d+\\n$`)
    );
    expect(stderr[0]).not.toContain(SECRET);
    expect(stderr[0]).not.toContain('reboot-body-abc');
    expect(stderr[0]).not.toContain('body-xyz');
  });

  it('logs the HTTP status of a failed write, without the error body', async () => {
    const http = stubHttp(
      () => new XyteHttpError(422, 'Unprocessable', { error: 'body-xyz', key: SECRET }, WRITE_KEY)
    );
    await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ POST status=422 duration_ms=\d+\n$/);
    expect(stderr[0]).not.toContain('body-xyz');
    expect(stderr[0]).not.toContain(SECRET);
  });

  it('logs status=error when a write fails without an HTTP status (it may have landed)', async () => {
    const http = stubHttp(() => new XyteError('timeout', 'request timed out'));
    await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ POST status=error duration_ms=\d+\n$/);
  });

  it('logs a 204 DELETE with its status', async () => {
    const http = stubHttp(() => ({ status: 204, statusText: 'No Content', data: undefined }));
    await apiWriteTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' }, confirm: 'partner.coupons.deleteCoupon' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ write partner\.coupons\.deleteCoupon DELETE status=204 duration_ms=\d+\n$/);
  });

  it('keeps the sign-in token out of the line for a signed-in write', async () => {
    const token = 'xoat_abcdef123456';
    const http = stubHttp(() => ({ status: 201, data: { id: 'cmd1' } }));
    await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http, credentials: { organization: { accessToken: token } } })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ POST status=201 duration_ms=\d+\n$/);
    expect(stderr[0]).not.toContain(token);
  });

  it('logs status=429 for a rate-limited write and still gives the wait hint', async () => {
    const http = stubHttp(() => new XyteHttpError(429, 'Too Many Requests', { error: 'x' }, WRITE_KEY));
    const result = await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ POST status=429 duration_ms=\d+\n$/);
    expect(result.content[0]?.text).toContain(RATE_LIMITED_HINT);
  });

  it('keeps a lost write warning in the response when the host handles logging', async () => {
    const http = stubHttp(() => ({ status: 201, bodyLost: 'timeout' }));
    const result = await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http, toolCallsLoggedByHost: true })
    );
    expect(stderr).toEqual([]);
    expect(result.structuredContent).toMatchObject({ data: null, warning: expect.stringContaining('accepted') });
    expect(result.content[0]?.text).toContain('accepted');
  });

  it('gives hosted users a remedy for read timeouts without asking them to change the server', async () => {
    const http = stubHttp(() => new XyteError('timeout', 'no answer'));
    const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http, toolCallsLoggedByHost: true }));
    expect(result.content[0]?.text).toContain('smaller page');
    expect(result.content[0]?.text).not.toContain('XYTE_MCP_TIMEOUT_MS');
    expect(result.content[0]?.text).not.toContain('several times');
  });

  it('writes nothing when the host logs every tool call itself', async () => {
    const http = stubHttp(() => ({ status: 201, data: { id: 'cmd1' } }));
    const result = await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http, toolCallsLoggedByHost: true })
    );

    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(stderr).toEqual([]);
  });

  it('writes nothing for a read, a refused write or a write that fails validation', async () => {
    const read = await apiReadTool.handler({ key: READ_KEY }, testContext());
    const readOnlyRefusal = await apiReadTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' } },
      testContext({ allowWrites: false })
    );
    const deleteWithoutConfirm = await apiWriteTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' } },
      testContext({ credentials: { partner: 'partner-key-abcdef123456' } })
    );
    const invalid = await apiWriteTool.handler({ key: WRITE_KEY, body: {} }, testContext());

    expect(read.isError).toBeUndefined();
    expect(readOnlyRefusal.isError).toBe(true);
    expect(readOnlyRefusal.content[0]?.text).toContain('read-only');
    expect(deleteWithoutConfirm.isError).toBe(true);
    expect(deleteWithoutConfirm.content[0]?.text).toContain('confirm');
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain('device_id');
    expect(stderr).toEqual([]);
  });

  it.each(['timeout', 'network'] as const)(
    'reports a write whose reply body was lost (%s) as accepted, and warns against repeating it',
    async (bodyLost) => {
      const lostReply = { status: 201, statusText: 'Created', data: undefined, bodyLost };
      const http = stubHttp(() => lostReply);
      const result = await apiWriteTool.handler(
        { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
        testContext({ http })
      );

      expect(result.isError).toBeUndefined();
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toMatch(new RegExp(` POST status=201 duration_ms=\\d+ body_lost=${bodyLost}\\n$`));

      const text = result.content[0]?.text;
      expect(text).toContain('201');
      expect(text).toMatch(/accepted the change/i);
      expect(text).toContain(bodyLost === 'timeout' ? 'it timed out' : 'the connection dropped');
      expect(text).toMatch(/(do not|don't|never)[^.]*(again|repeat)/i);
      expect(text).toMatch(/new id, are unknown/);

      const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, unknown>;
      expect(structured).toHaveProperty('data', null);
      expect(structured.warning).toEqual(expect.any(String));
      // Hosts validate against the declared schema, which must therefore name `warning`.
      expect(z.strictObject(apiWriteTool.outputSchema ?? {}).safeParse(structured).success).toBe(true);
    }
  );

  it.each([
    ['timeout', () => new ReadableStream<Uint8Array>({})],
    ['network', () => new ReadableStream<Uint8Array>({ start: (c) => c.error(new TypeError('terminated')) })]
  ] as const)('warns and logs body_lost=%s through the real client', async (reason, body) => {
    const http = createHttpClient({
      fetchImpl: async () => new Response(body(), { status: 201, statusText: 'Created' }),
      timeoutMs: 20
    });
    const result = await apiWriteTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ status: 201, data: null, warning: expect.any(String) });
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(new RegExp(` POST status=201 duration_ms=\\d+ body_lost=${reason}\\n$`));
  });

  it.each([
    ['POST', 'timeout', { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } }],
    ['POST', 'network', { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } }],
    ['PUT', 'timeout', { key: PUT_KEY, path: { id: 'g1' }, body: { name: 'g' } }],
    ['PUT', 'network', { key: PUT_KEY, path: { id: 'g1' }, body: { name: 'g' } }],
    ['DELETE', 'timeout', { key: DELETE_KEY, path: { device_id: 'd1' }, confirm: DELETE_KEY }],
    ['DELETE', 'network', { key: DELETE_KEY, path: { device_id: 'd1' }, confirm: DELETE_KEY }]
  ] as const)('says a %s with no answer (%s) may have gone through', async (method, kind, args) => {
    const http = stubHttp(() => new XyteError(kind, 'no answer'));
    const result = await apiWriteTool.handler(args, testContext({ http }));

    expect(result.isError).toBe(true);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(new RegExp(` ${method} status=error duration_ms=\\d+\\n$`));
    expect(result.content[0]?.text).toMatch(/may have gone through/i);
  });

  it.each([
    ['timeout', 'XYTE_MCP_TIMEOUT_MS', 'hub URL'],
    ['network', 'hub URL', 'XYTE_MCP_TIMEOUT_MS']
  ] as const)(
    'gives a failed read (%s) the advice that fits, and logs nothing',
    async (kind, advice, otherAdvice) => {
      const http = stubHttp(() => new XyteError(kind, 'no answer'));
      const result = await apiReadTool.handler({ key: READ_KEY }, testContext({ http }));

      expect(result.isError).toBe(true);
      expect(stderr).toEqual([]);
      expect(result.content[0]?.text).not.toMatch(/may have gone through/i);
      expect(result.content[0]?.text).not.toContain('several times');
      expect(result.content[0]?.text).toContain(advice);
      expect(result.content[0]?.text).not.toContain(otherAdvice);
    }
  );

  it.each([
    [WRITE_KEY, 408, true],
    [WRITE_KEY, 502, true],
    [DELETE_KEY, 503, true],
    [DELETE_KEY, 422, false],
    [READ_KEY, 503, false]
  ])('tells whether %s answered %i may have gone through: %s', async (key, status, mayHaveLanded) => {
    const http = stubHttp(() => new XyteHttpError(status, 'Failed', undefined, key));
    const result = key === READ_KEY
      ? await apiReadTool.handler({ key }, testContext({ http }))
      : await apiWriteTool.handler({ key, path: { device_id: 'd1' }, confirm: key }, testContext({ http }));

    expect(http.calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(/may have gone through/.test(result.content[0]?.text ?? '')).toBe(mayHaveLanded);
  });

  it.each([
    ['has its own hint', new XyteError('timeout', 'no answer', ['own hint'])],
    ['is not a lost answer', new XyteError('config', 'never sent')]
  ])(
    'does not say a write may have gone through when the error %s',
    async (_case, failure) => {
      const http = stubHttp(() => failure);
      const args = { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } };
      const result = await apiWriteTool.handler(args, testContext({ http }));

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain([failure.message, ...failure.hints].at(-1));
      expect(result.content[0]?.text).not.toMatch(/may have gone through/i);
    }
  );
});

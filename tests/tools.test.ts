import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { apiCallTool } from '../src/tools/api-call.js';
import { endpointDescribeTool } from '../src/tools/endpoint-describe.js';
import { endpointsListTool } from '../src/tools/endpoints-list.js';
import { createHttpClient } from '../src/http/client.js';
import { XyteError, XyteHttpError } from '../src/http/errors.js';
import { REDACTED } from '../src/redact.js';
import { stubHttp, testContext } from './support/context.js';

const READ_KEY = 'organization.devices.getDevices';
const WRITE_KEY = 'organization.commands.sendCommand';
const PUT_KEY = 'organization.groups.updateGroup';
const DELETE_KEY = 'organization.devices.deleteDevice';

describe('xyte_endpoints_list', () => {
  it('returns compact rows and a total', async () => {
    // Handlers may be sync or async; awaiting covers both.
    const result = await endpointsListTool.handler({}, testContext());
    const structured = result.structuredContent as { count: number; endpoints: unknown[] };
    expect(structured.count).toBeGreaterThan(50);
    expect(structured.endpoints).toHaveLength(structured.count);
    expect(result.isError).toBeUndefined();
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

  it('is annotated read-only', () => {
    expect(endpointsListTool.annotations(testContext()).readOnlyHint).toBe(true);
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

  it('says a mutating endpoint will be refused when read-only', async () => {
    const result = await endpointDescribeTool.handler(
      { key: WRITE_KEY },
      testContext({ allowWrites: false })
    );
    expect(result.content[0]?.text).toContain('running read-only');
  });

  it('says writes are enabled for a mutating endpoint under the default posture', async () => {
    const result = await endpointDescribeTool.handler({ key: WRITE_KEY }, testContext());
    expect(result.content[0]?.text).toContain('Writes are enabled');
  });

  it('tells the caller to pass confirm for a DELETE when writes are on', async () => {
    const context = testContext({ allowWrites: true });
    const result = await endpointDescribeTool.handler(
      { key: 'organization.devices.deleteDevice' },
      context
    );
    const structured = result.structuredContent as { requiresConfirm: boolean };
    expect(structured.requiresConfirm).toBe(true);
    expect(result.content[0]?.text).toContain('confirm:');
  });
});

describe('xyte_api_call', () => {
  it('sends nothing for a confirmed DELETE whose path value is ".."', async () => {
    // The confirm is valid for Cancel Command, so only the path check stops a Delete Device.
    const http = stubHttp(() => ({ data: {} }));
    const key = 'organization.commands.cancelCommand';
    const result = await apiCallTool.handler(
      { key, path: { device_id: 'abc', command_id: '..' }, confirm: key },
      testContext({ http, allowWrites: true })
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('"command_id" cannot be ".."');
    expect(result.content[0]?.text).toContain('do not guess one');
    expect(http.calls).toHaveLength(0);
  });

  it('calls a read endpoint and returns the payload', async () => {
    const http = stubHttp(() => ({ status: 200, data: { devices: [{ id: 'd1' }] } }));
    const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));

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
    const result = await apiCallTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http, allowWrites: false })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('read-only');
    expect(http.calls).toHaveLength(0);
  });

  it('performs the mutating call under the default write posture', async () => {
    const http = stubHttp(() => ({ status: 201, data: { id: 'cmd1' } }));
    const result = await apiCallTool.handler(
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
    const result = await apiCallTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' }, confirm: 'partner.coupons.deleteCoupon' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(result.isError).toBeUndefined();
    const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, unknown>;
    expect(structured).toHaveProperty('data', null);
    expect(structured).not.toHaveProperty('warning');
    expect(result.content[0]?.text).not.toContain('did not arrive');
    expect(z.object(apiCallTool.outputSchema ?? {}).safeParse(structured).success).toBe(true);
  });

  it('hints that the endpoint is missing on this hub when the hub does not know the path', async () => {
    const http = stubHttp(
      () => new XyteHttpError(404, 'Not Found', { error: 'Requested path /core/v1/partner/coupons does not exist' }, 'partner.coupons.getCoupons')
    );
    const result = await apiCallTool.handler(
      { key: 'partner.coupons.getCoupons' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('not available on this hub');
    expect(result.content[0]?.text).not.toContain('the resource may not exist');
  });

  it('refuses an unknown endpoint with suggestions', async () => {
    const result = await apiCallTool.handler({ key: 'organization.devices.list' }, testContext());
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Unknown endpoint key');
  });

  it('surfaces a validation failure without calling out', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const result = await apiCallTool.handler(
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
    const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('401');
    expect(result.content[0]?.text).toContain('revoked');
  });

  it('does not print "undefined" for an HTTP error with no body', async () => {
    const http = stubHttp(() => new XyteHttpError(502, 'Bad Gateway', undefined, READ_KEY));
    const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('502');
    expect(result.content[0]?.text).not.toContain('undefined');
    expect(result.content[0]?.text).toContain('no error body received');
  });

  it('never echoes the API key back, even if the API returns it', async () => {
    const secret = 'org-key-abcdef123456';
    const http = stubHttp(() => ({ data: { echoed: secret, api_key: 'something' } }));
    const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));

    const text = JSON.stringify(result);
    expect(text).not.toContain(secret);
    const structured = result.structuredContent as { data: Record<string, unknown> };
    expect(structured.data.echoed).toBe(REDACTED);
    expect(structured.data.api_key).toBe(REDACTED);
  });

  it('flips its annotations with the write policy', () => {
    expect(apiCallTool.annotations(testContext({ allowWrites: false }))).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false
    });
    expect(apiCallTool.annotations(testContext({ allowWrites: true }))).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true
    });
  });
});

describe('xyte_api_call write log line', () => {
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
    await apiCallTool.handler(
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
    await apiCallTool.handler(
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
    await apiCallTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } },
      testContext({ http })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ POST status=error duration_ms=\d+\n$/);
  });

  it('logs a 204 DELETE with its status', async () => {
    const http = stubHttp(() => ({ status: 204, statusText: 'No Content', data: undefined }));
    await apiCallTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' }, confirm: 'partner.coupons.deleteCoupon' },
      testContext({ http, credentials: { partner: 'partner-key-abcdef123456' } })
    );

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/ write partner\.coupons\.deleteCoupon DELETE status=204 duration_ms=\d+\n$/);
  });

  it('writes nothing for a read, a refused write or a write that fails validation', async () => {
    const read = await apiCallTool.handler({ key: READ_KEY }, testContext());
    const readOnlyRefusal = await apiCallTool.handler(
      { key: WRITE_KEY, path: { device_id: 'd1' }, body: {} },
      testContext({ allowWrites: false })
    );
    const deleteWithoutConfirm = await apiCallTool.handler(
      { key: 'partner.coupons.deleteCoupon', path: { id: 'c1' } },
      testContext({ credentials: { partner: 'partner-key-abcdef123456' } })
    );
    const invalid = await apiCallTool.handler({ key: WRITE_KEY, body: {} }, testContext());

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
      const result = await apiCallTool.handler(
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
      expect(z.strictObject(apiCallTool.outputSchema ?? {}).safeParse(structured).success).toBe(true);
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
    const result = await apiCallTool.handler(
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
    const result = await apiCallTool.handler(args, testContext({ http }));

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
      const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));

      expect(result.isError).toBe(true);
      expect(stderr).toEqual([]);
      expect(result.content[0]?.text).not.toMatch(/may have gone through/i);
      expect(result.content[0]?.text).toContain('already tried several times');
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
    const args = key === READ_KEY ? { key } : { key, path: { device_id: 'd1' }, confirm: key };
    const result = await apiCallTool.handler(args, testContext({ http }));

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
      const result = await apiCallTool.handler(args, testContext({ http }));

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain([failure.message, ...failure.hints].at(-1));
      expect(result.content[0]?.text).not.toMatch(/may have gone through/i);
    }
  );
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { apiCallTool } from '../src/tools/api-call.js';
import { endpointDescribeTool } from '../src/tools/endpoint-describe.js';
import { endpointsListTool } from '../src/tools/endpoints-list.js';
import { XyteError, XyteHttpError } from '../src/http/errors.js';
import { REDACTED } from '../src/redact.js';
import { stubHttp, testContext } from './support/context.js';

const READ_KEY = 'organization.devices.getDevices';
const WRITE_KEY = 'organization.commands.sendCommand';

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
    expect(result.content[0]?.text).not.toContain('instead');
  });

  it('names the separate confirm for deleting an Edge with its devices', async () => {
    const result = await endpointDescribeTool.handler(
      { key: 'organization.edges.deleteEdge' },
      testContext({ allowWrites: true })
    );
    expect(result.content[0]?.text).toContain('confirm: "organization.edges.deleteEdge" to run it');
    expect(result.content[0]?.text).toContain(
      'confirm: "organization.edges.deleteEdge:delete_devices" instead'
    );
  });
});

describe('xyte_api_call', () => {
  it('calls a read endpoint and returns the payload', async () => {
    const http = stubHttp(() => ({ status: 200, data: { devices: [{ id: 'd1' }] } }));
    const result = await apiCallTool.handler({ key: READ_KEY }, testContext({ http }));

    expect(result.isError).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.method).toBe('GET');
    const structured = result.structuredContent as { status: number; data: unknown };
    expect(structured.status).toBe(200);
    expect(structured.data).toEqual({ devices: [{ id: 'd1' }] });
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

describe('xyte_api_call hints after a failed write', () => {
  const DELETE_EDGE = 'organization.edges.deleteEdge';
  const WRITE_CALL = { key: WRITE_KEY, path: { device_id: 'd1' }, body: { name: 'reboot' } };
  const MAY_HAVE_LANDED = 'may still be running or already done';

  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([422, 400])('asks for a new yes when a delete is refused with %s', async (status) => {
    const http = stubHttp(
      () => new XyteHttpError(status, 'Refused', { error: 'Pass delete_devices=true' }, DELETE_EDGE)
    );
    const result = await apiCallTool.handler(
      { key: DELETE_EDGE, path: { edge_id: 'e1' }, confirm: DELETE_EDGE },
      testContext({ http })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('get a new explicit yes');
    expect(result.content[0]?.text).toContain(`xyte_endpoint_describe on ${DELETE_EDGE}`);
  });

  it.each([{ query: { delete_devices: true } }, { body: { delete_devices: true } }])(
    'sends nothing when the plain confirm is used to delete the devices too: %j',
    async (args) => {
      const http = stubHttp(() => ({ status: 200, data: { success: true } }));
      const call = { key: DELETE_EDGE, path: { edge_id: 'e1' }, ...args };

      const refused = await apiCallTool.handler({ ...call, confirm: DELETE_EDGE }, testContext({ http }));
      expect(refused.isError).toBe(true);
      expect(http.calls).toHaveLength(0);

      const allowed = await apiCallTool.handler(
        { ...call, confirm: `${DELETE_EDGE}:delete_devices` },
        testContext({ http })
      );
      expect(allowed.isError).toBeUndefined();
      expect(http.calls).toHaveLength(1);
      expect(`${http.calls[0]?.url} ${http.calls[0]?.body}`).toContain('delete_devices');
    }
  );

  it('does not ask for a new yes when another write is refused', async () => {
    const http = stubHttp(() => new XyteHttpError(422, 'Refused', {}, WRITE_KEY));
    const result = await apiCallTool.handler(WRITE_CALL, testContext({ http }));

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('get a new explicit yes');
  });

  const failures = [
    ['timeout', new XyteError('timeout', 'no response')],
    ['network', new XyteError('network', 'no response')],
    ['a connection dropped mid-response', new TypeError('terminated')],
    ['408', new XyteHttpError(408, 'Request Timeout', null, WRITE_KEY)],
    ['500', new XyteHttpError(500, 'Internal Server Error', null, WRITE_KEY)],
    ['502', new XyteHttpError(502, 'Bad Gateway', null, WRITE_KEY)],
    ['504', new XyteHttpError(504, 'Gateway Timeout', null, WRITE_KEY)]
  ] as const;

  it.each(failures)('says a write may have landed after %s', async (_name, error) => {
    const result = await apiCallTool.handler(WRITE_CALL, testContext({ http: stubHttp(() => error) }));

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MAY_HAVE_LANDED);
  });

  it.each(failures)('does not say so for a read after %s', async (_name, error) => {
    const result = await apiCallTool.handler(
      { key: READ_KEY },
      testContext({ http: stubHttp(() => error) })
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain(MAY_HAVE_LANDED);
  });

  it('does not say so when hub refused the write', async () => {
    const http = stubHttp(() => new XyteHttpError(422, 'Refused', {}, WRITE_KEY));
    const result = await apiCallTool.handler(WRITE_CALL, testContext({ http }));

    expect(result.content[0]?.text).not.toContain(MAY_HAVE_LANDED);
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
});

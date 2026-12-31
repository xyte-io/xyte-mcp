import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn<typeof fetch>();
const trace = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv('XYTE_MCP_CORALOGIX_KEY', 'test-ingest-key');
  vi.stubEnv('XYTE_MCP_CORALOGIX_APPLICATION', 'test-mcp');
  vi.stubGlobal('fetch', send.mockReset().mockResolvedValue(new Response()));
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('operational event export', () => {
  it.each([
    ['XYTE_MCP_CORALOGIX_KEY', ''],
    ['XYTE_MCP_CORALOGIX_APPLICATION', '  '],
    ['XYTE_MCP_CORALOGIX_APPLICATION', 'https://elsewhere.example'],
    ['XYTE_MCP_CORALOGIX_APPLICATION', 'test-ingest-key']
  ])('writes only to stderr when %s is missing or unsafe', async (name, value) => {
    vi.stubEnv(name, value);
    const { logEvent } = await import('../src/log-event.js');
    logEvent('mcp_request', { request_id: trace });
    expect(process.stderr.write).toHaveBeenCalledWith(JSON.stringify({ event: 'mcp_request', request_id: trace }) + '\n');
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).not.toHaveBeenCalled();
  });

  it('batches only approved events and fields, preserving the original occurrence time', async () => {
    const { logEvent } = await import('../src/log-event.js');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const timestamp = Date.now();
    const request = {
      user: trace, organization: trace, request_id: trace, connection: '1', client: 'copilot',
      method: 'tools/call', stage: 'sdk', status: 200, outcome: 'error', handled: false,
      validation_reason: 'wrong_type', validation_field: 'query.status', expected_type: 'string',
      reason: 'invalid_arguments', duration_ms: 7, rpc_code: -32602, tool: 'xyte_api_read'
    };
    logEvent('mcp_request', { ...request, arguments: 'discard', token: 'discard', body: 'discard' });
    logEvent('tool_call', { tool: 'xyte_count_devices', endpoint: 'organization.getOrganizationInfo', request_id: trace,
      error_code: 'discard', hub_requests: 1.5, has_total_count: 'true', projected: 'discard' });
    const rejection = { validation_field: 'fields', validation_reason: 'unsupported_fields', hub_requests: 1, has_total_count: false, projected: true };
    logEvent('tool_call', { ...rejection, fields: 'discard', total_count: 7 });
    logEvent('sign_in', { outcome: 'failed', client: 'copilot', live_sign_ins: 1 });
    logEvent('hub_refresh', { hub_status: 401, error_code: 'ECONNREFUSED' });
    logEvent('revoke', { reason: 'client', client: 'discard' });
    logEvent('mcp_request', {
      client: 'caller', organization: 'x@example.com', user: '10.0.0.1', connection: 'xmcp_123',
      endpoint: 'organization.invalid', validation_field: 'query.private', stage: 'discard',
      method: 'private', reason: 'discard', duration_ms: Infinity, status: '200', handled: 'true'
    });
    logEvent('process_crash', { stack: 'discard' });
    logEvent('future', { request_id: trace });
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(send).toHaveBeenCalledOnce();
    const [url, options] = send.mock.calls[0]!;
    expect(url).toBe('https://ingress.eu1.coralogix.com/logs/v1/singles');
    expect(options).toMatchObject({
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer test-ingest-key', 'Content-Type': 'application/json' }
    });
    expect(timeout).toHaveBeenCalledWith(2000);
    expect(options?.signal).toBe(timeout.mock.results[0]!.value);
    expect(JSON.parse(String(options?.body))).toEqual([
      { event: 'mcp_request', ...request },
      { event: 'tool_call', tool: 'xyte_count_devices', endpoint: 'organization.getOrganizationInfo', request_id: trace },
      { event: 'tool_call', ...rejection },
      { event: 'sign_in', outcome: 'failed' },
      { event: 'hub_refresh', hub_status: 401 },
      { event: 'revoke', reason: 'client' },
      { event: 'mcp_request' }
    ].map((text) => ({ applicationName: 'test-mcp', subsystemName: 'web', timestamp, severity: 3, text })));
  });

  it('bounds the pending batch while a request stalls and resumes without retrying or logging details', async () => {
    const { logEvent } = await import('../src/log-event.js');
    let fail!: (error: Error) => void;
    send.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    send.mockResolvedValueOnce(new Response('private', { status: 403 }));
    logEvent('mcp_request', { request_id: trace });
    await vi.advanceTimersByTimeAsync(250);
    for (let i = 0; i < 120; i++) logEvent('sign_in', { outcome: 'denied' });
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledOnce();
    fail(new Error('private test-ingest-key'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(2);
    const batch = JSON.parse(String(send.mock.calls[1]![1]?.body));
    expect(batch).toHaveLength(100);
    expect(JSON.stringify(batch)).not.toContain(trace);
    const logs = vi.mocked(process.stderr.write).mock.calls.map(([s]) => String(s)).join('');
    expect(logs).not.toMatch(/private|test-ingest-key/);
    expect(logs.match(/Coralogix export dropped/g)).toHaveLength(1);
  });
});

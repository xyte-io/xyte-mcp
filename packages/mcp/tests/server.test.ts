import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { XyteError, XyteHttpError } from '../src/http/errors.js';
import { createServer, TOOLS, type ToolCallRecord } from '../src/server.js';
import { textResult, type AnyToolDefinition } from '../src/tools/types.js';
import { stubHttp, testContext } from './support/context.js';
import type { ToolContext } from '../src/context.js';
import type { HttpRequest } from '../src/http/client.js';

/** One tool call over an in-memory MCP connection. */
async function callTool(server: McpServer, name: string, args: Record<string, unknown>): Promise<void> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

/** One tool call; returns what the hook saw. */
async function callWithHook(
  context: ToolContext,
  name: string,
  args: Record<string, unknown>
): Promise<ToolCallRecord[]> {
  const records: ToolCallRecord[] = [];
  await callTool(createServer(context, { onToolCall: (record) => records.push(record) }), name, args);
  return records;
}

/** Runs `run` with an extra test-only tool registered next to the real ones. */
async function withTestTool<T>(
  handler: AnyToolDefinition['handler'],
  run: () => Promise<T>
): Promise<T> {
  TOOLS.push({
    name: 'test_tool',
    title: 'Test tool',
    description: 'test only',
    inputSchema: {},
    annotations: () => ({}),
    handler
  });
  try {
    return await run();
  } finally {
    TOOLS.pop();
  }
}

function hubRequest(endpointKey: string): HttpRequest {
  return { method: 'GET', url: 'https://hub.invalid/x', headers: {}, endpointKey };
}

describe('createServer onToolCall', () => {
  it('reports the tool, the hub endpoint and its status for a successful call', async () => {
    const records = await callWithHook(testContext(), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevices',
        status: 200,
        isError: false,
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('reports the hub status of a failed call as an error', async () => {
    const http = stubHttp(() => new XyteHttpError(429, 'Too Many Requests', {}, 'k'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevices',
        status: 429,
        isError: true,
        reason: 'http',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('reports no endpoint or status when the tool makes no hub call', async () => {
    const records = await callWithHook(testContext(), 'xyte_endpoints_list', {});
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ tool: 'xyte_endpoints_list', isError: false });
    expect(records[0]!.endpoint).toBeUndefined();
    expect(records[0]!.status).toBeUndefined();
  });

  it('reports a network error as an error with the endpoint and no status', async () => {
    const http = stubHttp(() => new XyteError('network', 'connection reset'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      tool: 'xyte_api_call',
      endpoint: 'organization.devices.getDevices',
      isError: true,
      reason: 'network'
    });
    expect(records[0]!.status).toBeUndefined();
  });

  it('reports the last of several hub requests, with its status', async () => {
    const http = stubHttp((request) => ({ status: request.endpointKey === 'first' ? 200 : 204 }));
    const records = await withTestTool(
      async (_args, context) => {
        await context.http.request(hubRequest('first'));
        await context.http.request(hubRequest('second'));
        return textResult('done');
      },
      () => callWithHook(testContext({ http }), 'test_tool', {})
    );
    expect(records).toMatchObject([{ endpoint: 'second', status: 204, isError: false }]);
  });

  it('drops the earlier status when the last hub request gets no answer', async () => {
    const http = stubHttp((request) =>
      request.endpointKey === 'first' ? { status: 200 } : new XyteError('timeout', 'timed out')
    );
    const records = await withTestTool(
      async (_args, context) => {
        await context.http.request(hubRequest('first'));
        await context.http.request(hubRequest('second')).catch(() => undefined);
        return textResult('done');
      },
      () => callWithHook(testContext({ http }), 'test_tool', {})
    );
    expect(records).toHaveLength(1);
    expect(records[0]!.endpoint).toBe('second');
    expect(records[0]!.status).toBeUndefined();
  });

  it('still reports a call whose handler throws, as an error', async () => {
    const records = await withTestTool(
      async (_args, context) => {
        await context.http.request(hubRequest('first'));
        throw new Error('handler bug');
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toMatchObject([
      { tool: 'test_tool', endpoint: 'first', status: 200, isError: true, reason: 'exception' }
    ]);
  });

  it('reports the kind of a XyteError a handler throws as the reason', async () => {
    const records = await withTestTool(
      async () => {
        throw new XyteError('config', 'no key');
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toMatchObject([{ tool: 'test_tool', isError: true, reason: 'config' }]);
  });

  it('keeps the endpoint a handler reported before it threw, but takes the reason and code from the throw', async () => {
    const records = await withTestTool(
      async (_args, context) => {
        context.recordToolFailure?.({ reason: 'http', endpoint: 'organization.devices.getDevice', errorCode: 'x_y' });
        throw new Error('boom');
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([
      {
        tool: 'test_tool',
        endpoint: 'organization.devices.getDevice',
        isError: true,
        reason: 'exception',
        errorCode: 'Error',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('reports a thrown non-Error value as exception, with no error code', async () => {
    const records = await withTestTool(
      async () => {
        throw 'boom';
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([
      { tool: 'test_tool', isError: true, reason: 'exception', durationMs: expect.any(Number) }
    ]);
  });

  it('drops what a handler reported before it returned a success result', async () => {
    const records = await withTestTool(
      async (_args, context) => {
        context.recordToolFailure?.({ reason: 'http', endpoint: 'organization.devices.getDevice', errorCode: 'x_y' });
        return textResult('ok');
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([{ tool: 'test_tool', isError: false, durationMs: expect.any(Number) }]);
  });

  it('gives an error result with no reported failure the reason exception', async () => {
    const records = await withTestTool(
      async () => ({ content: [{ type: 'text', text: 'no' }], isError: true }),
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([
      { tool: 'test_tool', isError: true, reason: 'exception', durationMs: expect.any(Number) }
    ]);
  });

  it('leaves out a well-formed error code reported with a reason other than http or exception', async () => {
    const records = await withTestTool(
      async (_args, context) => {
        context.recordToolFailure?.({ reason: 'validation', errorCode: 'well_formed' });
        return { content: [{ type: 'text', text: 'no' }], isError: true };
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([
      { tool: 'test_tool', isError: true, reason: 'validation', durationMs: expect.any(Number) }
    ]);
  });

  it('derives the error code of a thrown error the same way as a reported one', async () => {
    const cases: Array<[Error, Partial<ToolCallRecord>]> = [
      [
        new XyteHttpError(403, 'Forbidden', { error_code: 'no_access_to_resource' }, 'k'),
        { reason: 'http', errorCode: 'no_access_to_resource' }
      ],
      [new XyteHttpError(400, 'Bad Request', { error_code: 'Free Text' }, 'k'), { reason: 'http' }],
      [Object.assign(new Error('password for role x failed'), { code: '28P01' }), { reason: 'exception', errorCode: '28P01' }],
      [new TypeError('x is undefined'), { reason: 'exception', errorCode: 'TypeError' }],
      [new XyteError('config', 'no key'), { reason: 'config' }]
    ];
    for (const [thrown, expected] of cases) {
      const records = await withTestTool(
        async () => {
          throw thrown;
        },
        () => callWithHook(testContext(), 'test_tool', {})
      );
      expect(records).toEqual([
        { tool: 'test_tool', isError: true, ...expected, durationMs: expect.any(Number) }
      ]);
    }
  });

  it('keeps a reported endpoint only when it is a catalog key, and an error code only when it is an identifier', async () => {
    const records = await withTestTool(
      async (_args, context) => {
        context.recordToolFailure?.({ reason: 'http', endpoint: 'not.a.catalog.key', errorCode: 'Device Not Found!' });
        return { content: [{ type: 'text', text: 'no' }], isError: true };
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toEqual([
      { tool: 'test_tool', isError: true, reason: 'http', durationMs: expect.any(Number) }
    ]);
  });
});

describe('createServer onToolCall: failure reasons', () => {
  it.each(['xyte_api_call', 'xyte_endpoint_describe'])(
    'reports an unknown key from %s as unknown-endpoint, never echoing the key',
    async (tool) => {
      const records = await callWithHook(testContext(), tool, { key: 'organization.devices.secret-ish-typo' });
      expect(records).toEqual([
        { tool, isError: true, reason: 'unknown-endpoint', durationMs: expect.any(Number) }
      ]);
      expect(JSON.stringify(records)).not.toContain('secret-ish-typo');
    }
  );

  it('reports a write-policy refusal as write-blocked, with the refused endpoint', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const records = await callWithHook(testContext({ http, allowWrites: false }), 'xyte_api_call', {
      key: 'organization.devices.deleteDevice',
      path: { device_id: 'd1' },
      confirm: 'organization.devices.deleteDevice'
    });
    expect(http.calls).toHaveLength(0);
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.deleteDevice',
        isError: true,
        reason: 'write-blocked',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('reports an argument refused before any hub call as validation, with the endpoint', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevice',
      path: { device_id: '../users' }
    });
    expect(http.calls).toHaveLength(0);
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevice',
        isError: true,
        reason: 'validation',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it("reports a hub 4xx as http, with the hub's error_code", async () => {
    const http = stubHttp(
      () => new XyteHttpError(403, 'Forbidden', { error_code: 'no_access_to_resource', message: 'nope' }, 'k')
    );
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevices',
        status: 403,
        isError: true,
        reason: 'http',
        errorCode: 'no_access_to_resource',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('keeps a hub error_code of exactly 64 characters', async () => {
    const errorCode = 'a'.repeat(64);
    const http = stubHttp(() => new XyteHttpError(400, 'Bad Request', { error_code: errorCode }, 'k'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toMatchObject([{ status: 400, reason: 'http', errorCode }]);
  });

  it.each([
    ['free text', 'Device Not Found!'],
    ['too long', 'a'.repeat(65)],
    ['not lowercase snake', 'NoAccess'],
    ['not starting with a letter', '1_no_access'],
    ['not a string', 42]
  ])('leaves out an error_code that is not an identifier (%s)', async (_label, errorCode) => {
    const http = stubHttp(() => new XyteHttpError(400, 'Bad Request', { error_code: errorCode }, 'k'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toMatchObject([{ status: 400, reason: 'http' }]);
    expect(records[0]!.errorCode).toBeUndefined();
  });

  it('reports a hub 502 with an HTML body as http, with no error code and no body text', async () => {
    const http = stubHttp(
      () => new XyteHttpError(502, 'Bad Gateway', '<html><body>upstream-body-text</body></html>', 'k')
    );
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevices',
        status: 502,
        isError: true,
        reason: 'http',
        durationMs: expect.any(Number)
      }
    ]);
    expect(JSON.stringify(records)).not.toContain('upstream-body-text');
  });

  it('reports a hub call that timed out as timeout, with no status', async () => {
    const http = stubHttp(() => new XyteError('timeout', 'timed out'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'organization.devices.getDevices',
        isError: true,
        reason: 'timeout',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it('reports a non-Xyte error from the hub client as exception', async () => {
    const http = stubHttp(() => new Error('socket hang up'));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'organization.devices.getDevices'
    });
    expect(records).toMatchObject([
      { endpoint: 'organization.devices.getDevices', isError: true, reason: 'exception' }
    ]);
  });

  it("adds a non-Xyte error's own code (a SQLSTATE, an errno), never its message", async () => {
    const withCode = (code: unknown) => Object.assign(new Error('password for role x failed'), { code });
    for (const [code, expected] of [
      ['28P01', '28P01'],
      ['ECONNRESET', 'ECONNRESET'],
      // A code that is not an identifier, or none at all: the class name, so a bug is visible.
      ['not a code!', 'Error'],
      ['ERR-SOMETHING', 'Error'],
      ['some.code', 'Error'],
      ['A'.repeat(65), 'Error'],
      [42, 'Error']
    ] as const) {
      const http = stubHttp(() => withCode(code));
      const [record] = await callWithHook(testContext({ http }), 'xyte_api_call', {
        key: 'organization.devices.getDevices'
      });
      expect(record).toMatchObject({ reason: 'exception' });
      expect(record!.errorCode).toBe(expected);
      expect(JSON.stringify(record)).not.toContain('password');
    }
  });

  it('reports a partner endpoint with no partner key as config, with the endpoint', async () => {
    const http = stubHttp(() => ({ data: {} }));
    const records = await callWithHook(testContext({ http }), 'xyte_api_call', {
      key: 'partner.coupons.getCoupons'
    });
    expect(http.calls).toHaveLength(0);
    expect(records).toEqual([
      {
        tool: 'xyte_api_call',
        endpoint: 'partner.coupons.getCoupons',
        isError: true,
        reason: 'config',
        durationMs: expect.any(Number)
      }
    ]);
  });

  it("keeps the endpoint of the hub request the wrapper saw over the one a tool reports", async () => {
    const records = await withTestTool(
      async (_args, context) => {
        await context.http.request(hubRequest('organization.devices.getDevices'));
        context.recordToolFailure?.({ reason: 'validation', endpoint: 'organization.devices.getDevice' });
        return { content: [{ type: 'text', text: 'no' }], isError: true };
      },
      () => callWithHook(testContext(), 'test_tool', {})
    );
    expect(records).toMatchObject([
      { endpoint: 'organization.devices.getDevices', status: 200, reason: 'validation' }
    ]);
  });
});

describe('createServer write log line', () => {
  const WRITE = { key: 'organization.commands.sendCommand', path: { device_id: 'd1' }, body: { name: 'reboot' } };

  async function writeLines(hooks: boolean): Promise<string[]> {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const context = testContext({ http: stubHttp(() => ({ status: 201, data: {} })) });
      const server = hooks ? createServer(context, { onToolCall: () => undefined }) : createServer(context);
      await callTool(server, 'xyte_api_call', WRITE);
    } finally {
      spy.mockRestore();
    }
    return lines.filter((line) => line.includes('] write '));
  }

  it('leaves the write to the host when it logs every tool call (the hosted server)', async () => {
    expect(await writeLines(true)).toEqual([]);
  });

  it('writes the line itself without a hook (stdio)', async () => {
    expect(await writeLines(false)).toHaveLength(1);
  });
});

describe('createServer without hooks', () => {
  it('hands the handler the original hub client', async () => {
    const context = testContext();
    let seen: unknown;
    await withTestTool(
      (_args, handlerContext) => {
        seen = handlerContext.http;
        return textResult('done');
      },
      () => callTool(createServer(context), 'test_tool', {})
    );
    expect(seen).toBe(context.http);
  });
});

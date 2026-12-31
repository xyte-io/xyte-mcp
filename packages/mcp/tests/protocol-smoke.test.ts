import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { allEndpoints } from '../src/catalog/catalog.js';

/**
 * Drives a real server process over stdio, exercising the actual protocol
 * framing rather than calling handlers directly.
 *
 * Also asserts the property that is easy to break and fatal in production: only
 * JSON-RPC ever reaches stdout.
 */

const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class ServerHarness {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  readonly stdoutLines: string[] = [];
  readonly stderr: string[] = [];
  private readonly waiters = new Map<number, (response: JsonRpcResponse) => void>();

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [DIST_ENTRY], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    }) as ChildProcessWithoutNullStreams;

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf('\n');
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line) this.handleLine(line);
        index = this.buffer.indexOf('\n');
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.stderr.push(chunk));
  }

  private handleLine(line: string): void {
    this.stdoutLines.push(line);
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return; // Non-JSON on stdout is asserted against separately.
    }
    const waiter = this.waiters.get(parsed.id);
    if (waiter) {
      this.waiters.delete(parsed.id);
      waiter(parsed);
    }
  }

  send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(id: number, method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${method}\nstderr: ${this.stderr.join('')}`)),
        10_000
      );
      this.waiters.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    });
  }

  async handshake(): Promise<JsonRpcResponse> {
    const response = await this.request(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'xyte-mcp-test', version: '0.0.0' }
    });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return response;
  }

  kill(): void {
    this.child.kill('SIGKILL');
  }
}

let harness: ServerHarness | undefined;

function start(env: Record<string, string> = {}): ServerHarness {
  harness = new ServerHarness({
    XYTE_ORG_API_KEY: 'org-key-abcdef123456',
    XYTE_PARTNER_API_KEY: '',
    ...env
  });
  return harness;
}

beforeAll(() => {
  if (!existsSync(DIST_ENTRY)) {
    throw new Error(`Build first: ${DIST_ENTRY} is missing (npm run build).`);
  }
});

afterEach(() => {
  harness?.kill();
  harness = undefined;
});

describe('stdio protocol', () => {
  it('completes the initialize handshake', async () => {
    const server = start();
    const response = await server.handshake();

    expect(response.error).toBeUndefined();
    expect(response.result?.protocolVersion).toBeDefined();
    expect(response.result?.serverInfo).toMatchObject({ name: 'xyte-mcp' });
    // Writes are the default posture, and the host is told so.
    expect(response.result?.instructions).toContain('ENABLED');
    // D4: no destructive change or removal before the user's own yes in the conversation.
    expect(response.result?.instructions).toContain("explicit yes");
    expect(response.result?.instructions).toContain('already exists');
    expect(response.result?.instructions).toContain('any removal or any change to something active or scheduled');
    expect(response.result?.instructions).toContain('API times are UTC');
    expect(response.result?.instructions).toContain('Before you propose any DELETE or removal');
    expect(response.result?.instructions).toContain('no ids');
    expect(response.result?.instructions).toContain('do not pre-encode "+" as "%2B"');
    expect(response.result?.instructions).not.toMatch(/approving an order|live coupon|tag off an organization/);
    expect(response.result?.instructions).not.toContain('XYTE_');
  });

  it('advertises exactly the four tools by default, with schemas', async () => {
    const server = start();
    await server.handshake();
    const response = await server.request(2, 'tools/list');

    const tools = response.result?.tools as Array<{
      name: string;
      inputSchema: { type: string; properties?: Record<string, unknown> };
      annotations?: Record<string, unknown>;
    }>;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'xyte_api_read',
      'xyte_api_write',
      'xyte_endpoint_describe',
      'xyte_endpoints_list'
    ]);

    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }

    const read = tools.find((tool) => tool.name === 'xyte_api_read');
    expect(Object.keys(read?.inputSchema.properties ?? {}).sort()).toEqual(['key', 'path', 'query']);
    expect(read?.annotations?.readOnlyHint).toBe(true);
    expect(read?.annotations?.destructiveHint).toBe(false);

    const write = tools.find((tool) => tool.name === 'xyte_api_write');
    expect(write?.inputSchema.properties).toHaveProperty('key');
    // The host should be told the tool can mutate, so it prompts.
    expect(write?.annotations?.readOnlyHint).toBe(false);
    expect(write?.annotations?.destructiveHint).toBe(true);
    const confirm = write?.inputSchema.properties?.confirm as { description?: string };
    expect(confirm.description).toContain('explicit yes');
  });

  it('advertises only the three lookup tools when read-only', async () => {
    const server = start({ XYTE_MCP_READ_ONLY: '1' });
    await server.handshake();
    const response = await server.request(2, 'tools/list');
    const tools = response.result?.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'xyte_api_read',
      'xyte_endpoint_describe',
      'xyte_endpoints_list'
    ]);
  });

  it('answers xyte_api_write as an unknown tool when read-only', async () => {
    const server = start({ XYTE_MCP_READ_ONLY: '1' });
    await server.handshake();
    const response = await server.request(3, 'tools/call', {
      name: 'xyte_api_write',
      arguments: { key: 'organization.commands.sendCommand', path: { device_id: 'd1' }, body: {} }
    });
    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Tool xyte_api_write not found');
  });

  it.each<{ env: Record<string, string>; scopes: string[]; writes: boolean }>([
    { env: {}, scopes: ['organization'], writes: true },
    { env: { XYTE_MCP_READ_ONLY: '1' }, scopes: ['organization'], writes: false },
    { env: { XYTE_ORG_API_KEY: '', XYTE_PARTNER_API_KEY: 'partner-key' }, scopes: ['partner'], writes: true },
    { env: { XYTE_PARTNER_API_KEY: 'partner-key' }, scopes: ['organization', 'partner'], writes: true }
  ])('discovers only configured scopes over stdio ($scopes, writes: $writes)', async ({ env, scopes, writes }) => {
    const expected = allEndpoints().filter((endpoint) =>
      scopes.includes(endpoint.authScope) && (writes || !endpoint.mutating)
    );
    const server = start(env);
    const init = await server.handshake();
    expect(server.stderr.join('')).toContain(`xyte-mcp ready over stdio — ${expected.length} endpoints,`);
    expect(init.result?.instructions).toContain(`over ${expected.length} public endpoints`);
    if (writes && scopes.includes('partner')) {
      expect(init.result?.instructions).toContain('read back the customers');
      expect(init.result?.instructions).toContain('approving an order (it cannot be undone)');
    }
    const response = await server.request(3, 'tools/call', {
      name: 'xyte_endpoints_list',
      arguments: {}
    });
    const rows = response.result?.structuredContent as { endpoints: Array<{ key: string }> };
    expect(rows).toMatchObject({ count: expected.length, totalAvailable: expected.length });
    expect(rows.endpoints.map((row) => row.key)).toEqual(expected.map((endpoint) => endpoint.key));
  });

  it('rejects a mutating call through the real protocol path when read-only', async () => {
    const server = start({ XYTE_MCP_READ_ONLY: '1' });
    await server.handshake();
    const response = await server.request(4, 'tools/call', {
      name: 'xyte_api_read',
      arguments: {
        key: 'organization.commands.sendCommand',
        path: { device_id: 'd1' }
      }
    });

    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('read-only');
    expect(result.content[0]?.text).not.toContain('xyte_api_write');
    expect(result.content[0]?.text).toContain(
      'Tell the user that this connection is set up to look only and cannot make changes'
    );
  });

  it('reports invalid tool arguments as an error result', async () => {
    const server = start();
    await server.handshake();
    const response = await server.request(5, 'tools/call', {
      name: 'xyte_endpoint_describe',
      arguments: {} // `key` is required
    });

    const failed =
      response.error !== undefined || (response.result as { isError?: boolean }).isError === true;
    expect(failed).toBe(true);
  });

  it('advertises read-only in its instructions when asked for it', async () => {
    const server = start({ XYTE_MCP_READ_ONLY: '1' });
    const response = await server.handshake();
    expect(response.result?.instructions).toContain('READ-ONLY');
    // The user is told the connection only looks; settings names stay out of the answer.
    expect(response.result?.instructions).toContain('set up to look only');
    expect(response.result?.instructions).not.toContain('XYTE_');
  });

  // Upgrading from 0.1.x must not widen a server an operator pinned shut.
  it('honours the legacy allow-writes variable set to 0', async () => {
    const server = start({ XYTE_MCP_ALLOW_WRITES: '0' });
    const response = await server.handshake();
    expect(response.result?.instructions).toContain('READ-ONLY');
  });

  it('refuses DELETE without confirm even with writes enabled', async () => {
    const server = start();
    await server.handshake();
    const response = await server.request(6, 'tools/call', {
      name: 'xyte_api_write',
      arguments: { key: 'organization.devices.deleteDevice', path: { device_id: 'd1' } }
    });

    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('confirmation');
  });

  it('writes only JSON-RPC to stdout and diagnostics to stderr', async () => {
    const server = start();
    await server.handshake();
    await server.request(6, 'tools/list');

    expect(server.stdoutLines.length).toBeGreaterThan(0);
    for (const line of server.stdoutLines) {
      expect(() => JSON.parse(line) as unknown, `stdout line: ${line}`).not.toThrow();
    }
    // The readiness banner must not have gone to stdout.
    expect(server.stderr.join('')).toContain('xyte-mcp ready over stdio');
  });

  it('never leaks the API key over the wire', async () => {
    const server = start();
    await server.handshake();
    await server.request(7, 'tools/call', {
      name: 'xyte_endpoint_describe',
      arguments: { key: 'organization.devices.getDevices' }
    });

    expect(server.stdoutLines.join('\n')).not.toContain('org-key-abcdef123456');
    expect(server.stderr.join('')).not.toContain('org-key-abcdef123456');
  });
});

describe('xyte-mcp --help', () => {
  it('says the timeout is per attempt and that reads get several', () => {
    const { stderr } = spawnSync(process.execPath, [DIST_ENTRY, '--help'], { encoding: 'utf8' });
    expect(stderr).toMatch(/XYTE_MCP_TIMEOUT_MS\s+Timeout in ms for each attempt/);
    expect(stderr).toContain('Reads get up to three attempts');
  });
});

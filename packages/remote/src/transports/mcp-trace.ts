import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { sdkValidation, TOOLS } from '@xyteai/mcp/server.js';
import { logEvent } from '../log-event.js';

// Never copy arbitrary method names, argument keys, IDs, headers or SDK error text.
const METHODS = new Set([
  'initialize', 'notifications/initialized', 'notifications/cancelled', 'notifications/progress',
  'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'resources/read',
  'resources/subscribe', 'resources/unsubscribe', 'prompts/list', 'prompts/get', 'logging/setLevel',
  'completion/complete', 'tasks/list', 'tasks/get', 'tasks/result', 'tasks/cancel'
]);

export type Trace = Record<string, string | number | boolean | undefined> & { request_id: string };

/** Match the verified grant, never a display name, clientInfo or User-Agent. */
export function clientClassifier(env: NodeJS.ProcessEnv): (clientId: string) => string {
  const clients = new Map<string, string>();
  for (const name of ['copilot', 'chatgpt', 'claude']) {
    const ids = env['XYTE_MCP_TRACE_' + name.toUpperCase() + '_CLIENT_ID'] ?? '';
    for (const value of ids.split(',')) {
      const id = value.trim();
      if (!id) continue;
      const prior = clients.get(id);
      clients.set(id, prior && prior !== name ? 'unknown' : name);
    }
  }
  return (id) => clients.get(id) ?? 'unknown';
}

function version(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(value) ? value : 'other';
}

function shape(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

function describeRequest(trace: Trace, body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const { method, params } = body as { method?: string; params?: Record<string, unknown> };
  trace.method = method && METHODS.has(method) ? method : 'unknown';
  if (method === 'initialize') trace.requested_version = version(params?.protocolVersion);
  if (method !== 'tools/call') return;
  const tool = TOOLS.find((t) => t.name === params?.name);
  trace.tool = tool?.name ?? 'unknown';
  trace.handled ??= false;
  const args = params?.arguments;
  // The SDK rejects a malformed argument container before the tool schema runs.
  if (tool && !trace.handled && trace.rpc_code === -32603 && !trace.reason && args !== undefined &&
      (args === null || typeof args !== 'object' || Array.isArray(args))) {
    trace.reason = 'invalid_arguments';
    trace.validation_reason = 'wrong_type';
    trace.validation_field = 'arguments';
    trace.expected_type = 'object';
  } else if (tool && trace.reason === 'invalid_arguments') {
    const details = sdkValidation(tool.name, args);
    trace.validation_reason = details.validationReason;
    trace.validation_field = details.validationField;
    trace.expected_type = details.expectedType;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    trace.arguments = shape(args);
    return;
  }
  const keys = Object.keys(tool?.inputSchema ?? {}).filter((key) => Object.hasOwn(args, key));
  trace.arguments = keys.map((key) => key + ':' + shape((args as Record<string, unknown>)[key])).join(',');
  trace.extra_arguments = Object.keys(args).length - keys.length;
}

/** Start before authentication. Only inspect the JSON the existing parser accepted. */
export function beginTrace(req: Request, res: Response): Trace {
  const start = performance.now();
  const accept = req.get('accept') ?? '';
  const trace: Trace = {
    request_id: randomUUID(),
    stage: 'auth',
    http_method: req.method,
    protocol_header: version(req.get('mcp-protocol-version')),
    accepts_json: accept.includes('application/json'),
    accepts_sse: accept.includes('text/event-stream')
  };
  res.once('close', () => {
    if (res.locals.suppressMcpTrace) return;
    // Diagnostics must not take down the process if an SDK/schema changes.
    try {
      describeRequest(trace, req.body);
    } catch {
      trace.diagnostic_error = true;
    }
    const status = res.statusCode;
    if (status === 401) trace.reason = req.headers.authorization ? 'invalid_token' : 'missing_token';
    if (status === 503) trace.reason = 'unavailable';
    if (status === 405) trace.reason = 'post_only';
    if (status === 429) trace.reason = 'rate_limit';
    if (status === 413) trace.reason = 'body_too_large';
    if (status === 415) trace.reason = 'unsupported_media_type';
    if (status === 406) trace.reason = 'not_acceptable';
    // The SDK writes transport rejections directly, bypassing transport.send.
    if (status === 406 || status === 415) trace.rpc_code ??= -32000;
    // The SDK acknowledges notifications with 202 without executing a tool request.
    const missingRpcId = status === 202 && typeof trace.method === 'string' &&
      trace.method !== 'unknown' && !trace.method.startsWith('notifications/');
    if (missingRpcId) trace.reason = 'missing_rpc_id';
    if (Array.isArray(req.body)) trace.reason = 'batch';
    if (trace.rpc_code === -32700) trace.reason ??= 'invalid_json';
    const failed = status >= 400 || trace.rpc_code !== undefined || trace.is_error === true || missingRpcId;
    logEvent('mcp_request', {
      ...trace,
      // Express can mark headers sent after a disconnected client aborts a body upload.
      status: res.writableFinished ? status : undefined,
      outcome: !res.writableFinished ? 'aborted' : failed ? 'error' : 'ok',
      duration_ms: Math.round(performance.now() - start)
    });
  });
  return trace;
}

/** One stateless transport per request. Observe SDK replies before serialization, never buffer bodies. */
export function observeTransport(trace: Trace, transport: StreamableHTTPServerTransport): void {
  trace.stage = 'transport';
  transport.onerror = (error) => {
    if (error.message.startsWith('Bad Request: Unsupported protocol version')) {
      trace.reason = 'unsupported_protocol';
      trace.rpc_code = -32000;
    }
    // A JSON POST with neither Content-Length nor Transfer-Encoding bypasses express.json.
    if (error.message === 'Parse error: Invalid JSON') trace.rpc_code = -32700;
    if (error.message.startsWith('Parse error: Invalid JSON-RPC')) {
      trace.reason = 'invalid_envelope';
      trace.rpc_code = -32700;
    }
  };
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (!trace.handled) trace.stage = 'sdk';
    if ('error' in message) {
      trace.rpc_code = message.error.code;
      if (message.error.code === -32601) trace.reason = 'method_not_found';
      if (message.error.code === -32602) trace.reason = 'invalid_params';
    } else if ('result' in message) {
      const result = message.result;
      trace.negotiated_version = version(result.protocolVersion);
      const tools = result.tools;
      if (Array.isArray(tools)) {
        trace.tools = TOOLS.filter((tool) => tools.some((entry) => entry?.name === tool.name))
          .map((tool) => tool.name).join(',');
      }
      if (result.isError === true) {
        trace.is_error = true;
        if (!trace.handled) {
          const text = Array.isArray(result.content) ? result.content[0]?.text : undefined;
          trace.reason = 'sdk_rejected';
          if (typeof text === 'string' && text.endsWith(' not found')) trace.reason = 'unknown_tool';
          if (typeof text === 'string' && /^(?:MCP error -32602: )?Input validation error: Invalid arguments for tool /.test(text)) {
            trace.reason = 'invalid_arguments';
          }
        }
      }
    }
    return send(message, options);
  };
}

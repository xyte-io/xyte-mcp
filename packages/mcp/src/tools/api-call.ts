import { z } from 'zod';
import { getEndpoint, suggestKeys } from '../catalog/catalog.js';
import type { EndpointSpec } from '../catalog/types.js';
import type { ToolContext } from '../context.js';
import { buildRequest } from '../http/build-request.js';
import type { HttpRequest, HttpResponse } from '../http/client.js';
import {
  APPLICATION_PAUSED_HINT,
  RATE_LIMITED_HINT,
  XyteHttpError,
  errorCodeOf,
  isXyteError
} from '../http/errors.js';
import { log } from '../log.js';
import { redactValue } from '../redact.js';
import { evaluateWritePolicy } from '../write-policy.js';
import { defineTool, errorResult, textResult, type ToolResult } from './types.js';

const pathSchema = z
  .record(z.string(), z.union([z.string(), z.number()]))
  .optional()
  .describe('Path parameter values, e.g. { "device_id": "abc" }. All are required.');

const querySchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe('Query parameters. Only names listed by xyte_endpoint_describe are accepted.');

const readInputSchema = {
  key: z
    .string()
    .describe('Endpoint key from xyte_endpoints_list, e.g. "organization.devices.getDevices".'),
  path: pathSchema,
  query: querySchema
};

const writeInputSchema = {
  key: z
    .string()
    .describe('Endpoint key from xyte_endpoints_list, e.g. "organization.commands.sendCommand".'),
  path: pathSchema,
  query: querySchema,
  body: z.unknown().optional().describe('JSON request body.'),
  confirm: z
    .string()
    .optional()
    .describe(
      'DELETE only: the endpoint key verbatim. Set it only after you told the user what will be ' +
        "lost and the user gave an explicit yes in the conversation to this exact item — never " +
        'on your own. A yes for one item does not cover others.'
    )
};

const outputSchema = {
  key: z.string(),
  method: z.string(),
  status: z.number(),
  durationMs: z.number(),
  data: z.unknown()
};

interface ApiCallArgs {
  key: string;
  path?: Record<string, string | number> | undefined;
  query?: Record<string, string | number | boolean> | undefined;
  body?: unknown;
  confirm?: string | undefined;
}

export const apiReadTool = defineTool({
  name: 'xyte_api_read',
  title: 'Look up data through a Xyte API endpoint',
  description:
    'Look something up through a Xyte platform API endpoint that only reads data, by key. ' +
    'Use xyte_endpoint_describe first if you are unsure of the parameters.',
  inputSchema: readInputSchema,
  outputSchema,
  annotations: () => ({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }),
  // Only the lookup arguments: a body the caller sends anyway is never forwarded.
  handler: (args, context) =>
    callEndpoint('read', { key: args.key, path: args.path, query: args.query }, context)
});

export const apiWriteTool = defineTool({
  name: 'xyte_api_write',
  title: 'Make a change through a Xyte API endpoint',
  description:
    'Make a change through a Xyte platform API endpoint, by key. Use xyte_endpoint_describe ' +
    'first if you are unsure of the parameters. Before a DELETE, a removal, or a change to ' +
    "something active or scheduled, tell the user what changes and wait for the user's " +
    'explicit yes; DELETE additionally requires confirm.',
  inputSchema: writeInputSchema,
  outputSchema,
  annotations: () => ({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }),
  requiresWrites: true,
  handler: (args, context) => callEndpoint('write', args, context)
});

/** The handler both tools share; `tool` says which kind of endpoint the caller may name. */
async function callEndpoint(
  tool: 'read' | 'write',
  args: ApiCallArgs,
  context: ToolContext
): Promise<ToolResult> {
  const endpoint = getEndpoint(args.key);
  if (!endpoint) {
    // Never the caller's key: it is free text.
    context.recordToolFailure?.({ reason: 'unknown-endpoint' });
    const suggestions = suggestKeys(args.key, { includeMutating: context.allowWrites });
    return errorResult(
      `Unknown endpoint key: ${args.key}`,
      suggestions.length
        ? [`Did you mean: ${suggestions.join(', ')}`]
        : ['Use xyte_endpoints_list to see available endpoints.']
    );
  }

  // On a read-only server the write policy below refuses it, naming no tool: there is no write tool.
  if (tool === 'read' && endpoint.mutating && context.allowWrites) {
    context.recordToolFailure?.({ reason: 'validation', endpoint: endpoint.key, validation: { kind: 'wrong_tool' } });
    return errorResult(`${endpoint.key} makes a change. Use xyte_api_write for it.`);
  }
  if (tool === 'write' && !endpoint.mutating) {
    context.recordToolFailure?.({ reason: 'validation', endpoint: endpoint.key, validation: { kind: 'wrong_tool' } });
    return errorResult(`${endpoint.key} only reads data. Use xyte_api_read for it.`);
  }

  const decision = evaluateWritePolicy(endpoint, args.confirm, context.allowWrites);
  if (!decision.allowed) {
    context.recordToolFailure?.({ reason: 'write-blocked', endpoint: endpoint.key });
    return errorResult(decision.reason, decision.hints);
  }

  try {
    const request = buildRequest(
      endpoint,
      {
        ...(args.path ? { path: args.path } : {}),
        ...(args.query ? { query: args.query } : {}),
        ...(args.body === undefined ? {} : { body: args.body })
      },
      context
    );
    const response = await sendRequest(endpoint, request, context);
    // A 204 has no body; null keeps `data` in the structured result, which the output schema requires.
    const data = redactValue(response.data ?? null, context.secrets);

    const structured = {
      key: endpoint.key,
      method: endpoint.method,
      status: response.status,
      durationMs: response.durationMs,
      data
    };

    return textResult(
      `${endpoint.method} ${endpoint.key} -> ${response.status} (${response.durationMs}ms)\n\n` +
        `${JSON.stringify(data, null, 2)}`,
      structured
    );
  } catch (error) {
    // The host checks the code's shape before it logs it.
    const errorCode = errorCodeOf(error);
    context.recordToolFailure?.({
      reason: isXyteError(error) ? error.kind : 'exception',
      endpoint: endpoint.key,
      validation: isXyteError(error) ? error.validation : undefined,
      ...(errorCode ? { errorCode } : {})
    });
    return toErrorResult(
      error,
      endpoint.key,
      context.secrets,
      typeof context.credentials.organization === 'object'
    );
  }
}

/**
 * Sends the request; a mutating call also writes one line to stderr, so an operator can tell
 * later what the agent changed. The line holds the key, method, status and duration only —
 * never the API key, the request body or the response body. `status=error` means no HTTP
 * status came back (timeout, network), so the write may still have landed. Skipped when the host
 * logs every tool call itself (the hosted server), which also names the connection.
 */
async function sendRequest(
  endpoint: EndpointSpec,
  request: HttpRequest,
  context: ToolContext
): Promise<HttpResponse> {
  if (!endpoint.mutating || context.toolCallsLoggedByHost) return context.http.request(request);

  const startedAt = performance.now();
  let status: number | 'error' = 'error';
  try {
    const response = await context.http.request(request);
    status = response.status;
    return response;
  } catch (error) {
    if (error instanceof XyteHttpError) status = error.status;
    throw error;
  } finally {
    const durationMs = Math.round(performance.now() - startedAt);
    log(`write ${endpoint.key} ${endpoint.method} status=${status} duration_ms=${durationMs}`);
  }
}

function toErrorResult(
  error: unknown,
  endpointKey: string,
  secrets: readonly string[],
  signedIn: boolean
): ReturnType<typeof errorResult> {
  if (error instanceof XyteHttpError) {
    const body = redactValue(error.body, secrets);
    const hints: string[] = [];
    if (signedIn) {
      const hint = signedInAccessHint(error);
      if (hint) hints.push(hint);
    } else if (error.status === 401 || error.status === 403) {
      hints.push('The API key may be invalid, revoked, or lack the required scope.');
    }
    if (error.status === 429) {
      hints.push(RATE_LIMITED_HINT);
    }
    if (error.status === 404 && /Requested path .* does not exist/.test(JSON.stringify(error.body))) {
      // Hub's catch-all route: the hub is older than this catalog, not a missing record.
      hints.push('This endpoint is not available on this hub yet. Tell the user; do not retry with other ids.');
    } else if (error.status === 404) {
      hints.push('Check the path parameter values — the resource may not exist.');
    }
    if (error.status === 422 || error.status === 400) {
      hints.push(`Run xyte_endpoint_describe on ${endpointKey} to check the expected arguments.`);
    }
    return errorResult(
      `${endpointKey} failed: ${error.status} ${error.statusText}\n\n${JSON.stringify(body, null, 2)}`,
      hints
    );
  }

  if (isXyteError(error)) {
    return errorResult(error.message, error.hints);
  }

  const message = error instanceof Error ? error.message : String(error);
  return errorResult(`${endpointKey} failed: ${redactValue(message, secrets) as string}`);
}

/**
 * Hub applies the signed-in user's own access when the app's hub setting is on;
 * match its error_code, never its text.
 */
function signedInAccessHint(error: XyteHttpError): string | undefined {
  const errorCode = errorCodeOf(error);
  if (error.status === 403) {
    if (errorCode === 'organization_administrator_required') {
      return 'Only an organization administrator can do this. Ask an administrator of your organization.';
    }
    if (errorCode === 'no_access_to_resource') {
      return 'You have no access to this item. Ask an organization administrator for access.';
    }
    if (errorCode === 'application_paused') return APPLICATION_PAUSED_HINT;
    if (errorCode === 'connection_read_only') {
      return (
        'This connection is read-only for your organization, so it cannot make changes. ' +
        'Tell the user that an organization administrator can change this. Do not try again.'
      );
    }
    return undefined;
  }
  if (error.status === 401) {
    if (/error="invalid_token"/.test(error.wwwAuthenticate ?? '')) {
      return 'The Xyte sign-in behind this connection has ended. Reconnect the Xyte connector to sign in again.';
    }
    if (!error.wwwAuthenticate) {
      return 'This is not a sign-in problem: check the ids in the request — the item may not be in this organization.';
    }
    return undefined;
  }
  return undefined;
}

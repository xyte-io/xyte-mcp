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
import { countCapped, filteredTotal, pageHint, projectItems } from './filtered-total.js';
import { defineTool, errorResult, textResult, type ToolResult } from './types.js';

const MAY_HAVE_LANDED = 'The change may have gone through. Read it back before you repeat it.';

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
  path: pathSchema.describe('Only the required path parameters of this endpoint. Omit for endpoints without path parameters.'),
  query: querySchema.describe(
    'Filter object using this endpoint’s query names. For organization.devices.getDevices use name for a device name ' +
    'or status for online, offline, unavailable or error. Omit for an unfiltered lookup.'
  ),
  fields: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).max(100)).min(1).max(50).optional()
    .describe('For lists with items, return only these top-level fields per row, e.g. ["id","name","status"]. Omit for full details.')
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
  fields?: string[] | undefined;
  body?: unknown;
  confirm?: string | undefined;
}

export const apiReadTool = defineTool({
  name: 'xyte_api_read',
  title: 'Look up data through a Xyte API endpoint',
  description:
    'Read live data. For organization device lists and filtered counts call this tool directly. Example for online devices: ' +
    '{"key":"organization.devices.getDevices","query":{"status":"online"},"fields":["id","name","status"]}. ' +
    'Use the requested status, comma-separated for alternatives. Omit status for all devices. ' +
    'For other endpoints get the key from xyte_endpoints_list. Omit unused path and query. ' +
    'Use xyte_count_devices for an unfiltered organization device total. For matching rows use data.total_count ' +
    'when present. A capped count (total_count_capped=true) is a lower bound. For all rows or a missing count, ' +
    'follow next_page until null, or increment query.page while has_next_page or page_info.has_next is true. ' +
    'Combine every row. For long lists, provide a CSV if supported and verify its size against any exact total.',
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
    callEndpoint('read', { key: args.key, path: args.path, query: args.query, fields: args.fields }, context)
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
  outputSchema: {
    ...outputSchema,
    warning: z
      .string()
      .optional()
      .describe('Set when Xyte accepted the change but the content of the reply was lost.')
  },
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
    const requestedPage = args.query?.page ?? 1;
    const page = typeof requestedPage === 'boolean' ? NaN : Number(requestedPage);
    const count = tool === 'read' ? filteredTotal(endpoint, page, response.data) : undefined;
    const durationMs = response.durationMs;
    const summary = count === undefined ? '' : count === null
      ? 'total_count unavailable. This page alone does not establish the total.\n'
      : countCapped(response.data)
        ? `total_count: at least ${count} (Hub capped this count).\n`
        : `total_count: ${count} (all matching records across all pages).\n`;
    // A 204 has no body; null keeps `data` in the structured result, which the output schema requires.
    let body = response.data;
    if (tool === 'read' && args.fields) {
      body = projectItems(body, args.fields);
      if (!body) {
        context.recordToolFailure?.({ reason: 'validation', endpoint: endpoint.key, validation: { kind: 'unsupported_fields' } });
        return errorResult('No matching item fields. Use fields only for lists with items, or omit fields to inspect the response.');
      }
    }
    if (count != null) body = { ...(body as object), total_count: count };
    const data = redactValue(body ?? null, context.secrets);
    const hint = tool === 'read' ? pageHint(data, page) : '';

    const warning = response.bodyLost
      ? `Xyte answered ${response.status}, so it accepted the change, but the content of the reply ` +
        `did not arrive (${response.bodyLost === 'timeout' ? 'it timed out' : 'the connection dropped'}). ` +
        'Do not send it again. Details the reply carried, such as a new id, are ' +
        'unknown: read back what you need, though some may not be readable.'
      : undefined;

    const structured = {
      key: endpoint.key,
      method: endpoint.method,
      status: response.status,
      durationMs,
      data,
      ...(warning ? { warning } : {})
    };

    return textResult(
      summary + hint + `${endpoint.method} ${endpoint.key} -> ${response.status} (${durationMs}ms)\n\n` +
        (warning ?? JSON.stringify(data, null, args.fields ? 0 : 2)),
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
    return toErrorResult(error, endpoint, context);
  }
}

/**
 * Sends the request; a mutating call also writes one line to stderr, so an operator can tell
 * later what the agent changed. The line holds the key, method, status and duration only —
 * never the API key, the request body or the response body. `status=error` means no HTTP
 * status came back (timeout, network), so the write may still have landed. A lost body after a
 * 2xx adds body_lost. Skip this line if the host already logs every tool call.
 */
async function sendRequest(
  endpoint: EndpointSpec,
  request: HttpRequest,
  context: ToolContext
): Promise<HttpResponse> {
  if (!endpoint.mutating || context.toolCallsLoggedByHost) return context.http.request(request);

  const startedAt = performance.now();
  let status: number | 'error' = 'error';
  let bodyLost = '';
  try {
    const response = await context.http.request(request);
    status = response.status;
    if (response.bodyLost) bodyLost = ` body_lost=${response.bodyLost}`;
    return response;
  } catch (error) {
    if (error instanceof XyteHttpError) status = error.status;
    throw error;
  } finally {
    const durationMs = Math.round(performance.now() - startedAt);
    log(`write ${endpoint.key} ${endpoint.method} status=${status} duration_ms=${durationMs}${bodyLost}`);
  }
}

function toErrorResult(
  error: unknown,
  endpoint: EndpointSpec,
  context: ToolContext
): ReturnType<typeof errorResult> {
  const { secrets } = context;
  const signedIn = typeof context.credentials.organization === 'object';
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
      hints.push(`Run xyte_endpoint_describe on ${endpoint.key} to check the expected arguments.`);
    }
    if (endpoint.mutating && error.retriable) hints.push(MAY_HAVE_LANDED);
    return errorResult(
      `${endpoint.key} failed: ${error.status} ${error.statusText}\n\n` +
        (body === undefined ? '(no error body received)' : JSON.stringify(body, null, 2)),
      hints
    );
  }

  if (isXyteError(error)) {
    const noAnswer = error.kind === 'timeout' || error.kind === 'network';
    // The client's own hint, that the request was never sent, says more than the ones below.
    if (!noAnswer || error.hints.length) return errorResult(error.message, error.hints);
    if (endpoint.mutating) return errorResult(error.message, [MAY_HAVE_LANDED]);
    if (error.kind === 'timeout') {
      const narrow = 'Narrow the request with a filter or a smaller page.';
      return errorResult(error.message, [
        context.toolCallsLoggedByHost ? narrow : narrow + ' For slow replies, try raising XYTE_MCP_TIMEOUT_MS.'
      ]);
    }
    return errorResult(error.message, ['The connection to Xyte failed. Check the connection or the hub URL before trying again.']);
  }

  const message = error instanceof Error ? error.message : String(error);
  return errorResult(`${endpoint.key} failed: ${redactValue(message, secrets) as string}`);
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

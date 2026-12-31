import { z } from 'zod';
import { discoveryAccess, getEndpoint, suggestKeys } from '../catalog/catalog.js';
import { LOOK_ONLY_HINT } from '../write-policy.js';
import { defineTool, errorResult, textResult } from './types.js';

const inputSchema = {
  key: z
    .string()
    .describe('Endpoint key from xyte_endpoints_list.')
};

const outputSchema = {
  key: z.string(),
  title: z.string(),
  description: z.string().optional(),
  method: z.string(),
  pathTemplate: z.string(),
  url: z.string(),
  authScope: z.string(),
  pathParams: z.array(z.string()),
  queryParams: z.array(z.string()),
  bodyType: z.string(),
  bodyExample: z.string().optional(),
  mutating: z.boolean(),
  requiresConfirm: z.boolean()
};

export const endpointDescribeTool = defineTool({
  name: 'xyte_endpoint_describe',
  title: 'Describe a Xyte API endpoint',
  description:
    'Show the full contract for one endpoint: required path parameters, accepted ' +
    'query parameters, body shape and which credential it needs. Call this before ' +
    'you run an endpoint when you are unsure of its arguments.',
  inputSchema,
  outputSchema,
  annotations: () => ({
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false
  }),
  handler: (args, context) => {
    const endpoint = getEndpoint(args.key);
    if (!endpoint || !context.credentials[endpoint.authScope]) {
      // Withhold unavailable contracts. Only catalog keys are safe to log.
      context.recordToolFailure?.(endpoint
        ? { reason: 'config', endpoint: endpoint.key }
        : { reason: 'unknown-endpoint' });
      const suggestions = suggestKeys(args.key, discoveryAccess(context));
      return errorResult(
        `Unknown endpoint key: ${args.key}`,
        suggestions.length
          ? [`Did you mean: ${suggestions.join(', ')}`]
          : ['Use xyte_endpoints_list to see available endpoints.']
      );
    }

    if (endpoint.mutating && !context.allowWrites) {
      // Nothing was attempted, so not write-blocked: the key does not fit this connection.
      context.recordToolFailure?.({ reason: 'validation', endpoint: endpoint.key, validation: { kind: 'wrong_tool' } });
      return errorResult(`${endpoint.key} makes a change. Changes are not available on this connection.`, [
        LOOK_ONLY_HINT
      ]);
    }

    const base = context.baseUrls[endpoint.base];
    // Some lookups carry an example body in the catalog; a lookup never sends one.
    const bodyExample = endpoint.mutating ? endpoint.bodyExample : undefined;
    const requiresConfirm = endpoint.method === 'DELETE';

    const structured = {
      key: endpoint.key,
      title: endpoint.title,
      ...(endpoint.description ? { description: endpoint.description } : {}),
      method: endpoint.method,
      pathTemplate: endpoint.pathTemplate,
      url: `${base}${endpoint.pathTemplate}`,
      authScope: endpoint.authScope,
      pathParams: endpoint.pathParams,
      queryParams: endpoint.queryParams,
      // xyte_api_read takes no body.
      bodyType: endpoint.mutating ? endpoint.bodyType : 'none',
      ...(bodyExample ? { bodyExample } : {}),
      mutating: endpoint.mutating,
      requiresConfirm
    };

    const lines = [
      `${endpoint.key} — ${endpoint.title}`,
      `${endpoint.method} ${base}${endpoint.pathTemplate}`,
      // Signed-in: the description's "Signed-in user access" rules apply to this connection.
      typeof context.credentials[endpoint.authScope] === 'object'
        ? `auth: ${endpoint.authScope}, signed-in user`
        : `auth: ${endpoint.authScope} key`,
      endpoint.description ? `\n${endpoint.description}` : '',
      endpoint.pathParams.length
        ? `\npath params (all required): ${endpoint.pathParams.join(', ')}`
        : '',
      endpoint.queryParams.length
        ? `query params (all optional): ${endpoint.queryParams.join(', ')}`
        : '',
      bodyExample ? `\nexample body:\n${bodyExample}` : '',
      endpoint.mutating
        ? `\nThis endpoint mutates data. Writes are enabled; run it with xyte_api_write${
            requiresConfirm ? ` and pass confirm: "${endpoint.key}".` : '.'
          }`
        : '\nRun it with xyte_api_read.'
    ].filter(Boolean);

    return textResult(lines.join('\n'), structured);
  }
});

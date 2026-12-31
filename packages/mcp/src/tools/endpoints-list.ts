import { z } from 'zod';
import { listEndpoints, listGroups, usableEndpointCount } from '../catalog/catalog.js';
import { defineTool, textResult } from './types.js';

const inputSchema = {
  namespace: z
    .enum(['organization', 'partner'])
    .optional()
    .describe('Restrict to one credential scope.'),
  group: z
    .string()
    .optional()
    .describe('Restrict to one resource group, e.g. "devices" or "spaces".'),
  method: z
    .enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    .optional()
    .describe('Restrict to one HTTP method.'),
  search: z
    .string()
    .optional()
    .describe(
      'Words to look for, e.g. "list devices" or "send a command". Matches every word in key, ' +
        'title and path (common verbs have synonyms), or the exact phrase there or in the ' +
        'description. Best match first. "list" or "show" alone returns every Get endpoint, so ' +
        'add a noun or a group.'
    ),
  readOnly: z
    .boolean()
    .optional()
    .describe('When true, list only endpoints that only read data.')
};

const outputSchema = {
  count: z.number(),
  totalAvailable: z.number(),
  endpoints: z.array(
    z.object({
      key: z.string(),
      method: z.string(),
      pathTemplate: z.string(),
      title: z.string(),
      mutating: z.boolean()
    })
  )
};

export const endpointsListTool = defineTool({
  name: 'xyte_endpoints_list',
  title: 'List Xyte API endpoints',
  description:
    'Discover Xyte platform API endpoints. Returns compact rows; call ' +
    'xyte_endpoint_describe for a specific endpoint\'s parameters before calling it. ' +
    'Filter with namespace/group/method/search to keep results small.',
  inputSchema,
  outputSchema,
  annotations: () => ({
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false
  }),
  handler: (args, context) => {
    const filter = {
      ...(args.namespace ? { namespace: args.namespace } : {}),
      ...(args.group ? { group: args.group } : {}),
      ...(args.method ? { method: args.method } : {}),
      ...(args.search ? { search: args.search } : {})
    };
    // A read-only server never lists what it would refuse.
    const matches = listEndpoints({
      ...filter,
      ...(args.readOnly || !context.allowWrites ? { includeMutating: false } : {})
    });

    const rows = matches.map((endpoint) => ({
      key: endpoint.key,
      method: endpoint.method,
      pathTemplate: endpoint.pathTemplate,
      title: endpoint.title,
      mutating: endpoint.mutating
    }));

    const structured = {
      count: rows.length,
      totalAvailable: usableEndpointCount(context.allowWrites),
      endpoints: rows
    };

    if (rows.length === 0) {
      const onlyChangesMatched = !context.allowWrites && listEndpoints(filter).length > 0;
      return textResult(
        (onlyChangesMatched
          ? 'No endpoints matched.\n\nEndpoints that make a change are not available on this connection. ' +
            'Look for an endpoint that only reads data instead.'
          : `No endpoints matched. ${args.search?.trim() ? 'Search for one word, or filter by group.' : 'Drop a filter.'}`) +
          `\n\nAvailable groups: ${listGroups().join(', ')}`,
        structured
      );
    }

    const lines = rows.map(
      (row) => `${row.key}  [${row.method}${row.mutating ? ' write' : ''}]  ${row.pathTemplate}`
    );
    return textResult(
      `${rows.length} endpoint(s):\n${lines.join('\n')}`,
      structured
    );
  }
});

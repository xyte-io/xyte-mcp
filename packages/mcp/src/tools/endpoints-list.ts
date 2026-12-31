import { z } from 'zod';
import { listEndpoints, listGroups, usableEndpointCount } from '../catalog/catalog.js';
import { exampleQueries, lookupSummaries } from './lookup-summaries.js';
import { parameterHints, usesUnixSeconds } from './parameter-hints.js';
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

export const endpointsListOutputSchema = {
  count: z.number(),
  totalAvailable: z.number(),
  currentUnixSeconds: z.number().int().optional(),
  endpoints: z.array(
    z.object({
      key: z.string(),
      method: z.string(),
      pathTemplate: z.string(),
      title: z.string(),
      mutating: z.boolean(),
      description: z.string().optional(),
      pathParams: z.array(z.string()).optional(),
      queryParams: z.array(z.string()).optional(),
      parameterHints: z.record(z.string(), z.string()).optional(),
      example: z.object({
        tool: z.literal('xyte_api_read'),
        arguments: z.object({
          key: z.string(),
          query: z.record(z.string(), z.union([z.string(), z.number()]))
        })
      }).optional()
    })
  )
};

export const endpointsListTool = defineTool({
  name: 'xyte_endpoints_list',
  title: 'List Xyte API endpoints',
  description:
    'Discover Xyte API endpoints. For a live device list go directly to xyte_api_read with key organization.devices.getDevices. ' +
    'The count here is the number of matching endpoints. ' +
    'For an unfiltered organization device total use xyte_count_devices directly. For filtered counts and other live data, ' +
    'pass a returned key to xyte_api_read. Check parameters with xyte_endpoint_describe if needed. ' +
    'Filter with namespace/group/method/search to keep results small.',
  inputSchema,
  outputSchema: endpointsListOutputSchema,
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

    const rows = matches.map((endpoint) => {
      const { key, method, pathTemplate, title, mutating, pathParams, queryParams } = endpoint;
      const query = exampleQueries[key];
      return {
        key, method, pathTemplate, title, mutating,
        ...(!mutating && {
          description: lookupSummaries[key] ?? title,
          pathParams,
          queryParams,
          ...(pathParams.length + queryParams.length > 0 && { parameterHints: parameterHints(endpoint) }),
          ...(query && { example: { tool: 'xyte_api_read', arguments: { key, query } } })
        })
      };
    });

    const now = rows.some((row) => usesUnixSeconds(row.parameterHints)) ? Math.floor(Date.now() / 1000) : undefined;
    const structured = {
      count: rows.length,
      totalAvailable: usableEndpointCount(context.allowWrites),
      ...(now !== undefined && { currentUnixSeconds: now }),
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

    // Some hosts send only text to their model. Keep the same guidance in both representations.
    const lines = rows.map((row) => {
      const label = `${row.key}  [${row.method}${row.mutating ? ' write' : ''}]  ${row.pathTemplate}`;
      if (row.mutating) return label;
      return [
        `${label} — ${row.title}`,
        row.description,
        row.pathParams?.length && `Required path: ${row.pathParams.join(', ')}`,
        row.queryParams?.length && `Query: ${row.queryParams.join(', ')}`,
        row.parameterHints && 'Formats: ' + Object.entries(row.parameterHints)
          .map(([name, hint]) => `${name}: ${hint}`).join('; '),
        row.example && `Example: ${row.example.tool} ${JSON.stringify(row.example.arguments)}`
      ].filter(Boolean).join('\n');
    });
    const guidance = rows.some((row) => !row.mutating)
      ? 'This list contains documentation only. For a live answer, call xyte_api_read now with the matching ' +
        'GET key as the top-level "key". Put filters in "query" and required path values in "path". ' +
        'Use the formats for that endpoint. A | separates string choices. Adapt example values to the request. ' +
        (now !== undefined ? `For Unix seconds use integers. Now = ${now}, one day = 86400 seconds. ` : '') +
        'For counts, use the returned data.total_count when present, ' +
        'even if next_page is set. A capped total (total_count_capped=true) is a lower bound. The number below counts endpoints only.\n\n'
      : '';
    return textResult(
      `${guidance}${rows.length} endpoint(s):\n${lines.join('\n\n')}`,
      structured
    );
  }
});

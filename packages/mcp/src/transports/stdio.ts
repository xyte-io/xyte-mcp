import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_HUB_URL, resolveConfig } from '../config.js';
import { createToolContext } from '../context.js';
import { createServer } from '../server.js';
import { discoveryAccess, usableEndpointCount } from '../catalog/catalog.js';
import { log } from '../log.js';

/**
 * Local stdio transport: credentials come from the process environment, which
 * is what the MCP specification prescribes for stdio servers (its OAuth flow is
 * defined for HTTP transports only).
 *
 * The hosted server's `transports/http.ts` (packages/remote) instead resolves a per-request credential from a
 * validated OAuth token (or, in its static-bearer mode, one process-wide
 * context), and reuses `createServer` unchanged.
 */
export async function startStdioServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = resolveConfig(env);
  const context = createToolContext(config);
  const server = createServer(context);

  const scopes = discoveryAccess(config).authScopes;
  log(
    `xyte-mcp ready over stdio — ${usableEndpointCount(config.allowWrites, scopes)} endpoints, ` +
      `credentials: ${scopes.join(', ')}, writes: ${config.allowWrites ? 'ENABLED' : 'disabled'}`
  );
  if (config.baseUrls.hub !== DEFAULT_HUB_URL) {
    log(`hub base URL overridden: ${config.baseUrls.hub}`);
  }

  await server.connect(new StdioServerTransport());
}

#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { OAuthClientMetadataSchema, type OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import { ENV } from '@xyteai/mcp/config.js';
import { log, logError } from '@xyteai/mcp/log.js';
import pg from 'pg';
import { errorCodeOf } from './log-event.js';
import { sslOption } from './oauth/pg-store.js';
import { hashToken } from './oauth/store.js';

class CommandError extends Error {}

type Command =
  | { action: 'provision'; metadata: OAuthClientMetadata }
  | { action: 'rotate' | 'remove'; clientId: string };

// The SDK allows a different port on loopback callbacks for native apps.
// Managed connectors use a fixed hosted callback.
function isHostedRedirect(uri: string): boolean {
  const url = new URL(uri);
  const host = url.hostname.replace(/\.$/, '');
  return url.protocol === 'https:' && !url.username && !url.password && !uri.includes('#') &&
    host !== 'localhost' && !host.endsWith('.localhost') && host !== '[::1]' &&
    !(isIPv4(host) && host.startsWith('127.'));
}

function parseCommand(args: string[]): Command {
  const [action, value, ...redirectUris] = args;
  if (action === 'provision' && value?.trim() && redirectUris.length > 0) {
    const result = OAuthClientMetadataSchema.safeParse({
      client_name: value.trim(),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'client_secret_post',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code']
    });
    if (!result.success || !result.data.redirect_uris.every(isHostedRedirect)) {
      throw new CommandError('Use an HTTPS redirect URI without loopback hosts, credentials or fragments.');
    }
    return { action, metadata: result.data };
  }
  if ((action === 'rotate' || action === 'remove') && value && redirectUris.length === 0) {
    return { action, clientId: value };
  }
  throw new CommandError('Usage: manage-oauth-client.js provision <name> <https-redirect-uri> [...] | rotate <client-id> | remove <client-id>');
}

async function removeClient(pool: pg.Pool, clientId: string): Promise<string[]> {
  const client = await pool.connect();
  try {
    // The grant UPDATE starts after the client DELETE has waited for any callback
    // holding the registration lock. Its fresh snapshot includes those grants.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const removed = await client.query(
      'DELETE FROM oauth_clients WHERE client_id = $1 AND managed',
      [clientId]
    );
    if (removed.rowCount !== 1) throw new CommandError('Managed OAuth client was not found.');
    const revoked = await client.query<{ id: string }>(
      `UPDATE oauth_grants
          SET revoked_at = now(), hub_access_token = NULL, hub_refresh_token = NULL, hub_refresh_token_hash = NULL
        WHERE client_id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [clientId]
    );
    await client.query('DELETE FROM oauth_pending_sign_ins WHERE client_id = $1', [clientId]);
    await client.query('COMMIT');
    return revoked.rows.map((row) => row.id);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (['55P03', '57014'].includes(errorCodeOf(error))) {
      throw new CommandError('Removal timed out. Nothing was removed. Retry after the active sign-in or refresh finishes.');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function run(command: Command): Promise<void> {
  if (command.action !== 'remove' && process.stdout.isTTY) {
    throw new CommandError('Redirect stdout to a private file before issuing a client secret.');
  }
  const databaseUrl = process.env[ENV.databaseUrl]?.trim();
  if (!databaseUrl) throw new CommandError('Set DATABASE_URL to the hosted OAuth app database.');
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ...sslOption(databaseUrl),
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
    lock_timeout: 9_000,
    idle_in_transaction_session_timeout: 10_000
  });
  pool.on('error', (error) => logError(`OAuth client management database error (${errorCodeOf(error)})`));
  try {
    if (command.action === 'remove') {
      const ids = await removeClient(pool, command.clientId);
      log(`Removed managed OAuth client ${command.clientId}. Revoked ${ids.length} connection(s).` +
        (ids.length ? ` Connection IDs: ${ids.join(', ')}` : ''));
      return;
    }
    const clientId = command.action === 'provision' ? randomUUID() : command.clientId;
    const secret = randomBytes(32).toString('hex');
    const secretHash = hashToken(secret);
    if (command.action === 'provision') {
      const client = {
        ...command.metadata,
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        client_secret_hash: secretHash
      };
      await pool.query(
        'INSERT INTO oauth_clients (client_id, data, managed) VALUES ($1, $2, true)',
        [clientId, JSON.stringify(client)]
      );
    } else {
      const rotated = await pool.query(
        `UPDATE oauth_clients SET data = jsonb_set(data, '{client_secret_hash}', to_jsonb($2::text))
          WHERE client_id = $1 AND managed`,
        [clientId, secretHash]
      );
      if (rotated.rowCount !== 1) throw new CommandError('Managed OAuth client was not found.');
    }
    log(`${command.action === 'provision' ? 'Provisioned' : 'Rotated secret for'} managed OAuth client ${clientId}`);
    // Deliver the generated credential once, on stdout only. Diagnostics are on stderr.
    process.stdout.write(`${JSON.stringify({ client_id: clientId, client_secret: secret })}\n`);
  } finally {
    await pool.end();
  }
}

try {
  await run(parseCommand(process.argv.slice(2)));
} catch (error) {
  const code = errorCodeOf(error);
  if (error instanceof CommandError) logError(error.message);
  else if (code === '42703' || code === '42P01') {
    logError('Check the target database and deploy the hosted server with schema version 8 or later first.');
  } else logError(`OAuth client management failed (${code})`);
  process.exitCode = 1;
}

import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS, PgOAuthStore, migrateOAuthSchema, type Migration } from '../src/oauth/pg-store.js';
import { hashToken } from '../src/oauth/store.js';
import { TokenCipher } from '../src/oauth/token-cipher.js';

/**
 * The schema migrator against a throwaway database (TEST_DATABASE_URL). Each
 * test runs in its own Postgres schema, so it never meets the shared tables
 * oauth-store.test.ts truncates in parallel.
 */

const PG_URL = process.env.TEST_DATABASE_URL;

const BASELINE = { version: 1, name: 'baseline', breaks_rollback: false };
const ENCRYPT = { version: 2, name: 'encrypt_hub_tokens', breaks_rollback: true };
const PENDING = { version: 3, name: 'pending_sign_ins', breaks_rollback: false };
const RATE_LIMITS = { version: 4, name: 'rate_limit_counters', breaks_rollback: false };
const REQUESTER_IP = { version: 5, name: 'pending_sign_ins_requester_ip', breaks_rollback: false };
const HASH_SECRETS = { version: 6, name: 'hash_client_secrets', breaks_rollback: false };
const REFRESH_PAUSE = { version: 7, name: 'grants_hub_refresh_blocked_until', breaks_rollback: false };
const MANAGED_CLIENTS = { version: 8, name: 'managed_oauth_clients', breaks_rollback: false };
const CURRENT_SCHEMA = [BASELINE, ENCRYPT, PENDING, RATE_LIMITS, REQUESTER_IP, HASH_SECRETS, REFRESH_PAUSE, MANAGED_CLIENTS];
/** A build that only knew the baseline. */
const V1 = [MIGRATIONS[0]!];

describe.skipIf(!PG_URL)('migrateOAuthSchema', () => {
  let admin: pg.Pool;
  let schema: string;
  let pools: pg.Pool[];

  const poolForSchema = (): pg.Pool => {
    const pool = new pg.Pool({ connectionString: PG_URL, options: `-c search_path=${schema}` });
    pools.push(pool);
    return pool;
  };
  const tablesIn = async (): Promise<string[]> =>
    (
      await admin.query<{ table_name: string }>(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1',
        [schema]
      )
    ).rows.map((row) => row.table_name);
  const appliedVersions = async (): Promise<
    Array<{ version: number; name: string; breaks_rollback: boolean }>
  > =>
    (
      await admin.query<{ version: number; name: string; breaks_rollback: boolean }>(
        `SELECT version, name, breaks_rollback FROM ${schema}.oauth_schema_migrations ORDER BY version`
      )
    ).rows;
  /** Silences log() and returns a reader for what it wrote since. */
  const captureLog = (): (() => string) => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return () => write.mock.calls.map((call) => String(call[0])).join('');
  };

  beforeAll(() => {
    admin = new pg.Pool({ connectionString: PG_URL, max: 2 });
  });
  afterAll(async () => {
    await admin.end();
  });
  beforeEach(async () => {
    schema = `migrations_test_${randomUUID().replaceAll('-', '')}`;
    pools = [];
    await admin.query(`CREATE SCHEMA ${schema}`);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(pools.map((pool) => pool.end()));
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  });

  it('creates the schema on an empty database and records every version', async () => {
    const logText = captureLog();
    await migrateOAuthSchema(poolForSchema());

    expect(await tablesIn()).toEqual([
      'mcp_rate_limit_counters',
      'oauth_clients',
      'oauth_grants',
      'oauth_pending_sign_ins',
      'oauth_schema_migrations',
      'oauth_tokens'
    ]);
    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);
    expect(logText()).toContain('OAuth store schema migrated to version 1 (baseline)');
    expect(logText()).toContain('OAuth store schema migrated to version 2 (encrypt_hub_tokens)');
    expect(logText()).toContain('OAuth store schema migrated to version 3 (pending_sign_ins)');
    expect(logText()).toContain('OAuth store schema migrated to version 4 (rate_limit_counters)');
    expect(logText()).toContain('OAuth store schema migrated to version 5 (pending_sign_ins_requester_ip)');
    expect(logText()).toContain('OAuth store schema migrated to version 6 (hash_client_secrets)');
    expect(logText()).toContain('OAuth store schema migrated to version 7 (grants_hub_refresh_blocked_until)');
    expect(logText()).toContain('OAuth store schema migrated to version 8 (managed_oauth_clients)');
    // Unlogged: the counters are hot, short-lived writes that need no WAL or crash safety.
    const persistence = await admin.query<{ relpersistence: string }>(
      `SELECT c.relpersistence FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'mcp_rate_limit_counters' AND n.nspname = $1`,
      [schema]
    );
    expect(persistence.rows).toEqual([{ relpersistence: 'u' }]);
  });

  it('adopts a database created before versioning as version 1, keeping its rows', async () => {
    const pool = poolForSchema();
    await pool.query(MIGRATIONS[0]!.sql);
    await pool.query(`INSERT INTO oauth_clients (client_id, data) VALUES ('c1', '{}')`);
    await pool.query(
      `INSERT INTO oauth_grants (client_id, hub_sub, hub_tenant, hub_access_token, hub_refresh_token, hub_expires_at)
       VALUES ('c1', 'sub', 'tenant', 'a', 'r', now())`
    );

    const logText = captureLog();
    await migrateOAuthSchema(pool);

    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);
    expect(logText()).toContain('adopted the existing schema as version 1 (baseline)');
    expect((await pool.query('SELECT client_id FROM oauth_clients')).rows).toEqual([
      { client_id: 'c1' }
    ]);
    // Kept, but signed out by version 2: its hub tokens were plain text.
    expect(
      (await pool.query('SELECT revoked_at IS NOT NULL AS revoked FROM oauth_grants')).rows
    ).toEqual([{ revoked: true }]);
  });

  // Their hub tokens are plain text, which the encrypting build cannot read.
  it('version 2 signs out every live grant written unencrypted, keeping the rows', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, V1);
    await pool.query(
      `INSERT INTO oauth_grants (client_id, hub_sub, hub_tenant, hub_access_token, hub_refresh_token, hub_expires_at)
       VALUES ('c1', 'sub', 'tenant', 'xoat_plain', 'xort_plain', now())`
    );
    await pool.query(
      `INSERT INTO oauth_grants (client_id, hub_sub, hub_tenant, hub_expires_at, revoked_at)
       VALUES ('c1', 'sub', 'tenant', now(), '2020-01-01')`
    );

    captureLog();
    await migrateOAuthSchema(pool);

    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);
    const grants = await pool.query(
      `SELECT revoked_at IS NOT NULL AS revoked, revoked_at < '2021-01-01' AS revoked_earlier,
              hub_access_token, hub_refresh_token, hub_refresh_token_hash
         FROM oauth_grants ORDER BY id`
    );
    const signedOut = {
      revoked: true,
      hub_access_token: null,
      hub_refresh_token: null,
      hub_refresh_token_hash: null
    };
    expect(grants.rows).toEqual([
      { ...signedOut, revoked_earlier: false },
      { ...signedOut, revoked_earlier: true }
    ]);
  });

  // Older releases keep serving during the rollout, and may be rolled back to:
  // The previous build and the older builds must still boot against version 8.
  it.each([2, 3, 4, 5, 6, 7])('lets a build that only knows versions 1 to %i boot against version 8', async (known) => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool);

    const logText = captureLog();
    await expect(migrateOAuthSchema(pool, MIGRATIONS.slice(0, known))).resolves.toBeUndefined();

    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);
    expect(logText()).toContain(
      `OAuth store schema is at version 8, newer than this build's ${known}; those versions are rollback-safe, continuing`
    );
  });

  // A version 4 build keeps inserting pending sign-ins without the column.
  it('version 5 adds a nullable requester_ip_key to pending sign-ins, keeping their rows', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, MIGRATIONS.slice(0, 4));
    const insertAsVersion4 = (id: string) =>
      pool.query(
        `INSERT INTO oauth_pending_sign_ins
           (id_hash, client_id, redirect_uri, code_challenge, csrf_hash, browser_key_hash, hub_pkce_verifier, expires_at)
         VALUES ($1, 'c1', 'https://a/cb', 'ch', 'csrf', 'bk', 'v', now() + interval '10 minutes')`,
        [id]
      );
    await insertAsVersion4('before');

    await migrateOAuthSchema(pool);
    await insertAsVersion4('after');

    expect(
      (await pool.query('SELECT id_hash, requester_ip_key FROM oauth_pending_sign_ins ORDER BY id_hash')).rows
    ).toEqual([
      { id_hash: 'after', requester_ip_key: null },
      { id_hash: 'before', requester_ip_key: null }
    ]);
  });

  // A version 6 build keeps inserting and reading grants without the column.
  it('version 7 adds a nullable hub_refresh_blocked_until to grants, keeping their rows', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, MIGRATIONS.slice(0, 6));
    const insertAsVersion6 = (client: string) =>
      pool.query(
        `INSERT INTO oauth_grants (client_id, hub_sub, hub_tenant, hub_access_token, hub_refresh_token, hub_expires_at)
         VALUES ($1, 's', 't', 'a', 'r', now())`,
        [client]
      );
    await insertAsVersion6('before');

    await migrateOAuthSchema(pool);
    await insertAsVersion6('after');

    expect(
      (await pool.query('SELECT client_id, hub_refresh_blocked_until FROM oauth_grants ORDER BY client_id')).rows
    ).toEqual([
      { client_id: 'after', hub_refresh_blocked_until: null },
      { client_id: 'before', hub_refresh_blocked_until: null }
    ]);
  });

  it('version 8 defaults existing registrations and registrations written by older processes to dynamic', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, MIGRATIONS.slice(0, 7));
    const saveAsVersion7 = (id: string) => pool.query(
      `INSERT INTO oauth_clients (client_id, data) VALUES ($1, '{"managed":true}')`,
      [id]
    );
    await saveAsVersion7('before');
    await migrateOAuthSchema(pool);
    await saveAsVersion7('after');

    expect((await pool.query('SELECT client_id, managed FROM oauth_clients ORDER BY client_id')).rows).toEqual([
      { client_id: 'after', managed: false },
      { client_id: 'before', managed: false }
    ]);
  });

  it('refuses an ordinary store write that collides with a managed registration', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool);
    const client = { client_id: 'managed-client', redirect_uris: ['https://connector.example/callback'] };
    await pool.query('INSERT INTO oauth_clients (client_id, data, managed) VALUES ($1, $2, true)', [
      client.client_id,
      JSON.stringify(client)
    ]);
    const url = new URL(PG_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    const store = await PgOAuthStore.connect(url.toString(), new TokenCipher(Buffer.alloc(32)), 15_000);
    try {
      await expect(store.saveClient({ ...client, redirect_uris: ['https://other.example/callback'] }))
        .rejects.toThrow('Cannot overwrite a managed OAuth client');
      expect(await store.getClient(client.client_id)).toEqual(client);
    } finally {
      await store.close();
    }
  });

  // Plain secrets are gone after it; a row without a secret (a public client) is left alone.
  it('version 6 replaces every plain client secret with its SHA-256, once', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, MIGRATIONS.slice(0, 5));
    const confidential = {
      client_id: 'confidential',
      redirect_uris: ['https://client.test/cb'],
      client_secret: 'plain-secret-é',
      client_secret_expires_at: 0
    };
    const publicClient = { client_id: 'public', redirect_uris: ['https://client.test/cb'] };
    // Both keys: the stored hash wins, as in clientForSdk; only the plain secret goes.
    const bothKeys = {
      client_id: 'both-keys',
      redirect_uris: ['https://client.test/cb'],
      client_secret: 'plain-secret',
      client_secret_hash: hashToken('other-secret')
    };
    // Rows no build writes; the readers treat both as public, so the migration leaves them alone.
    const emptySecret = { client_id: 'public-empty', redirect_uris: ['https://client.test/cb'], client_secret: '' };
    const nullSecret = { client_id: 'public-null', redirect_uris: ['https://client.test/cb'], client_secret: null };
    for (const data of [confidential, publicClient, emptySecret, nullSecret, bothKeys]) {
      await pool.query('INSERT INTO oauth_clients (client_id, data) VALUES ($1, $2)', [
        data.client_id,
        JSON.stringify(data)
      ]);
    }
    const rows = async () =>
      (await pool.query<{ data: unknown }>('SELECT data FROM oauth_clients ORDER BY client_id')).rows.map(
        (row) => row.data
      );

    const untouchedRows = async () =>
      (
        await pool.query<{ data: string }>(
          "SELECT data::text AS data FROM oauth_clients WHERE client_id IN ('public-empty', 'public-null') ORDER BY client_id"
        )
      ).rows.map((row) => row.data);
    const untouchedBefore = await untouchedRows();

    captureLog();
    await migrateOAuthSchema(pool);

    const withoutSecret: Partial<typeof confidential> = { ...confidential };
    delete withoutSecret.client_secret;
    const bothKeysWithoutSecret: Partial<typeof bothKeys> = { ...bothKeys };
    delete bothKeysWithoutSecret.client_secret;
    const migrated = [
      bothKeysWithoutSecret,
      { ...withoutSecret, client_secret_hash: hashToken('plain-secret-é') },
      publicClient,
      emptySecret,
      nullSecret
    ];
    expect(await rows()).toEqual(migrated);
    expect(await untouchedRows()).toEqual(untouchedBefore);
    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);

    await migrateOAuthSchema(pool);
    await pool.query(MIGRATIONS[5]!.sql);
    expect(await rows()).toEqual(migrated);
    expect(await untouchedRows()).toEqual(untouchedBefore);
  });

  it('runs nothing again on a second boot', async () => {
    const pool = poolForSchema();
    const counted: Migration[] = [
      { version: 1, name: 'runs', sql: 'CREATE TABLE runs (n int); INSERT INTO runs VALUES (1);', breaksRollback: false }
    ];
    await migrateOAuthSchema(pool, counted);
    await migrateOAuthSchema(pool, counted);

    expect((await pool.query('SELECT count(*)::int AS n FROM runs')).rows).toEqual([{ n: 1 }]);
    expect(await appliedVersions()).toEqual([{ version: 1, name: 'runs', breaks_rollback: false }]);
  });

  it('lets two boots migrate an empty database at once without racing', async () => {
    await Promise.all([migrateOAuthSchema(poolForSchema()), migrateOAuthSchema(poolForSchema())]);

    expect(await appliedVersions()).toEqual(CURRENT_SCHEMA);
  });

  it('records whether a migration breaks rollback', async () => {
    await migrateOAuthSchema(poolForSchema(), [
      MIGRATIONS[0]!,
      { version: 2, name: 'breaking', sql: 'SELECT 1', breaksRollback: true }
    ]);

    expect(await appliedVersions()).toEqual([
      BASELINE,
      { version: 2, name: 'breaking', breaks_rollback: true }
    ]);
  });

  it('refuses a migration list whose versions do not equal their position', async () => {
    await expect(
      migrateOAuthSchema(poolForSchema(), [
        MIGRATIONS[0]!,
        { version: 3, name: 'skipped', sql: 'SELECT 1', breaksRollback: false }
      ])
    ).rejects.toThrow(
      'OAuth store migration at position 2 says version 3; versions must equal their position, starting at 1'
    );
    expect(await tablesIn()).toEqual([]);
  });

  it('refuses to boot when a recorded version came from a different migration', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, [
      MIGRATIONS[0]!,
      { version: 2, name: 'branch_a', sql: 'SELECT 1', breaksRollback: false }
    ]);

    await expect(
      migrateOAuthSchema(pool, [
        MIGRATIONS[0]!,
        { version: 2, name: 'branch_b', sql: 'CREATE TABLE branch_b (n int)', breaksRollback: false }
      ])
    ).rejects.toThrow(
      /^OAuth store schema version 2 in the database is "branch_a", but this build's version 2 is "branch_b"/
    );
    expect(await tablesIn()).not.toContain('branch_b');
  });

  it('leaves the database unchanged when a migration fails, naming it', async () => {
    const failing: Migration[] = [
      MIGRATIONS[0]!,
      {
        version: 2,
        name: 'half_done',
        sql: 'CREATE TABLE half_done (n int); SELECT no_such_column FROM half_done;',
        breaksRollback: false
      }
    ];

    await expect(migrateOAuthSchema(poolForSchema(), failing)).rejects.toMatchObject({
      message: expect.stringMatching(/^OAuth store schema migration 2 \(half_done\) failed: .*\(code 42703/),
      cause: expect.objectContaining({ code: '42703' })
    });

    // One transaction: not even version 1 or the version table survives.
    expect(await tablesIn()).toEqual([]);
  });

  it('names the code but not the row data of a migration that fails an integrity constraint', async () => {
    const failing: Migration[] = [
      {
        version: 1,
        name: 'not_null',
        sql: `CREATE TABLE secrets (a int NOT NULL, b text); INSERT INTO secrets VALUES (NULL, 'row-secret');`,
        breaksRollback: false
      }
    ];
    const error = (await migrateOAuthSchema(poolForSchema(), failing).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('(code 23502');
    expect(error.message).not.toContain('row-secret');
  });

  it('names the code but not the value of a migration that fails a data exception (class 22)', async () => {
    const failing: Migration[] = [
      { version: 1, name: 'bad_uuid', sql: `SELECT 'row-secret'::uuid;`, breaksRollback: false }
    ];
    const error = (await migrateOAuthSchema(poolForSchema(), failing).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('migration 1 (bad_uuid) failed: (value omitted, class 22)');
    expect(error.message).toContain('(code 22P02');
    expect(error.message).not.toContain('row-secret');
  });

  it('leaves an already-migrated database at its version when a later migration fails', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, V1);

    const failing: Migration[] = [
      MIGRATIONS[0]!,
      { version: 2, name: 'half_done', sql: 'CREATE TABLE half_done (n int); SELECT 1/0;', breaksRollback: false }
    ];

    await expect(migrateOAuthSchema(pool, failing)).rejects.toMatchObject({
      message: expect.stringMatching(/^OAuth store schema migration 2 \(half_done\) failed: /),
      cause: expect.objectContaining({ code: '22012' })
    });

    expect(await tablesIn()).not.toContain('half_done');
    expect(await appliedVersions()).toEqual([BASELINE]);
  });

  it('boots against a newer version that is rollback-safe, changing nothing', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, V1);
    await pool.query(
      `INSERT INTO oauth_schema_migrations (version, name, breaks_rollback) VALUES (2, 'newer', false)`
    );

    const logText = captureLog();
    await expect(migrateOAuthSchema(pool, V1)).resolves.toBeUndefined();

    expect(await appliedVersions()).toEqual([BASELINE, { version: 2, name: 'newer', breaks_rollback: false }]);
    expect(logText()).toContain(
      "OAuth store schema is at version 2, newer than this build's 1; those versions are rollback-safe, continuing"
    );
    expect(logText()).not.toContain('migrated to version');
  });

  it('refuses to boot against a newer version that breaks rollback, before running anything', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool, V1);
    await pool.query(
      `INSERT INTO oauth_schema_migrations (version, name, breaks_rollback) VALUES (3, 'breaking', true)`
    );
    const before = await appliedVersions();

    await expect(
      migrateOAuthSchema(pool, [
        MIGRATIONS[0]!,
        { version: 2, name: 'pending', sql: 'CREATE TABLE should_not_exist (n int)', breaksRollback: false }
      ])
    ).rejects.toThrow(
      'OAuth store schema is at version 3, which this build (up to version 2) does not know and which breaks rollback; release a build at version 3 or later instead of rolling back'
    );

    expect(await tablesIn()).not.toContain('should_not_exist');
    expect(await appliedVersions()).toEqual(before);
  });

  it('fails PgOAuthStore.connect with the migration error', async () => {
    const pool = poolForSchema();
    await migrateOAuthSchema(pool);
    const newer = MIGRATIONS.length + 1;
    await pool.query(
      `INSERT INTO oauth_schema_migrations (version, name, breaks_rollback) VALUES ($1, 'breaking', true)`,
      [newer]
    );
    const url = new URL(PG_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);

    await expect(
      PgOAuthStore.connect(url.toString(), new TokenCipher(Buffer.alloc(32)), 15_000)
    ).rejects.toThrow(
      new RegExp(`^Postgres setup failed at boot: OAuth store schema is at version ${newer}, which this build`)
    );
  });
});

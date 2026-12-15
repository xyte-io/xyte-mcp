import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrateOAuthSchema } from '../src/oauth/pg-store.js';
import { createTestSchema } from './support/two-process.js';

const entry = path.resolve(import.meta.dirname, '..', 'dist', 'manage-oauth-client.js');
const pgUrl = process.env.TEST_DATABASE_URL;

// A command that should fail validation must never use the runner's deployment database.
function run(args: string[], databaseUrl?: string, terminal = false) {
  const flags = terminal ? ['--import=data:text/javascript,process.stdout.isTTY=true'] : [];
  return promisify(execFile)(process.execPath, [...flags, entry, ...args], {
    env: { ...process.env, DATABASE_URL: databaseUrl }
  });
}

describe('managed OAuth client commands', () => {
  it.each([
    'http://connector.example/callback',
    'https://user:pass@connector.example/callback',
    'https://connector.example/callback#fragment',
    'https://localhost/callback',
    'https://127.0.0.1/callback',
    'https://[::1]/callback'
  ])('refuses %s even alongside an eligible redirect', async (uri) => {
    await expect(run(['provision', 'Pilot', 'https://connector.example/callback', uri]))
      .rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('redirect URI') });
  });

  it.each([
    ['provision', 'Pilot'],
    ['rotate', 'id', 'extra'],
    ['remove', 'id', 'extra']
  ])('rejects invalid arguments for %s', async (...args) => {
    await expect(run(args)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('Usage') });
  });

  it('requires the target database', async () => {
    await expect(run(['remove', 'id'])).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringContaining('DATABASE_URL')
    });
  });

  it.each([['provision', 'Pilot', 'https://connector.example/callback'], ['rotate', 'id']])(
    'refuses %s to a terminal before connecting to the database',
    async (...args) => {
      await expect(run(args, 'postgres://127.0.0.1:1/none', true)).rejects.toMatchObject({
        code: 1, stdout: '', stderr: expect.stringContaining('Redirect stdout')
      });
    }
  );

  it.skipIf(!pgUrl)('explains how to upgrade a version 7 database without changing it', async () => {
    const schema = await createTestSchema(pgUrl!);
    try {
      await migrateOAuthSchema(schema.admin, MIGRATIONS.slice(0, 7));
      await expect(run(['provision', 'Pilot', 'https://connector.example/callback'], schema.databaseUrl))
        .rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('schema version 8') });
      expect((await schema.admin.query('SELECT 1 FROM oauth_clients')).rowCount).toBe(0);
    } finally {
      await schema.drop();
    }
  });
});

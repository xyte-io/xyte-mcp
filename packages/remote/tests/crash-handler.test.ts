import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The built entry point (dist, as in oauth-http.test.ts: build first) loaded with
 * `--version`, so it installs its process handlers and starts no server; the wrapper
 * then crashes the process the way a forgotten promise or a throw in a callback would.
 */
const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
const SECRET = 'xmcp_at_crash-secret-0123456789';

function crashEntry(crash: string): { status: number | null; stderr: string } {
  if (!existsSync(DIST_ENTRY)) throw new Error(`Build first: ${DIST_ENTRY} is missing (npm run build).`);
  const script =
    `process.argv = [process.argv[0], ${JSON.stringify(DIST_ENTRY)}, '--version'];\n` +
    `await import(${JSON.stringify(pathToFileURL(DIST_ENTRY).href)});\n` +
    crash;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  return { status: run.status, stderr: run.stderr };
}

describe('the hosted entry point on a crash', () => {
  it.each([
    ['unhandled_rejection', `Promise.reject(new Error('token ${SECRET}'));`],
    ['uncaught_exception', `setTimeout(() => { throw new Error('token ${SECRET}'); });`]
  ])('writes one process_crash line without the message and exits 1 (%s)', (reason, crash) => {
    const { status, stderr } = crashEntry(crash);

    expect(status).toBe(1);
    expect(stderr).not.toContain(SECRET);
    const events = stderr
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events).toEqual([
      { event: 'process_crash', reason, error_code: 'Error', stack: expect.stringMatching(/^at /) }
    ]);
  });
});

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stackFramesOf } from '../src/crash-handler.js';

/**
 * The built entry point (dist, as in oauth-http.test.ts: build first) loaded with
 * `--version`, so it installs its process handlers and starts no server; the wrapper
 * then crashes the process the way a forgotten promise or a throw in a callback would.
 */
const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
const ERRORS_MODULE = path.resolve(import.meta.dirname, '..', '..', 'mcp', 'dist', 'http', 'errors.js');
const SECRET = 'xmcp_at_crash-secret-0123456789';
const VERSION_LINE = /^\d+\.\d+\.\d+/;

function crashEntry(crash: string): { status: number | null; lines: string[] } {
  if (!existsSync(DIST_ENTRY)) throw new Error(`Build first: ${DIST_ENTRY} is missing (npm run build).`);
  const script =
    `process.argv = [process.argv[0], ${JSON.stringify(DIST_ENTRY)}, '--version'];\n` +
    `const { XyteError } = await import(${JSON.stringify(pathToFileURL(ERRORS_MODULE).href)});\n` +
    `await import(${JSON.stringify(pathToFileURL(DIST_ENTRY).href)});\n` +
    crash;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  expect(run.stderr).not.toContain(SECRET);
  return { status: run.status, lines: run.stderr.split('\n').filter(Boolean) };
}

/** The version line, then exactly one process_crash line; returns that line. */
function onlyCrashLine(lines: string[]): Record<string, unknown> {
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(VERSION_LINE);
  return JSON.parse(lines[1]!) as Record<string, unknown>;
}

describe('the hosted entry point on a crash', () => {
  it.each([
    ['unhandled_rejection', `Promise.reject(new Error('token ${SECRET}'));`],
    ['uncaught_exception', `setTimeout(() => { throw new Error('token ${SECRET}'); });`]
  ])('writes one process_crash line without the message and exits 1 (%s)', (reason, crash) => {
    const { status, lines } = crashEntry(crash);

    expect(status).toBe(1);
    expect(onlyCrashLine(lines)).toEqual({
      event: 'process_crash',
      reason,
      error_code: 'Error',
      stack: expect.stringMatching(/^at .+:\d+:\d+\)?$/)
    });
  });

  // A multi-line message that imitates a frame still never reaches the line.
  it('keeps only real stack frames, never the message', () => {
    const { lines } = crashEntry(`Promise.reject(new Error('one\\n    at ${SECRET} (x.js:1:2)'));`);
    expect(onlyCrashLine(lines).stack).toMatch(/^at /);
  });

  it('names the type of a rejected value that is not an Error, without the value', () => {
    const { status, lines } = crashEntry(`Promise.reject('token ${SECRET}');`);
    expect(status).toBe(1);
    expect(onlyCrashLine(lines)).toEqual({
      event: 'process_crash',
      reason: 'unhandled_rejection',
      error_code: 'unknown error',
      value_type: 'string'
    });
  });

  it('still writes the line and exits 1 for an error whose stack is not a string', () => {
    const { status, lines } = crashEntry(
      `const error = new Error('token ${SECRET}'); error.stack = 42; Promise.reject(error);`
    );
    expect(status).toBe(1);
    expect(onlyCrashLine(lines)).toEqual({ event: 'process_crash', reason: 'unhandled_rejection', error_code: 'Error' });
  });

  it("adds an XyteError's kind and its cause's code", () => {
    const { lines } = crashEntry(
      `const error = new XyteError('network', 'token ${SECRET}');\n` +
        `error.cause = Object.assign(new Error('${SECRET}'), { code: 'ECONNRESET' });\n` +
        'Promise.reject(error);'
    );
    expect(onlyCrashLine(lines)).toMatchObject({ error_code: 'XyteError', kind: 'network', cause_code: 'ECONNRESET' });
  });
});

describe('the hosted entry point when the server cannot start', () => {
  // Not a configuration error (those keep their message and hints): the port is taken.
  it('writes one process_crash line with reason startup and exits 1', async () => {
    const taken = createServer();
    // Every interface, as the server binds: on macOS a 127.0.0.1-only listener does not block it.
    await new Promise<void>((resolve) => taken.listen(0, resolve));
    const { port } = taken.address() as { port: number };
    try {
      const run = spawnSync(process.execPath, [DIST_ENTRY], {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          PORT: String(port),
          XYTE_MCP_HTTP_TOKEN: 'xmcp_static_test_token_0123456789',
          XYTE_ORG_API_KEY: 'org-key-abcdef123456'
        }
      });
      expect(run.status).toBe(1);
      expect(run.stderr).not.toMatch(/^\s+at /m);
      const crashes = run.stderr
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(crashes).toEqual([
        { event: 'process_crash', reason: 'startup', error_code: 'EADDRINUSE', stack: expect.stringMatching(/^at /) }
      ]);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});

describe('stackFramesOf', () => {
  const errorWithFrames = (frames: string[]) =>
    Object.assign(new Error('boom'), { stack: ['Error: boom', ...frames.map((frame) => `    at ${frame}`)].join('\n') });

  it('falls back to the first frames when every frame is a library or Node internal', () => {
    const error = errorWithFrames([
      'Layer.handle (/app/node_modules/express/lib/layer.js:1:2)',
      'process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '/app/node_modules/pg/lib/client.js:3:4'
    ]);
    expect(stackFramesOf(error)).toBe(
      'at Layer.handle (/app/node_modules/express/lib/layer.js:1:2) | ' +
        'at process.processTicksAndRejections (node:internal/process/task_queues:95:5) | ' +
        'at /app/node_modules/pg/lib/client.js:3:4'
    );
  });

  it("keeps at most 5 of the server's own frames, before library ones", () => {
    const own = Array.from({ length: 7 }, (_, i) => `step${i} (/app/dist/file.js:${i + 1}:1)`);
    const error = errorWithFrames(['lib (/app/node_modules/x/index.js:1:1)', ...own]);
    expect(stackFramesOf(error)).toBe(own.slice(0, 5).map((frame) => `at ${frame}`).join(' | '));
  });
});

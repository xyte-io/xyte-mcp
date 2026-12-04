#!/usr/bin/env node
import './install-crash-handlers.js';
import { isXyteError } from '@xyteai/mcp/http/errors.js';
import { logError } from '@xyteai/mcp/log.js';
import { VERSION } from '@xyteai/mcp/version.js';
import { logProcessCrash } from './crash-handler.js';
import { startHttpServer } from './transports/http.js';

const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg.startsWith('-'));
if (args.includes('--version') || args.includes('-V')) {
  process.stderr.write(`${VERSION}\n`);
} else if (unknown.length) {
  logError(`unknown argument(s): ${unknown.join(', ')}`);
  process.exitCode = 2;
} else {
  // The listener keeps the process alive. A misconfiguration gets its message and hints, not a
  // stack; anything else gets the crash line, whose message could hold a secret.
  startHttpServer().catch((error: unknown) => {
    if (isXyteError(error) && error.kind === 'config') {
      logError(error.message);
      for (const hint of error.hints) process.stderr.write(`  - ${hint}\n`);
    } else {
      logProcessCrash('startup', error);
    }
    process.exit(1);
  });
}

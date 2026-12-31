import { isXyteError } from '@xyteai/mcp/http/errors.js';
import { errorCodeOf, logEvent } from './log-event.js';

/** Enough of the stack to find the line, short enough to stay one readable log line. */
const LOGGED_STACK_FRAMES = 5;
/** A V8 stack frame: `    at fn (file:line:col)` or `    at file:line:col`. */
const STACK_FRAME = /^\s+at .+(\(.*:\d+:\d+\)|:\d+:\d+)$/;

export type CrashReason = 'unhandled_rejection' | 'uncaught_exception' | 'listener_error' | 'startup';

/**
 * A forgotten promise or a throw in a callback ends the process with one `process_crash`
 * line and exit code 1, and the platform restarts it. Node's own crash output prints the
 * error's message, which can hold a token or a hub answer; this line never does.
 */
export function installCrashHandlers(): void {
  const crash = (reason: CrashReason) => (error: unknown) => {
    logProcessCrash(reason, error);
    process.exit(1);
  };
  process.on('unhandledRejection', crash('unhandled_rejection'));
  process.on('uncaughtException', crash('uncaught_exception'));
}

/** The `process_crash` line; never throws, so the exit after it always runs. */
export function logProcessCrash(reason: CrashReason, error: unknown): void {
  try {
    const cause = error instanceof Error ? error.cause : undefined;
    logEvent('process_crash', {
      reason,
      error_code: errorCodeOf(error),
      value_type: error instanceof Error ? undefined : valueTypeOf(error),
      kind: isXyteError(error) ? error.kind : undefined,
      cause_code: cause === undefined ? undefined : errorCodeOf(cause),
      stack: stackFramesOf(error)
    });
  } catch {
    process.stderr.write(`{"event":"process_crash","reason":"${reason}"}\n`);
  }
}

function valueTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  const name: unknown = (value as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === 'string' ? name : 'object';
}

/**
 * Frames only, never the message the stack starts with: our own code's frames first (not
 * node_modules, not Node's internals), else the first ones.
 */
export function stackFramesOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const header = String(error);
  const stack = error.stack.startsWith(header) ? error.stack.slice(header.length) : error.stack;
  const frames = stack.split('\n').filter((line) => STACK_FRAME.test(line));
  const ours = frames.filter((line) => !line.includes('node_modules') && !line.includes('node:internal'));
  const picked = (ours.length ? ours : frames).slice(0, LOGGED_STACK_FRAMES).map((line) => line.trim());
  return picked.length ? picked.join(' | ') : undefined;
}

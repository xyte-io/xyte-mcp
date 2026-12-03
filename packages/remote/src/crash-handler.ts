import { errorCodeOf, logEvent } from './log-event.js';

/** Enough of the stack to find the line, short enough to stay one readable log line. */
const LOGGED_STACK_FRAMES = 5;

/**
 * A forgotten promise or a throw in a callback ends the process with one `process_crash`
 * line and exit code 1, and the platform restarts it. Node's own crash output prints the
 * error's message, which can hold a token or a hub answer; this line never does.
 */
export function installCrashHandlers(): void {
  const crash = (reason: 'unhandled_rejection' | 'uncaught_exception') => (error: unknown) => {
    logEvent('process_crash', { reason, error_code: errorCodeOf(error), stack: stackFramesOf(error) });
    process.exit(1);
  };
  process.on('unhandledRejection', crash('unhandled_rejection'));
  process.on('uncaughtException', crash('uncaught_exception'));
}

/** The first `at …` frames only: the stack starts with the message, which may span lines. */
function stackFramesOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.stack) return undefined;
  const header = String(error);
  const frames = error.stack.startsWith(header) ? error.stack.slice(header.length) : error.stack;
  const lines = frames
    .split('\n')
    .filter((line) => line.startsWith('    at '))
    .slice(0, LOGGED_STACK_FRAMES)
    .map((line) => line.trim());
  return lines.length ? lines.join(' | ') : undefined;
}

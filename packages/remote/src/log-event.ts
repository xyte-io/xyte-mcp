import { exportEvent, type EventFields } from './event-export.js';

/**
 * One JSON line on stderr per operational event, including request traces
 * and crash diagnostics. See OPERATIONS.md for the fields on each event.
 * Never include credentials, request bodies or tool argument values.
 * External delivery uses its own allowlist, never the full stderr line.
 */
export function logEvent(event: string, fields: EventFields): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
  exportEvent(event, fields);
}

/**
 * What a log line says about a database or network error: its code
 * (`ECONNREFUSED`, a Postgres SQLSTATE such as `28P01`), else its class name.
 * Never the message, which can name the database host and role.
 */
export function errorCodeOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code.length > 0 ? code : error.name;
  }
  return 'unknown error';
}

/**
 * Error taxonomy. Every one of these is turned into an `isError` tool result
 * rather than a JSON-RPC protocol error, so the model can read the reason and
 * correct itself.
 */

export type ErrorKind =
  | 'config'
  | 'validation'
  | 'write-blocked'
  | 'unknown-endpoint'
  | 'http'
  /** Hub rejected the OAuth sign-in or its refresh; the hints say whether to reconnect or just retry later. */
  | 'auth'
  | 'network'
  | 'timeout';

/** Hub paused the OAuth application: temporary, and the sign-in is kept (403 `application_paused`). */
export const APPLICATION_PAUSED_HINT =
  'This connection is temporarily paused. You are still signed in, so there is no need to reconnect. Try again later.';

/** Hub answered 429; the hosted server and stdio both pass it on without a retry. */
export const RATE_LIMITED_HINT = 'The Xyte API rate limit was reached. Wait a minute, then try again.';

/** Structured diagnostics travel separately from the message, which may quote user input. */
export type RequestValidation =
  | { kind: 'missing_parameter' | 'invalid_value'; pathParameter: string }
  | { kind: 'unsupported_path' | 'unsupported_filter' | 'unsupported_body' | 'unsupported_fields' | 'wrong_tool' };

export class XyteError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
    /** Commands or arguments that would resolve this, shown to the model. */
    readonly hints: readonly string[] = [],
    readonly validation?: RequestValidation
  ) {
    super(message);
    this.name = 'XyteError';
  }
}

export class XyteHttpError extends XyteError {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly body: unknown,
    readonly endpointKey: string,
    /** RFC 6750 3: hub sets it only when it rejects the bearer token itself. */
    readonly wwwAuthenticate?: string
  ) {
    super('http', `${status} ${statusText} from ${endpointKey}`);
    this.name = 'XyteHttpError';
  }

  /** 5xx and 408 are worth another attempt; 4xx are the caller's problem. */
  get retriable(): boolean {
    return this.status >= 500 || this.status === 408;
  }
}

export function isXyteError(error: unknown): error is XyteError {
  return error instanceof XyteError;
}

/** A foreign error's own code or class name (`28P01`, `ECONNRESET`, `TypeError`). */
export const NATIVE_ERROR_CODE = /^[A-Za-z0-9_]{1,64}$/;

/**
 * The code a failed call's log line may carry, before the host checks its shape: hub's
 * `error_code` on an XyteHttpError; for an error that is not ours, its own `code` (a SQLSTATE,
 * an errno) when that is an identifier, else its class name (`TypeError`), so a bug is
 * visible. Never a message.
 */
export function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof XyteHttpError) {
    const body = error.body;
    const errorCode = typeof body === 'object' && body !== null ? (body as { error_code?: unknown }).error_code : undefined;
    return typeof errorCode === 'string' ? errorCode : undefined;
  }
  if (isXyteError(error) || !(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && NATIVE_ERROR_CODE.test(code) ? code : error.name;
}

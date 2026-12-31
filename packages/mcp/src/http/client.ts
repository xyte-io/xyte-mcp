import { XyteError, XyteHttpError } from './errors.js';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Only used to label errors. */
  endpointKey: string;
  /**
   * The caller's own cancel (the hosted server's per-call deadline): once aborted, the request in
   * flight is aborted and nothing more is sent, not even a retry.
   */
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  durationMs: number;
  attempts: number;
  data: unknown;
  /** Set when a write was answered 2xx but its reply body never fully arrived, and why. */
  bodyLost?: 'timeout' | 'network';
}

export interface HttpClient {
  request(request: HttpRequest): Promise<HttpResponse>;
}

export interface HttpClientOptions {
  /** Per attempt, from sending the request to the last byte of the reply. */
  timeoutMs?: number;
  retryAttempts?: number;
  retryBackoffMs?: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_ATTEMPTS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 250;

/**
 * Only reads are retried. Repeating a write can duplicate a side effect — send a
 * command twice, create two records — or hide one: a DELETE that landed answers
 * its repeat with 404.
 */
const RETRIED_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const isRetried = (request: HttpRequest): boolean =>
  RETRIED_METHODS.has(request.method.toUpperCase());

/** Failures to connect at all, so the request never left this machine. */
const NOT_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

/** fetch reports every network failure as "fetch failed" and keeps the reason in `cause`. */
function wasNotSent(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === 'string' && NOT_SENT_CODES.has(cause.code);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? sleep;

  return {
    async request(request: HttpRequest): Promise<HttpResponse> {
      const maxAttempts = isRetried(request) ? retryAttempts + 1 : 1;
      const startedAt = performance.now();

      for (let attempt = 1; ; attempt += 1) {
        if (request.signal?.aborted) throw cancelled(request);
        try {
          const response = await attemptOnce(fetchImpl, request, timeoutMs);
          return { ...response, durationMs: elapsed(startedAt), attempts: attempt };
        } catch (error) {
          // Whatever failed after the caller's cancel (the body read, a late 5xx), nobody waits for it.
          if (request.signal?.aborted) throw cancelled(request);
          const retriable =
            (error instanceof XyteHttpError && error.retriable) ||
            (error instanceof XyteError &&
              (error.kind === 'network' || error.kind === 'timeout'));
          if (!retriable || attempt >= maxAttempts) {
            if (attempt > 1 && error instanceof XyteError && !(error instanceof XyteHttpError)) {
              const total = `(${attempt} attempts, ${elapsed(startedAt)}ms in total)`;
              throw new XyteError(error.kind, `${error.message} ${total}`, error.hints);
            }
            throw error;
          }
          // Not interrupted by an abort (at most retryBackoffMs × attempt); checked after it.
          await sleepImpl(retryBackoffMs * attempt);
        }
      }
    }
  };
}

/**
 * For a direct caller of the client. Under the hosted server's withDeadline the deadline's own
 * timeout error has already won the race, so this one is never seen there.
 */
function cancelled(request: HttpRequest): XyteError {
  return new XyteError('timeout', `Request to ${request.endpointKey} was cancelled`);
}

function elapsed(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

async function attemptOnce(
  fetchImpl: typeof fetch,
  request: HttpRequest,
  timeoutMs: number
): Promise<Omit<HttpResponse, 'durationMs' | 'attempts'>> {
  const controller = new AbortController();
  // One timer covers the headers and the body. Racing it means the attempt ends on time
  // even if a body read ignores the signal.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
  let onAbort: (() => void) | undefined;

  let response: Response | undefined;
  let data: unknown;
  try {
    // A fetch wrapper can throw synchronously. Only start listening once there is a promise to race.
    const pending = fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      signal
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    response = await Promise.race([pending, aborted]);
    data = await Promise.race([parseBody(response), aborted]);
  } catch (error) {
    const kind = signal.aborted ? 'timeout' : 'network';
    if (!response || (response.ok && isRetried(request))) {
      throw new XyteError(
        kind,
        kind === 'timeout'
          ? `Request to ${request.endpointKey} timed out after ${timeoutMs}ms`
          : `Network error calling ${request.endpointKey}: ${error instanceof Error ? error.message : String(error)}`,
        wasNotSent(error)
          ? ['Xyte could not be reached, so the request was not sent. Check the connection or the hub URL.']
          : []
      );
    }
    // The write landed: report its status rather than an unknown outcome.
    if (response.ok) {
      return { status: response.status, statusText: response.statusText, data: undefined, bodyLost: kind };
    }
    // An error status is still the answer; it is thrown below without its body.
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new XyteHttpError(
      response.status,
      response.statusText,
      data,
      request.endpointKey,
      response.headers.get('www-authenticate') ?? undefined
    );
  }

  return { status: response.status, statusText: response.statusText, data };
}

async function parseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;

  const text = await response.text();
  if (!text) return undefined;

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('json')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Server claimed JSON and sent something else; surface it verbatim
      // rather than throwing, so the caller can see what arrived.
      return { raw: text };
    }
  }
  return { raw: text };
}

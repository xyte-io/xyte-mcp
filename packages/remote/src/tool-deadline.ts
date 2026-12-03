import type { HttpClient, HttpRequest } from '@xyteai/mcp/http/client.js';
import { XyteError } from '@xyteai/mcp/http/errors.js';

/**
 * A hub client whose requests fail with a `timeout` at `deadlineAt` (a `performance.now()`
 * time), however many retries or a token refresh they are waiting on, so a tool call answers
 * before the platform router drops the request.
 *
 * At the deadline the caller is answered first, then the hub request is aborted through its
 * signal, so nothing more is sent. A hub token refresh never gets the signal: it finishes or
 * fails on its own timer, and the next call uses the pair it saved.
 */
export function withDeadline(http: HttpClient, deadlineAt: number): HttpClient {
  return {
    async request(request) {
      const remainingMs = deadlineAt - performance.now();
      if (remainingMs <= 0) throw deadlinePassed(request);
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(deadlinePassed(request));
          controller.abort();
        }, remainingMs);
      });
      try {
        // race() handles the losing request's later rejection, so it is never unhandled.
        return await Promise.race([http.request({ ...request, signal: controller.signal }), deadline]);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

function deadlinePassed(request: HttpRequest): XyteError {
  const changes = !['GET', 'HEAD'].includes(request.method.toUpperCase());
  return new XyteError('timeout', `${request.endpointKey} did not finish within the time limit.`, [
    changes
      ? 'The change may have gone through. Read it back before you repeat it.'
      : 'Try again, or narrow the request (for example a filter or a smaller page).'
  ]);
}

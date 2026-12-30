import { createHttpClient, type HttpClient } from './http/client.js';
import type { Credentials, ServerConfig } from './config.js';
import type { ErrorKind, RequestValidation } from './http/errors.js';

/** Why a tool call failed, as the tool reports it for the host's log line. */
export interface ToolFailure {
  /** 'exception' when the error was not one of ours (a bug, or an unexpected library error). */
  readonly reason: ErrorKind | 'exception';
  /** Catalog key the call was refused for; used only when the call made no hub request. */
  readonly endpoint?: string;
  /**
   * On `http`: hub's machine-readable `error_code`; on `exception`: the error's own code (a
   * SQLSTATE, an errno) or else its class name. The host drops one that is not an identifier.
   */
  readonly errorCode?: string;
  readonly validation?: RequestValidation;
}

/**
 * Everything a tool is allowed to depend on.
 *
 * Tools receive this and nothing else — no `process.env`, no transport, no
 * global state. Swapping stdio for an HTTP/OAuth transport means building this
 * object differently (per-request credentials instead of per-process ones),
 * with no change to any tool.
 */
export interface ToolContext {
  readonly http: HttpClient;
  readonly credentials: Credentials;
  readonly baseUrls: { readonly hub: string; readonly entry: string };
  /** When false, only GET/HEAD endpoints may be called. */
  readonly allowWrites: boolean;
  /** Literal secret values to strip from anything returned to the caller. */
  readonly secrets: readonly string[];
  /**
   * True when the host records every tool call itself (the hosted server's `tool_call` event,
   * which also names the connection), so xyte_api_write skips its own plain stderr write line.
   */
  readonly toolCallsLoggedByHost?: boolean;
  /**
   * Set when the host logs tool calls: a tool calls it before it returns an error result, so the
   * host's line says why. Never pass caller input (such as an unknown key) in it.
   */
  readonly recordToolFailure?: (failure: ToolFailure) => void;
}

export function createToolContext(config: ServerConfig, http?: HttpClient): ToolContext {
  return {
    http: http ?? createHttpClient({ timeoutMs: config.timeoutMs }),
    credentials: config.credentials,
    baseUrls: config.baseUrls,
    allowWrites: config.allowWrites,
    // A credential is either a bare API key or a hub OAuth token; in both
    // shapes the token values must never reach the caller.
    secrets: Object.values(config.credentials).flatMap((value) => {
      if (typeof value === 'string') return value.length > 0 ? [value] : [];
      return value ? [value.accessToken] : [];
    })
  };
}

import type { HubOAuthCredential } from '../config.js';
import { VERSION } from '../version.js';
import { XyteError } from './errors.js';
import type { EndpointSpec } from '../catalog/types.js';
import type { ToolContext } from '../context.js';
import type { HttpRequest } from './client.js';

export type PathArgs = Record<string, string | number>;
export type QueryArgs = Record<string, string | number | boolean>;

export interface CallArgs {
  path?: PathArgs;
  query?: QueryArgs;
  body?: unknown;
}

/**
 * Turn an endpoint spec plus caller arguments into a concrete request.
 *
 * Arguments are validated against the spec here rather than being forwarded
 * blindly, so a typo comes back as a precise message instead of a hub 4xx.
 */
export function buildRequest(
  endpoint: EndpointSpec,
  args: CallArgs,
  context: ToolContext
): HttpRequest {
  const credential = context.credentials[endpoint.authScope];
  if (!credential && typeof context.credentials.organization === 'object') {
    // A Xyte sign-in yields an organization token only; no key to set fixes that.
    throw new XyteError(
      'config',
      `${endpoint.key} needs a ${endpoint.authScope} API key; ${endpoint.authScope} endpoints are not available through a Xyte sign-in.`,
      ['Use an organization endpoint, or a local server configured with a partner API key.']
    );
  }
  if (!credential) {
    throw new XyteError(
      'config',
      `${endpoint.key} needs a ${endpoint.authScope} API key, which is not configured.`,
      // Model-facing, so no setting name (README names the variable for operators).
      [`This connection has no ${endpoint.authScope} access; whoever set it up can add a ${endpoint.authScope} API key.`]
    );
  }

  const pathArgs = args.path ?? {};
  const queryArgs = args.query ?? {};

  const missing = endpoint.pathParams.filter((name) => !(name in pathArgs));
  if (missing.length) {
    throw new XyteError(
      'validation',
      `${endpoint.key} is missing required path parameter(s): ${missing.join(', ')}`,
      [`Required: ${endpoint.pathParams.join(', ') || '(none)'}`],
      { kind: 'missing_parameter', pathParameter: missing[0]! }
    );
  }

  const unexpectedPath = Object.keys(pathArgs).filter(
    (name) => !endpoint.pathParams.includes(name)
  );
  if (unexpectedPath.length) {
    throw new XyteError(
      'validation',
      `${endpoint.key} does not accept path parameter(s): ${unexpectedPath.join(', ')}`,
      [`Accepted: ${endpoint.pathParams.join(', ') || '(none)'}`],
      { kind: 'unsupported_path' }
    );
  }

  const unexpectedQuery = Object.keys(queryArgs).filter(
    (name) => !endpoint.queryParams.includes(name)
  );
  if (unexpectedQuery.length) {
    throw new XyteError(
      'validation',
      `${endpoint.key} does not accept query parameter(s): ${unexpectedQuery.join(', ')}`,
      [`Accepted: ${endpoint.queryParams.join(', ') || '(none)'}`],
      { kind: 'unsupported_filter' }
    );
  }

  const sendsBody = !['GET', 'HEAD'].includes(endpoint.method);
  if (args.body !== undefined && !sendsBody) {
    throw new XyteError(
      'validation',
      `${endpoint.key} is a ${endpoint.method} and does not take a request body.`,
      ['Use query parameters instead.'],
      { kind: 'unsupported_body' }
    );
  }

  const url = new URL(`${context.baseUrls[endpoint.base]}${substitutePath(endpoint, pathArgs)}`);
  for (const [name, value] of Object.entries(queryArgs)) {
    if (value === undefined || value === null) continue;
    // Hosts often copy display labels such as "Unavailable,Offline". Hub expects lowercase enums.
    const normalizeStatus = (endpoint.key === 'organization.devices.getDevices' &&
      (name === 'status' || name === 'effective_status')) ||
      (name === 'status' && (endpoint.key === 'organization.devices.getHistories' ||
        endpoint.key === 'organization.incidents.getIncidents'));
    url.searchParams.set(name, normalizeStatus ? String(value).toLowerCase() : String(value));
  }

  const hasBody = sendsBody && args.body !== undefined;

  return {
    method: endpoint.method,
    url: url.toString(),
    headers: {
      Accept: 'application/json',
      ...authHeaders(credential),
      ...(hasBody ? { 'Content-Type': 'application/json' } : {})
    },
    ...(hasBody ? { body: JSON.stringify(args.body) } : {}),
    endpointKey: endpoint.key
  };
}

/**
 * An API key goes in `Authorization` bare (the hub expects no "Bearer" scheme).
 * A hub OAuth token goes as a Bearer — it already names its organization, so
 * no `tenant` header — plus `X-Xyte-Client`, which hub's call log shows.
 */
function authHeaders(credential: string | HubOAuthCredential): Record<string, string> {
  if (typeof credential === 'string') return { Authorization: credential };
  return {
    Authorization: `Bearer ${credential.accessToken}`,
    'X-Xyte-Client': `xyte-mcp/${VERSION}`
  };
}

function substitutePath(endpoint: EndpointSpec, pathArgs: PathArgs): string {
  return endpoint.pathTemplate.replace(/:(\w+)/g, (_match, name: string) => {
    const value = pathArgs[name];
    const text = String(value).trim();
    if (!text) {
      throw new XyteError(
        'validation',
        `${endpoint.key}: path parameter "${name}" is empty.`,
        [],
        { kind: 'invalid_value', pathParameter: name }
      );
    }
    // encodeURIComponent leaves dots alone, and URL normalisation then turns
    // "/devices/.." into a different endpoint than the one the catalog names.
    if (text === '.' || text === '..') {
      throw new XyteError(
        'validation',
        `${endpoint.key}: path parameter "${name}" cannot be "${text}".`,
        [],
        { kind: 'invalid_value', pathParameter: name }
      );
    }
    // Encoded, "../users" still reaches the hub as "..%2Fusers", and a server
    // or proxy that decodes it walks out of the endpoint. No hub id carries
    // these characters, so refuse them rather than trust every hop to agree.
    if (/[/\\%]/.test(text)) {
      throw new XyteError(
        'validation',
        `${endpoint.key}: path parameter "${name}" cannot contain "/", "\\" or "%".`,
        ['Pass the bare id, as returned by the hub.'],
        { kind: 'invalid_value', pathParameter: name }
      );
    }
    return encodeURIComponent(text);
  });
}

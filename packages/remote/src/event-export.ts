import { allEndpoints, getEndpoint } from '@xyteai/mcp/catalog/catalog.js';
import { logError } from '@xyteai/mcp/log.js';

export type EventFields = Record<string, string | number | boolean | undefined>;

const key = process.env.XYTE_MCP_CORALOGIX_KEY?.trim();
const applicationName = process.env.XYTE_MCP_CORALOGIX_APPLICATION?.trim();
const enabled = key && applicationName && key !== applicationName &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(applicationName);
const EVENTS = new Set(['mcp_request', 'tool_call', 'sign_in', 'hub_refresh', 'revoke']);
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const VALIDATION_FIELDS = new Set([
  'arguments', 'key', 'path', 'query', 'fields', 'body', 'confirm', 'namespace', 'group', 'method', 'search', 'readOnly',
  ...allEndpoints().flatMap((endpoint) => [
    ...endpoint.pathParams.map((name) => 'path.' + name),
    ...endpoint.queryParams.map((name) => 'query.' + name)
  ])
]);
const LABELS = {
  outcome: ['ok', 'error', 'aborted', 'failed', 'denied', 'already_complete', 'rejected', 'rate_limited',
    'invalid_grant', 'client_rejected', 'unreachable', 'unknown'],
  reason: [
    'invalid_token', 'missing_token', 'unavailable', 'post_only', 'rate_limit', 'body_too_large',
    'unsupported_media_type', 'not_acceptable', 'missing_rpc_id', 'batch', 'invalid_json',
    'unsupported_protocol', 'invalid_envelope', 'method_not_found', 'invalid_params', 'sdk_rejected',
    'unknown_tool', 'invalid_arguments', 'body_read_failed', 'internal_error', 'http', 'network',
    'timeout', 'auth', 'validation', 'write-blocked', 'unknown-endpoint', 'config', 'exception',
    'client', 'invalid_grant', 'refresh_unknown', 'hub_save_failed', 'unreadable_token',
    'error', 'store', 'ip_limit', 'pool_full', 'expired', 'csrf', 'cookie', 'not_approved',
    'hub_error', 'client_unregistered', 'exchange'
  ],
  stage: ['auth', 'http', 'body', 'transport', 'sdk', 'tool'],
  tool: ['xyte_endpoints_list', 'xyte_endpoint_describe', 'xyte_api_read', 'xyte_count_devices', 'xyte_api_write', 'unknown'],
  method: [
    'initialize', 'notifications/initialized', 'notifications/cancelled', 'notifications/progress',
    'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'resources/read',
    'resources/subscribe', 'resources/unsubscribe', 'prompts/list', 'prompts/get', 'logging/setLevel',
    'completion/complete', 'tasks/list', 'tasks/get', 'tasks/result', 'tasks/cancel', 'unknown'
  ],
  validation_reason: ['missing_parameter', 'invalid_value', 'unsupported_path', 'unsupported_filter',
    'unsupported_body', 'unsupported_fields', 'wrong_tool', 'wrong_type'],
  expected_type: ['object', 'string', 'boolean', 'string_array', 'string_or_number', 'string_or_number_or_boolean']
};

// Construct a new record. Log messages, argument shapes, error codes and stacks stay local.
function cleanEvent(event: string, fields: EventFields): EventFields {
  const clean: EventFields = { event };
  for (const name of ['user', 'organization', 'request_id']) {
    const value = fields[name];
    if (typeof value === 'string' && UUID.test(value)) clean[name] = value;
  }
  for (const name of ['status', 'hub_status', 'duration_ms', 'rpc_code']) {
    if (Number.isSafeInteger(fields[name])) clean[name] = fields[name];
  }
  for (const [name, labels] of Object.entries(LABELS)) {
    const value = fields[name];
    if (typeof value === 'string' && labels.includes(value)) clean[name] = value;
  }
  if (event === 'tool_call') {
    if (Number.isSafeInteger(fields.hub_requests)) clean.hub_requests = fields.hub_requests;
    if (typeof fields.has_total_count === 'boolean') clean.has_total_count = fields.has_total_count;
    if (typeof fields.projected === 'boolean') clean.projected = fields.projected;
  }
  const { connection, client, validation_field, endpoint, handled } = fields;
  if (typeof connection === 'string' && /^\d{1,20}$/.test(connection)) clean.connection = connection;
  // The client field on sign_in failures contains the raw OAuth registration ID.
  if ((event === 'mcp_request' || event === 'tool_call') && typeof client === 'string' &&
      ['copilot', 'chatgpt', 'claude', 'unknown'].includes(client)) clean.client = client;
  if (typeof handled === 'boolean') clean.handled = handled;
  if (typeof endpoint === 'string' && getEndpoint(endpoint)) clean.endpoint = endpoint;
  if (typeof validation_field === 'string' && VALIDATION_FIELDS.has(validation_field)) {
    clean.validation_field = validation_field;
  }
  return clean;
}

const pending: { timestamp: number; text: EventFields }[] = [];
let busy = false;
let nextWarning = 0;

function reportDrop(): void {
  if (Date.now() < nextWarning) return;
  nextWarning = Date.now() + 60_000;
  logError('Coralogix export dropped one or more events');
}

function schedule(): void {
  if (busy || !pending.length) return;
  busy = true;
  setTimeout(flush, 250).unref();
}

async function flush(): Promise<void> {
  const batch = pending.splice(0);
  try {
    const response = await fetch('https://ingress.eu1.coralogix.com/logs/v1/singles', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
      body: JSON.stringify(batch.map((entry) => ({ applicationName, subsystemName: 'web', severity: 3, ...entry })))
    });
    await response.body?.cancel();
    if (!response.ok) reportDrop();
  } catch {
    // Neither the response nor an exception that could contain credentials is safe to log.
    reportDrop();
  } finally {
    busy = false;
    schedule();
  }
}

/** At most one batch sending and one waiting. No retries or shutdown delay. */
export function exportEvent(event: string, fields: EventFields): void {
  if (!enabled || !EVENTS.has(event)) return;
  if (pending.length >= 100) return reportDrop();
  pending.push({ timestamp: Date.now(), text: cleanEvent(event, fields) });
  schedule();
}

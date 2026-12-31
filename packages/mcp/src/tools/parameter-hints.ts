import type { EndpointSpec } from '../catalog/types.js';

type Hints = Readonly<Record<string, string>>;

const uuid = 'UUID string';
const iso = 'ISO 8601 datetime string with zone';
const epoch = 'integer Unix seconds';
const deviceStates = 'online|offline|unavailable|error';
const commandStates = 'scheduled|pending|in_progress|done|failed|aborted';
const paymentStates = 'pending|paid|failed|uncollectible|archived|refunded';
const partnerHistory = {
  from: iso + ', within the last month',
  to: iso + ', max 7 calendar days from start',
  status: 'string, exact state'
};

// The Bruno catalog supplies the parameter names. Only attach hints to those
// names: the same name can have different units or valid values on another API.
const shared: Hints = {
  page: 'integer >=1',
  device_id: uuid,
  model_id: uuid,
  device_model_id: uuid,
  connector_id: uuid,
  incident_id: uuid,
  asset_id: uuid,
  organization_id: uuid,
  order_id: uuid,
  payment_id: uuid,
  product_id: uuid,
  coupon_id: uuid,
  sold_product_id: uuid,
  store_listing_id: uuid,
  subscription_id: uuid,
  ticket_id: uuid,
  space_id: 'integer',
  name: 'string',
  search: 'string',
  serial_number: 'string',
  sn: 'string',
  mac: 'MAC address string',
  tag: 'string',
  proxy_id: 'required UUID string',
  device_ip: 'required IP address string',
  created_from: iso + ', inclusive',
  created_to: iso + ', exclusive',
  enabled: 'boolean',
  active: 'boolean',
  edge_only: 'boolean',
  redeemed: 'boolean'
};

const byEndpoint: Readonly<Record<string, Hints>> = {
  'organization.assets.getAssetLabels': { category: 'manufacturer|device_model|device_type|status' },
  'organization.commands.getCommands': { per_page: 'integer 1-500', status: commandStates + ' (comma-separated)' },
  'organization.devices.getDevices': {
    status: deviceStates + ' (comma-separated)',
    effective_status: 'ok|warning|error|offline|disconnected|never_seen (comma-separated)',
    connection_method: 'native|c2c|edge'
  },
  'organization.devices.getHistories': {
    from: epoch, to: epoch + ', max 31 days from start',
    per_page: 'integer 1-1000', status: deviceStates + ' (current)',
    device_id: 'UUID string, required for non-admin users'
  },
  'organization.exports.getExport': { date: 'UTC date string YYYY-MM-DD' },
  'organization.groups.getGroup': { id: uuid },
  'organization.incidents.getIncidents': {
    from: epoch + ', inclusive', to: epoch + ', inclusive',
    per_page: 'integer 1-500', status: 'active|closed',
    priority: 'critical|high|moderate|low|planning',
    title: 'string', description: 'string', issue: 'string', device_model: 'string',
    partner_name: 'string', sub_model: 'string', notified: 'boolean', with_notifications: 'boolean',
    in_maintenance: 'boolean', snoozed: 'boolean', include_suppressed: 'boolean, default false'
  },
  'organization.licenses.getLicenses': {
    state: 'available|inuse|remove|error|disabled|renew (comma-separated)',
    assigned: 'boolean', warranty: 'boolean', transferable: 'boolean',
    bound_device_sn: 'string', order_short_id: 'string',
    expires_before: iso + ', inclusive', expires_after: iso + ', inclusive'
  },
  'organization.models.getModel': { id: uuid },
  'organization.spaces.getSpaces': {
    id: 'integer', parent_id: 'integer', path_includes: 'string',
    space_type: 'root|room|customer|unprovisioned_customer',
    created_before: iso + ', inclusive', created_after: iso + ', inclusive',
    maintenance_scheduled_active: 'boolean', has_maintenance_schedules: 'boolean',
    room_status: 'no_devices|maintenance_mode|error|warning|unknown|healthy'
  },
  'organization.users.getUser': { id: uuid },
  'partner.devices.getCommands': { status: commandStates + ' (one value only)' },
  'partner.devices.getStateHistory': partnerHistory,
  'partner.devices.getStateHistoryMultiDevices': partnerHistory,
  'partner.orders.getOrders': {
    fulfillment_status: 'order_placed|processing|cancelled|available|missing_information|ready|cancelled_during_ready|shipped|delivered',
    payment_status: paymentStates + '|awaiting_po_upload|awaiting_po_approval',
    pending_approval: 'boolean', include_renewals: 'boolean, default false',
    short_id: 'non-empty string', reference_id: 'non-empty string'
  },
  'partner.payments.getPayments': { status: paymentStates },
  'partner.products.getProducts': { archived: 'boolean', type: 'physical|device_license|platform_license|warranty' },
  'partner.subscriptions.getSubscriptions': {
    status: 'active|pending_cancellation|canceled|suspended',
    next_charge_from: iso + ', inclusive', next_charge_to: iso + ', exclusive'
  }
};

export function parameterHints(endpoint: EndpointSpec): Record<string, string> {
  const hints: Record<string, string> = {};
  for (const name of [...endpoint.pathParams, ...endpoint.queryParams]) {
    let hint = byEndpoint[endpoint.key]?.[name] ?? shared[name];
    if (!hint && name === 'per_page') {
      hint = endpoint.namespace === 'partner' || endpoint.group === 'notes' ? 'integer 1-500' : 'integer 1-100';
    }
    if (name === 'device_id' && endpoint.pathParams.includes(name)) {
      hint = uuid + ' from ' + endpoint.namespace + '.devices.getDevices';
    }
    if (hint) hints[name] = hint;
  }
  return hints;
}

export function usesUnixSeconds(hints?: Hints): boolean {
  return Object.values(hints ?? {}).some((hint) => hint.startsWith(epoch));
}

// Short discovery copy. The catalog owns the request parameters and full documentation.
export const lookupSummaries: Readonly<Record<string, string>> = {
  'organization.assets.getAsset': 'Read one asset and its custom fields.',
  'organization.assets.getAssetLabels': 'List the asset labels defined for a category.',
  'organization.assets.getAssets': 'Find assets by name, serial number or space.',
  'organization.commands.getCommands': 'List commands sent to one device, optionally by execution status.',
  'organization.devices.getDevice': 'Read one device by ID, including its current status and space.',
  'organization.devices.getDeviceDetailsHistory': 'Read current and previous details for one device, newest first.',
  'organization.devices.getDevices':
    'List or count current devices. Call xyte_api_read with query.status set to the requested status ' +
    '(online, offline, unavailable, error). For OR use one comma-separated status, e.g. "offline,unavailable". ' +
    'Use effective_status for computed health. Use data.total_count when present for matching rows, including shadow devices. ' +
    'For an unfiltered total counting each merged group once use xyte_count_devices. For full lists set top-level ' +
    'fields to ["id","name","status"], follow next_page until null and check the row count against any exact total. If no total is available, count all pages.',
  'organization.devices.getHistories': 'Read recorded device history over a time range. Empty history cannot prove continuous uptime or downtime. For current inventory use organization.devices.getDevices.',
  'organization.edges.devices.getClaimStatus': 'Check the claim result for a device IP on an edge proxy.',
  'organization.edges.devices.getPingStatus': 'Check the ping result for a device IP on an edge proxy.',
  'organization.edges.getEdges': 'List edge appliances in this organization.',
  'organization.exports.getExport': 'Get download links for a nightly export on a specific UTC date.',
  'organization.exports.getExports': 'List the seven most recent nightly data exports.',
  'organization.getOrganizationInfo': 'Read the organization profile and statistics, including device, user, space and open incident totals.',
  'organization.groups.getGroup': 'Read one organization group by ID.',
  'organization.groups.getGroups': 'List groups in this organization.',
  'organization.incidents.getIncidents':
    'For currently open incidents use status=active and from=0. Otherwise the default creation window is seven days. ' +
    'For incidents created in a period set from and to for that period. Omit status to include both active and closed. ' +
    'Active includes snoozed. Add include_suppressed=true to include suppressed incidents. ' +
    'Organization statistics exclude suppressed and maintenance incidents. Use data.total_count for the matching count. ' +
    'If total_count_capped=true, report it as a lower bound.',
  'organization.licenses.getLicenses': 'Find licenses by assignment, product, device, state or expiration.',
  'organization.maintenanceSchedules.getMaintenanceSchedules': 'List recurring maintenance windows, optionally by space or activity.',
  'organization.maintenanceSchedules.getSpaceMaintenanceSchedules': 'Read one space’s own and inherited maintenance schedules.',
  'organization.models.getModel': 'Read one device model and its supported commands.',
  'organization.models.getModels': 'Search device models the organization can claim.',
  'organization.notes.getAllDeviceNotes': 'List notes across devices.',
  'organization.notes.getAllIncidentNotes': 'List notes across incidents.',
  'organization.notes.getAllSpaceNotes': 'List notes across spaces.',
  'organization.notes.getDeviceNotes': 'List notes for one device.',
  'organization.notes.getIncidentNotes': 'List notes for one incident.',
  'organization.notes.getSpaceNotes': 'List notes for one space.',
  'organization.spaces.getSpace': 'Read one space by ID, including its maintenance state.',
  'organization.spaces.getSpaces':
    'List spaces or rooms by name, hierarchy, type or room status. For a directory, set top-level fields to ' +
    '["id","name","parent_id","space_type"] and follow next_page until null. Include the rows from every page. ' +
    'For rooms alone use query.space_type=room. For filtered counts use data.total_count. ' +
    'For the organization-wide total use statistics.spaces from organization.getOrganizationInfo.',
  'organization.tickets.getTicket': 'Read one organization support ticket by ID.',
  'organization.tickets.getTickets': 'List unresolved support tickets for this organization.',
  'organization.users.getUser': 'Read one organization user by ID.',
  'organization.users.getUsers': 'List users in the organization.',
  'partner.coupons.getCoupons': 'List store coupons for this partner.',
  'partner.devices.getCommands': 'Read command history for one partner device.',
  'partner.devices.getConfiguration': 'Read one partner device’s configuration.',
  'partner.devices.getDeviceInfo': 'Read one partner device by ID, including status.',
  'partner.devices.getDevices': 'Find partner devices by model, serial number or MAC address.',
  'partner.devices.getStateHistory': 'Read state history for one partner device over a time range.',
  'partner.devices.getStateHistoryMultiDevices': 'Read state history across partner devices.',
  'partner.devices.getTelemetries': 'Read telemetry for one partner device.',
  'partner.orders.getOrder': 'Read one store order and its items.',
  'partner.orders.getOrders': 'Find store orders by dates, organization, fulfillment or payment status.',
  'partner.organizations.getOrganizations': 'Find customer organizations by name or tag.',
  'partner.organizationTags.getOrganizationTags': 'List tags for organizing customer accounts.',
  'partner.payments.getPayment': 'Read one store payment by ID.',
  'partner.payments.getPayments': 'Find payments by date, organization or status.',
  'partner.products.getProduct': 'Read a store product by ID.',
  'partner.products.getProducts': 'List store products by type or archive state.',
  'partner.soldProducts.getSoldProduct': 'Read a sold product by ID.',
  'partner.soldProducts.getSoldProducts': 'Find sold products by customer, order, product or redemption.',
  'partner.storeListings.getStoreListing': 'Read one store listing by ID.',
  'partner.storeListings.getStoreListings': 'List the partner’s store listings.',
  'partner.storeSettings.getStoreSettings': 'Read the partner’s store configuration.',
  'partner.subscriptions.getSubscription': 'Read a store subscription by ID.',
  'partner.subscriptions.getSubscriptionInvoiceItems': 'List invoice items for one subscription.',
  'partner.subscriptions.getSubscriptions': 'Find subscriptions by customer, status or next charge date.',
  'partner.tickets.getTicket': 'Read one partner support ticket and its comments.',
  'partner.tickets.getTickets': 'List the partner’s unresolved tickets.'
};

export const exampleQueries: Readonly<Record<string, Record<string, string | number>>> = {
  'organization.devices.getDevices': { status: 'offline', page: 1, per_page: 100 },
  'organization.incidents.getIncidents': { status: 'active', from: 0, per_page: 1 },
  'organization.spaces.getSpaces': { page: 1, per_page: 100 }
};

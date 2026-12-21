const API_SCOPE_CATALOG = Object.freeze([
  { value: 'profile:read', label: 'Token profile', description: 'Inspect the current token identity and effective tenant scope.' },
  { value: 'customers:read', label: 'Customers', description: 'List and read customers, subscriptions, and PPPoE usernames inside the token scope.' },
  { value: 'packages:read', label: 'Packages & Plans', description: 'Read internet/TV package plans and pricing tiers.' },
  { value: 'billing:read', label: 'Billing & Invoices', description: 'Read customer subscriptions, invoices, and payment history.' },
  { value: 'tickets:read', label: 'Support Tickets (Read)', description: 'List and inspect customer support tickets.' },
  { value: 'tickets:write', label: 'Support Tickets (Create)', description: 'Create new support tickets for customers.' },
  { value: 'leads:read', label: 'CRM Leads (Read)', description: 'List and search CRM leads inside the token scope.' },
  { value: 'leads:write', label: 'CRM Leads (Create)', description: 'Create new CRM leads via external integrations.' },
  { value: 'branches:read', label: 'Branches & Resellers', description: 'List branches and resellers configured for this ISP.' },
  { value: 'devices:read', label: 'Managed Devices & OLTs', description: 'List and read managed network devices and OLTs inside the token scope.' },
  { value: 'sms:send', label: 'SMS Gateway', description: 'Send transactional SMS via the configured SMS provider / Kashtrix SMS Gateway.' },
]);

const EXTERNAL_API_ROUTES = Object.freeze([
  {
    method: 'GET', path: '/api/v1/routes', scope: null, title: 'API route catalog',
    description: 'Returns the routes available to the current token.',
  },
  {
    method: 'GET', path: '/api/v1/me', scope: 'profile:read', title: 'Token profile',
    description: 'Returns token name, scopes, expiration, and effective tenant restrictions.',
  },
  {
    method: 'GET', path: '/api/v1/customers', scope: 'customers:read', title: 'List customers',
    description: 'Paginated customer list with contact, subscription, and PPPoE username summary.',
    query: { page: 'Positive integer', limit: '1-100', search: 'Customer ID, name, phone, or username' },
  },
  {
    method: 'GET', path: '/api/v1/customers/:id', scope: 'customers:read', title: 'Get customer',
    description: 'Returns complete customer profile, lead details, subscriptions, and connection usernames.',
  },
  {
    method: 'GET', path: '/api/v1/packages', scope: 'packages:read', title: 'List packages & prices',
    description: 'Returns active package plans and pricing tiers for the ISP.',
  },
  {
    method: 'GET', path: '/api/v1/subscriptions', scope: 'billing:read', title: 'List subscriptions',
    description: 'Paginated customer subscriptions with plan dates and active/paused status.',
    query: { page: 'Positive integer', limit: '1-100', customerId: 'Optional customer ID' },
  },
  {
    method: 'GET', path: '/api/v1/invoices', scope: 'billing:read', title: 'List invoices',
    description: 'Paginated billing invoices inside the token tenant scope.',
    query: { page: 'Positive integer', limit: '1-100', customerId: 'Optional customer ID' },
  },
  {
    method: 'GET', path: '/api/v1/payments', scope: 'billing:read', title: 'List payments',
    description: 'Paginated payment records inside the token tenant scope.',
    query: { page: 'Positive integer', limit: '1-100' },
  },
  {
    method: 'GET', path: '/api/v1/tickets', scope: 'tickets:read', title: 'List support tickets',
    description: 'Paginated support tickets. Supports status and search filters.',
    query: { page: 'Positive integer', limit: '1-100', status: 'OPEN, IN_PROGRESS, RESOLVED, CLOSED' },
  },
  {
    method: 'GET', path: '/api/v1/tickets/:id', scope: 'tickets:read', title: 'Get support ticket',
    description: 'Returns one support ticket with comments and customer details.',
  },
  {
    method: 'POST', path: '/api/v1/tickets', scope: 'tickets:write', title: 'Create support ticket',
    description: 'Creates a new support ticket. Body: { title, description, priority, category, customerId }.',
  },
  {
    method: 'GET', path: '/api/v1/leads', scope: 'leads:read', title: 'List CRM leads',
    description: 'Paginated CRM leads inside the token tenant/branch scope.',
    query: { page: 'Positive integer', limit: '1-100', search: 'Name, phone, or email' },
  },
  {
    method: 'POST', path: '/api/v1/leads', scope: 'leads:write', title: 'Create CRM lead',
    description: 'Creates a new CRM lead. Body: { firstName, lastName, phoneNumber, email, address }.',
  },
  {
    method: 'GET', path: '/api/v1/branches', scope: 'branches:read', title: 'List branches',
    description: 'Returns active branches inside the ISP.',
  },
  {
    method: 'GET', path: '/api/v1/resellers', scope: 'branches:read', title: 'List resellers',
    description: 'Returns active resellers inside the ISP.',
  },
  {
    method: 'GET', path: '/api/v1/devices', scope: 'devices:read', title: 'List managed devices',
    description: 'Paginated managed-device list. Supports page and limit query parameters.',
    query: { page: 'Positive integer', limit: '1-100' },
  },
  {
    method: 'GET', path: '/api/v1/devices/:id', scope: 'devices:read', title: 'Get managed device',
    description: 'Returns one managed device when it belongs to the token tenant and optional branch/reseller scope.',
  },
  {
    method: 'GET', path: '/api/v1/olts', scope: 'devices:read', title: 'List OLTs',
    description: 'Returns OLT devices, port usage, and subscriber counts for the ISP.',
  },
  {
    method: 'POST', path: '/api/v1/sms/send', scope: 'sms:send', title: 'Send SMS',
    description: 'Sends an SMS via the active SMS provider. Body: { to, message, provider? }.',
  },
]);

module.exports = { API_SCOPE_CATALOG, EXTERNAL_API_ROUTES };

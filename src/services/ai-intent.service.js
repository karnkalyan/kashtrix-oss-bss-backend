const { detectLanguage } = require('./ai-agent-router.service');

const ACTIONS = new Set(['LIST', 'GET', 'SEARCH', 'CREATE', 'UPDATE', 'DELETE', 'EXECUTE', 'SYNC', 'RETRY', 'APPROVE', 'REJECT', 'CANCEL', 'EXPLAIN', 'COMPARE', 'CONVERSE']);
const DOMAINS = new Set(['NAS', 'TR069', 'CUSTOMER', 'TICKET', 'BILLING', 'PAYMENT', 'NETWORK', 'SERVICE', 'INVENTORY', 'LEAD', 'MARKETING', 'WORKFORCE', 'GENERAL']);
const AGENTS = new Set(['manager', 'noc', 'support', 'billing', 'finance', 'sales', 'inventory', 'field-operations', 'marketing', 'ceo']);

const TOOL_BY_INTENT = {
  CREATE_NAS: 'createNas',
  UPDATE_NAS: 'updateNas',
  LIST_NAS: 'getNasSummary',
  GET_NAS: 'getNasSummary',
  SYNC_NAS: 'resyncNas',
  CONFIGURE_MIKROTIK_RADIUS: 'configureMikrotikRadius',
  GET_CUSTOMER: 'getCustomer',
  LIST_CUSTOMERS: 'searchCustomers',
  DIAGNOSE_CUSTOMER: 'resolveCustomerIssue',
  GET_CUSTOMER_TICKETS: 'getTicket',
  GET_TR069_DEVICE: 'getTR069DeviceStatus',
  GET_ONT_CONNECTED_DEVICES: 'getOntConnectedDevices',
  RUN_DIAGNOSTIC: 'runDiagnostic',
  RUN_SSH_COMMAND: 'runSshCommand',
  GET_OLT_STATUS: 'getOLTStatus',
  GET_DEVICE_HEALTH: 'getDeviceHealth',
  GET_TICKET: 'getTicket',
  LIST_TICKETS: 'getTicketSummary',
  CREATE_TICKET: 'createTicket',
  GET_INVOICE: 'getInvoice',
  LIST_INVOICES: 'listInvoices',
  GET_INVOICE_SUMMARY: 'getInvoiceSummary',
  GET_REVENUE_SUMMARY: 'getRevenueSummary',
  GET_SERVICE_SUMMARY: 'getServiceSummary',
  LIST_SERVICES: 'listServices',
  GET_INVENTORY: 'getInventory',
  GET_AGENT_PERFORMANCE: 'getAgentPerformance',
  GET_WORKFORCE_DIRECTORY: 'getWorkforceDirectory'
};

const maskText = value =>
  String(value || '').replace(
    /\b(password|passwd|pwd|shared\s*secret|api\s*secret|secret(?:\s*key)?)\s*(?:is|=|:)?\s*["'`]?[^\s,;"'`]+["'`]?/gi,
    '$1 [masked]'
  );

const customerRef = value =>
  String(value || '').match(/\b(?:K-CUST-\d+|CUS-[A-Z0-9-]{4,})\b/i)?.[0]?.toUpperCase() || null;

const ipList = value => [...String(value || '').matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)].map(match => match[0]);

const serialRef = value => {
  const match = String(value || '').match(/\b(?=[A-Z0-9:-]*[A-Z])(?=[A-Z0-9:-]*\d)[A-Z0-9][A-Z0-9:-]{6,}[A-Z0-9]\b/i)?.[0] || null;
  if (!match || /^(?:k-)?cust-|^cus-/i.test(match)) return null;
  return match;
};

const phoneRef = value => String(value || '').match(/\b(?:9[678]\d{8}|\+?977\d{9,10})\b/)?.[0] || null;
const emailRef = value => String(value || '').match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i)?.[0] || null;
const daysRef = value => {
  const m = String(value || '').match(/\b(?:next|last|in|past|within)?\s*(\d{1,3})\s*(?:days?|din|d)\b/i);
  return m ? Number(m[1]) : null;
};

// Normalize common typos, Hinglish, and Romanized Nepali/Hindi operational vocabulary
function normalizeNaturalText(message = '') {
  return String(message || '')
    .toLowerCase()
    .replace(/\bcusts?omer|custmer|customar|grahak\b/g, 'customer')
    .replace(/\bperformanc|perfomance|performace\b/g, 'performance')
    .replace(/\bconnecitivity|conectivity|connectivty\b/g, 'connectivity')
    .replace(/\bdevic|devis|devce\b/g, 'device')
    .replace(/\bdekho|hernu|hera|batao|bhana|bata|khoja|pata lagao|chekc|chek\b/g, 'check')
    .replace(/\bchalena|chal nahi raha|nahi chal|band cha|band hai|kam garena|kaam nahi\b/g, 'not working')
    .replace(/\bdhilo|slow cha|slow hai\b/g, 'slow')
    .replace(/\bbanao|banau|khulau|kholo\b/g, 'create')
    .replace(/\bbadlo|fernu|change gara\b/g, 'update')
    .replace(/\bexpir(?:e|ing|ed)\s+(?:hune|hone|wala)\b/g, 'expiring')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCustomerNameHint(message = '') {
  const stripped = String(message || '')
    .replace(/\b(?:K-CUST-\d+|CUS-[A-Z0-9-]{4,})\b/gi, ' ')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, ' ')
    .replace(/\b(hello|hi|hey|namaste|please|pls|check|show|get|find|look\s*up|status|performance|of|for|about|customer|customers|subscriber|client|and|their|his|her|its|device|devices|details|detail|router|onu|ont|issue|problem|bug|resolve|fix|solve|what|is|the|me|us|can|you|tell|give|report|all|online|offline|ping|test|working|not|slow|internet|wifi|account|profile|info|data|live|billing|invoice|ticket|create|open|raise|log|update|change|ko|ka|ki|ke|chalena|dekho|hernu|hera|batao|bhana|kasto|chalira|cha|hai|ho|nahi|raha|gara|deu)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9@._\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped || stripped.length < 2 || stripped.length > 48) return null;
  if (/^\d+$/.test(stripped)) return null;
  return stripped;
}

function deterministicIntent(message, state = {}) {
  const text = normalizeNaturalText(message);
  const ips = ipList(message);
  const entities = {};
  if (ips[0]) entities.nasIp = ips[0];
  if (ips[1]) entities.radiusServerIp = ips[1];
  const cRef = customerRef(message);
  if (cRef) entities.customerRef = cRef;
  const serial = serialRef(message);
  if (serial) entities.deviceSerial = serial;
  const phone = phoneRef(message);
  if (phone) entities.phone = phone;
  const email = emailRef(message);
  if (email) entities.email = email;
  const days = daysRef(message);
  if (days) entities.days = days;

  let result = {
    language: detectLanguage(message),
    intent: 'CONVERSATION',
    action: 'CONVERSE',
    domain: 'GENERAL',
    targetAgentSlug: 'manager',
    entities,
    understoodSummary: 'Understand user message and respond helpfully',
    requiresClarification: false,
    confidence: 0.55,
    source: 'fallback'
  };

  const isCreate = /\b(create|add|register|provision|setup|set up|open|raise|log|new|onboard)\b/.test(text);
  const isUpdate = /\b(update|edit|change|modify|rename|set)\b/.test(text);
  const isList = /\b(list|show|all|how many|count|summary|every|sabai|sab)\b/.test(text);
  const isCheck = /\b(check|details?|status|find|get|inspect|verify|test|diagnose|audit|report|performance|health)\b/.test(text);
  const isProblem = /\b(issue|problem|bug|error|down|offline|slow|not working|fix|resolve|solve|complaint)\b/.test(text);

  // 1. AI Workforce / Agents Working vs Resting / Performance (HR AI owns this)
  if (/\b(agents?|workforce|team|ai\s+agents?|staff)\b/.test(text) && /\b(performance|report|status|activity|metrics|health|working|not working|rest(?:ing)?|idle|paused|offline|kasto|stats|audit|kaun|which|who)\b/.test(text)) {
    const asksRestOrStatus = /\b(not working|rest(?:ing)?|idle|paused|which|who|kaun)\b/.test(text);
    return {
      ...result,
      intent: asksRestOrStatus ? 'GET_WORKFORCE_DIRECTORY' : 'GET_AGENT_PERFORMANCE',
      action: 'GET',
      domain: 'WORKFORCE',
      targetAgentSlug: 'hr',
      understoodSummary: asksRestOrStatus
        ? 'Audit live AI agents to identify who is working vs resting/idle or paused'
        : `Audit live AI workforce performance across all agents (${days || 30}d) and report`,
      confidence: 0.94
    };
  }

  // 1B. Executive / Daily Report & Email Q&A Dispatch (BEFORE customer email lookup so "mail report to x@y.com" is not mistaken for a customer search)
  const asksEmailReport = Boolean(email) && /\b(send|email|e-mail|mail|bhejo|bhej|forward|deliver|report|summary|briefing|aaj|today)\b/i.test(text);
  const asksDailyReport = /\b(daily|aaj\s*ka|today'?s?|executive|company|management|operations?)\b.{0,50}\b(report|summary|briefing|kpi|mail)\b/i.test(text);
  if (asksEmailReport || asksDailyReport) {
    return {
      ...result,
      intent: 'GET_REVENUE_SUMMARY',
      action: 'EXECUTE',
      domain: 'WORKFORCE',
      targetAgentSlug: 'executive-reporting-analyst-ai',
      understoodSummary: asksEmailReport
        ? `Compile live verified operations answer/report and email it to ${email}`
        : 'Compile live multi-department daily operations & executive KPI report',
      confidence: 0.95
    };
  }

  // 2. Expiring Customers / Renewals
  if (/\b(expir(?:e|ing|ed|y)|renew(?:al)?)\b/.test(text) && /\b(customer|subscriber|account|plan|next|days?|list|which|who)\b/.test(text)) {
    return {
      ...result,
      intent: 'LIST_CUSTOMERS',
      action: 'LIST',
      domain: 'BILLING',
      targetAgentSlug: 'billing',
      understoodSummary: `Find customers expiring${days ? ` within ${days} days` : ' soon'}`,
      confidence: 0.9
    };
  }

  // 2B. Customer ONT Connected Clients / DHCP Hosts (LAN & Wi-Fi devices on user's ONT)
  if (/\b(connected\s*(?:devices?|clients?|hosts?|users?)|kitne\s+connected|kati\s+(?:ota\s+)?connected|devices?\s+connected|dhcp\s*(?:leases?|clients?|hosts?)|wifi\s+clients?|lan\s+clients?)\b/i.test(text)) {
    const queryHint = serial || cRef || phone || email || extractCustomerNameHint(message) || null;
    if (queryHint) entities.query = queryHint;
    if (serial) entities.serialNumber = serial;
    return {
      ...result,
      intent: 'GET_ONT_CONNECTED_DEVICES',
      action: 'GET',
      domain: 'TR069',
      targetAgentSlug: 'noc',
      understoodSummary: queryHint ? `List live connected devices on ${queryHint}'s ONT` : 'List live connected devices on customer ONT',
      confidence: 0.94
    };
  }

  // 3. Specific Customer Lookup / Performance / Troubleshooting (BEFORE generic device/inventory!)
  const mentionsCustomer = /\b(customer|subscriber|client|user)\b/.test(text) || Boolean(cRef || phone || email);
  if (mentionsCustomer && !/\b(how many|total|count)\s+customers?\b/.test(text)) {
    const nameHint = cRef || phone || email || extractCustomerNameHint(message);
    if (nameHint) entities.query = nameHint;
    const diagnosing = isProblem || /\b(performance|device|router|ont|onu|internet|wifi)\b/.test(text);
    return {
      ...result,
      intent: diagnosing ? 'DIAGNOSE_CUSTOMER' : (isList && !nameHint ? 'LIST_CUSTOMERS' : 'GET_CUSTOMER'),
      action: diagnosing ? 'GET' : (isList && !nameHint ? 'LIST' : 'GET'),
      domain: 'CUSTOMER',
      targetAgentSlug: 'support',
      understoodSummary: nameHint
        ? `${diagnosing ? 'Investigate customer & linked device' : 'Look up customer'} "${nameHint}"`
        : 'Search customer records',
      confidence: nameHint ? 0.92 : 0.84
    };
  }

  // 4. Specific TR-069 Device Serial Check
  if (serial || (/\b(tr-?069|acs|genieacs|cpe|ont|onu)\b/.test(text) && (isCheck || isProblem))) {
    return {
      ...result,
      intent: 'GET_TR069_DEVICE',
      action: 'GET',
      domain: 'TR069',
      targetAgentSlug: 'noc',
      understoodSummary: serial ? `Inspect live TR-069 device ${serial}` : 'Check TR-069 / CPE device status',
      confidence: 0.9
    };
  }

  // 5. Server SSH Status (CPU/RAM/Disk/Service) & Live Ping / OLT-to-BNG / Network Diagnostic
  if (/\b(cpu|ram|memory|disk|load|uptime|freeradius|radius\s+server|server|linux|esxi|vmware|firewall|ssh|telnet)\b/.test(text) && (ips[0] || /\b(radius|server|host|10\.)\b/.test(text)) && (isCheck || isProblem || /\b(usage|load|status)\b/.test(text))) {
    if (ips[0]) entities.target = ips[0];
    else if (/radius/i.test(text)) entities.target = 'radius';
    return {
      ...result,
      intent: 'RUN_SSH_COMMAND',
      action: 'EXECUTE',
      domain: 'NETWORK',
      targetAgentSlug: 'noc',
      understoodSummary: `Run live SSH health/CPU diagnostic on ${entities.target || 'target server'}`,
      confidence: 0.91
    };
  }
  if (/\b(ping|traceroute|connectivity|reachability|ssh|olt|bng|mikrotik|vlan|nokia|huawei|cisco|juniper|fortigate)\b/.test(text)) {
    const isOltOnly = /\bolt\b/.test(text) && !/\b(ping|connectivity|bng|vlan|ssh|diagnos|\d{2,3}\b)\b/.test(text);
    if (ips[0]) entities.targetIp = ips[0];
    return {
      ...result,
      intent: isOltOnly ? 'GET_OLT_STATUS' : 'RUN_DIAGNOSTIC',
      action: isOltOnly ? 'GET' : 'EXECUTE',
      domain: 'NETWORK',
      targetAgentSlug: 'noc',
      understoodSummary: isOltOnly ? 'Check OLT status and port utilization' : 'Run live network/device diagnostic & connectivity test',
      confidence: 0.88
    };
  }

  // 6. NAS / RADIUS
  if (/\b(nas|radius|pppoe)\b/.test(text)) {
    if (/\b(mikrotik|router)\b/.test(text) && /\b(configure|add|set up|connect)\b/.test(text)) {
      return { ...result, intent: 'CONFIGURE_MIKROTIK_RADIUS', action: 'EXECUTE', domain: 'NETWORK', targetAgentSlug: 'noc', understoodSummary: 'Configure MikroTik RADIUS integration', confidence: 0.86 };
    }
    if (isUpdate) return { ...result, intent: 'UPDATE_NAS', action: 'UPDATE', domain: 'NAS', targetAgentSlug: 'noc', understoodSummary: 'Update NAS server configuration', confidence: 0.86 };
    if (isCreate) return { ...result, intent: 'CREATE_NAS', action: 'CREATE', domain: 'NAS', targetAgentSlug: 'noc', understoodSummary: 'Create NAS server', confidence: 0.86 };
    if (/\b(resync|re-sync|synchroni[sz]e|sync)\b/.test(text)) return { ...result, intent: 'SYNC_NAS', action: 'SYNC', domain: 'NAS', targetAgentSlug: 'noc', understoodSummary: 'Resync NAS servers', confidence: 0.85 };
    return { ...result, intent: isList ? 'LIST_NAS' : 'GET_NAS', action: isList ? 'LIST' : 'GET', domain: 'NAS', targetAgentSlug: 'noc', understoodSummary: 'Check NAS / RADIUS status', confidence: 0.8 };
  }

  // 7. Tickets / Support
  if (/\btickets?|complaints?\b/.test(text)) {
    if (isCreate) return { ...result, intent: 'CREATE_TICKET', action: 'CREATE', domain: 'TICKET', targetAgentSlug: 'support', understoodSummary: 'Create a support ticket', confidence: 0.88 };
    return { ...result, intent: state.selectedCustomerId || cRef ? 'GET_CUSTOMER_TICKETS' : 'LIST_TICKETS', action: 'LIST', domain: 'TICKET', targetAgentSlug: 'support', understoodSummary: 'Check support tickets', confidence: 0.82 };
  }

  // 8. Billing / Invoices / Revenue
  if (/\b(revenue|collection|profit|finance|kpi|executive|kamai|earning)\b/.test(text)) {
    const period = /\b(today|today's|aaj|aaja|aajko|aaj\s+ka)\b/.test(text)
      ? 'today'
      : /\b(yesterday|hizo|hijo|kal)\b/.test(text)
        ? 'yesterday'
        : /\b(week|hafta|hapta)\b/.test(text)
          ? 'this_week'
          : /\b(month|mahina)\b/.test(text)
            ? 'this_month'
            : 'all';
    return {
      ...result,
      intent: 'GET_REVENUE_SUMMARY',
      action: 'GET',
      domain: 'BILLING',
      targetAgentSlug: /\b(kpi|executive)\b/.test(text) ? 'ceo' : 'finance',
      entities: { ...result.entities, period, query: text },
      understoodSummary: `Review ${period === 'all' ? '' : `${period.replace('_', ' ')} `}revenue, collections, and executive KPIs`.trim(),
      confidence: 0.88
    };
  }
  if (/\b(invoices?|bills?|payments?|due|balance|outstanding)\b/.test(text)) {
    return { ...result, intent: isList ? 'LIST_INVOICES' : 'GET_INVOICE_SUMMARY', action: isList ? 'LIST' : 'GET', domain: 'BILLING', targetAgentSlug: 'billing', understoodSummary: 'Check billing and invoice records', confidence: 0.82 };
  }

  // 9. Inventory / Stock (ONLY when explicitly about warehouse/stock/inventory!)
  if (/\b(inventory|warehouse|stock|drum|procurement|rma)\b/.test(text)) {
    return { ...result, intent: 'GET_INVENTORY', action: 'GET', domain: 'INVENTORY', targetAgentSlug: 'inventory', understoodSummary: 'Check warehouse inventory and stock levels', confidence: 0.84 };
  }

  // 10. Marketing / Campaigns
  if (/\b(campaign|marketing|promo|broadcast|bulk sms|winback)\b/.test(text)) {
    return { ...result, intent: 'CONVERSATION', action: isCreate ? 'CREATE' : 'GET', domain: 'MARKETING', targetAgentSlug: 'marketing', understoodSummary: 'Coordinate marketing campaign', confidence: 0.84 };
  }

  // 11. Generic Device Health (only when NOT about a customer)
  if (/\b(devices?|routers?|switches?|servers?)\b/.test(text) && (isCheck || isList || isProblem)) {
    return { ...result, intent: 'GET_DEVICE_HEALTH', action: 'GET', domain: 'NETWORK', targetAgentSlug: 'noc', understoodSummary: 'Check managed network device health', confidence: 0.8 };
  }

  // 12. Services
  if (/\bservices?\b/.test(text)) {
    return { ...result, intent: isList ? 'LIST_SERVICES' : 'GET_SERVICE_SUMMARY', action: isList ? 'LIST' : 'GET', domain: 'SERVICE', targetAgentSlug: 'manager', understoodSummary: 'Check ISP service catalog', confidence: 0.76 };
  }

  return result;
}

function validateStructuredIntent(candidate, fallback) {
  if (!candidate || typeof candidate !== 'object') return null;
  const action = String(candidate.action || '').toUpperCase();
  const domain = String(candidate.domain || '').toUpperCase();
  const slug = String(candidate.targetAgentSlug || '').toLowerCase();
  const confidence = Number(candidate.confidence);
  if (!ACTIONS.has(action) || !DOMAINS.has(domain) || !slug || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  const intent = String(candidate.intent || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (!intent) return null;
  return {
    language: String(candidate.language || fallback.language || 'en').slice(0, 20),
    intent,
    action,
    domain,
    targetAgentSlug: AGENTS.has(slug) ? slug : slug, // allow custom agent slugs too
    entities: candidate.entities && typeof candidate.entities === 'object' ? { ...(fallback.entities || {}), ...candidate.entities } : (fallback.entities || {}),
    understoodSummary: String(candidate.understoodSummary || fallback.understoodSummary || '').slice(0, 180),
    requiresClarification: Boolean(candidate.requiresClarification),
    confidence,
    source: 'model'
  };
}

  async function resolveStructuredIntent({ provider, message, state, history = [], authorizedTools = [] }) {
    const fallback = deterministicIntent(message, state);
    if (!provider || typeof provider.detectIntent !== 'function') {
      return { ...fallback, toolName: TOOL_BY_INTENT[fallback.intent] || null, fallbackReason: 'PROVIDER_INTENT_UNAVAILABLE' };
    }
    try {
      const candidate = await provider.detectIntent({
        message: maskText(message),
        state,
        history: history.slice(-10),
        authorizedTools: authorizedTools.map(tool => tool.name || tool)
      });
      const valid = validateStructuredIntent(candidate, fallback);
      if (!valid || valid.confidence < 0.65) {
        return { ...fallback, toolName: TOOL_BY_INTENT[fallback.intent] || null, fallbackReason: valid ? 'LOW_CONFIDENCE' : 'INVALID_MODEL_INTENT' };
      }
      return { ...valid, toolName: TOOL_BY_INTENT[valid.intent] || candidate.toolName || null, fallbackReason: null };
    } catch (error) {
      return { ...fallback, toolName: TOOL_BY_INTENT[fallback.intent] || null, fallbackReason: error.code || 'PROVIDER_INTENT_ERROR' };
    }
  }

  module.exports = {
    ACTIONS,
    DOMAINS,
    TOOL_BY_INTENT,
    normalizeNaturalText,
    extractCustomerNameHint,
    deterministicIntent,
    validateStructuredIntent,
    resolveStructuredIntent,
    maskText
  };

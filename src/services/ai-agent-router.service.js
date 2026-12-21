const NORMALIZED_ROUTES = [
  {
    slug: 'manager',
    intents: [
      'who am i', 'what is my name', 'my actual name', 'my real name', 'do you know my name', 'profile', 'logged in', 'session',
      'your role', 'who are you', 'what are you', 'locally running', 'running locally',
      'services', 'service catalog', 'integrations',
      'mero naam', 'naam ke ho', 'mera naam', 'hamar naam', 'mein name', 'wie heisse'
    ]
  },
  {
    slug: 'noc',
    intents: [
      'olt', 'ont', 'onu', 'radius', 'rx', 'tx', 'signal', 'offline', 'outage', 'network',
      'latency', 'packet', 'fiber', 'pppoe', 'tr069', 'tr-069', 'acs', 'genieacs',
      'nas', 'bng', 'bras', 'splitter', 'internet slow', 'slow internet', 'device status',
      'device online', 'devices online', 'resync', 'sync devices', 'test again',
      'mikrotik', 'vlan', 'connectivity', 'ping', 'huawei', 'cisco', 'juniper', 'fortigate', 'nokia bng',
      'add mikrotik', 'new mikrotik', 'create vlan', 'check connectivity',
      'wifi name', 'wi-fi name', 'ssid', 'wlan', 'update wifi', 'change wifi', 'rename wifi',
      'network down', 'net slow', 'wifi slow', 'internet dhilo', 'नेट स्लो', 'इन्टरनेट स्लो'
    ]
  },
  {
    slug: 'marketing',
    intents: [
      'marketing', 'campaign', 'promo', 'promotion', 'broadcast', 'bulk sms', 'sms campaign',
      'outreach', 'offer', 'winback', 'newsletter', 'announcement'
    ]
  },
  {
    slug: 'billing',
    intents: [
      'invoice', 'bill', 'payment', 'paid', 'due', 'balance', 'charge', 'discount',
      'tax', 'renewal', 'recharge', 'outstanding', 'proration', 'billing',
      'baki', 'bhuktani', 'paisa', 'बिल', 'भुक्तानी'
    ]
  },
  {
    slug: 'finance',
    intents: ['revenue', 'collection', 'profit', 'expense', 'settlement', 'reconcile', 'forecast', 'finance']
  },
  {
    slug: 'sales',
    intents: [
      'lead', 'sales', 'package', 'quotation', 'quote', 'coverage', 'new connection',
      'prospect', 'new customer', 'plan suggest'
    ]
  },
  {
    slug: 'inventory',
    intents: ['stock', 'inventory', 'warehouse', 'serial', 'device assignment', 'rma', 'vendor']
  },
  {
    slug: 'field-operations',
    intents: ['technician', 'site visit', 'work order', 'dispatch', 'installation', 'repair', 'field']
  },
  {
    slug: 'hr',
    intents: [
      'workforce', 'ai staff', 'ai org', 'org chart', 'hire agent', 'hiring',
      'rest position', 'idle agent', 'paused agent', 'agent status', 'agent performance',
      'which agent', 'who is not working', 'roles based', 'train agent', 'role based'
    ]
  },
  {
    slug: 'ceo',
    intents: ['kpi', 'executive', 'dashboard', 'business summary', 'company today', 'briefing', 'risk', 'overview', 'daily report', 'aaj ka report']
  },
  {
    slug: 'support',
    intents: [
      'support', 'ticket', 'complaint', 'help', 'customer issue', 'customer', 'account',
      'create ticket', 'open ticket', 'raise ticket', 'log ticket',
      'customer not working', 'internet problem', 'issue'
    ]
  },
  {
    slug: 'voice',
    intents: [
      'call', 'dial', 'ring', 'softphone', 'asterisk', 'yeastar', 'voip', 'sip', 'extension',
      'call karo', 'call logs', 'sip status', 'phone'
    ]
  },
  {
    slug: 'auditor',
    intents: [
      'audit', 'auditor', 'task audit', 'who failed', 'not done', 'good or bad',
      'agent quality', 'permission needed', 'audit report', 'failed tasks', 'kaun fail'
    ]
  }
];

function normalizeMessage(message = '') {
  return String(message)
    .toLowerCase()
    .replace(/[\u0964.,!?;:()[\]{}"'`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectLanguage(message = '') {
  const text = String(message);
  if (/[\u0900-\u097F]/.test(text)) return 'hi-ne';
  const lower = normalizeMessage(text);
  if (/\b(mero|tapai|kati|dhilo|chha|chaina|bhayo|garna|hernu)\b/.test(lower)) return 'ne';
  if (/\b(mera|kya|hai|kripya|bhai|dhanyavad|kaise)\b/.test(lower)) return 'hi';
  if (/\b(hamar|ka ho|ba|raur|tohar)\b/.test(lower)) return 'bhojpuri';
  if (/\b(hamar|achhi|kiya|ahaan)\b/.test(lower)) return 'maithili';
  if (/[äöüß]/i.test(text) || /\b(und|bitte|gerät|geraet|rechnung|kunde|danke|hallo|wie viele|status der)\b/.test(lower)) return 'de';
  return 'en';
}

function detectAgentIntent(message = '') {
  const text = normalizeMessage(message);
  let best = { slug: 'manager', score: 0, matched: [] };

  for (const route of NORMALIZED_ROUTES) {
    const matched = route.intents.filter(term => text.includes(term));
    const score = matched.reduce((total, term) => total + Math.max(1, term.split(' ').length), 0);
    if (score > best.score) best = { slug: route.slug, score, matched };
  }

  const patternRoutes = [
    { slug: 'hr', label: 'agent workforce status & training', regex: /\b(?:which|who|kaun|list|show|check|audit)\b.{0,45}\b(?:agents?|ai\s*staff|workforce)\b|\b(?:agents?|staff)\b.{0,45}\b(?:not working|working|idle|rest(?:ing)?|paused|offline|active|performance|train|roles?)\b|\b(?:rest\s*position|roles?\s*based|train\s+karo|agent\s+status)\b/i, score: 12 },
    { slug: 'executive-reporting-analyst-ai', label: 'daily executive email', raw: true, regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b.{0,120}\b(send|email|e-mail|mail|bhejo|bhej|forward|deliver|report|summary|summarize|briefing|aaj|today)\b|\b(send|email|e-mail|mail|bhejo|bhej|forward|deliver|report|summary|summarize|briefing|aaj|today)\b.{0,120}\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, score: 11 },
    { slug: 'executive-reporting-analyst-ai', label: 'daily report generation', regex: /\b(daily|aaj\s*ka|today'?s?|executive|company|management|operations?)\b.{0,50}\b(report|summary|briefing|kpi|mail)\b|\b(send|email|mail|bhejo|bhej)\b.{0,60}\b(report|summary|summarize|briefing)\b/i, score: 10 },
    { slug: 'noc', label: 'ont connected devices', regex: /\b(connected\s*(?:devices?|clients?|hosts?|users?)|kitne\s+connected|kati\s+(?:ota\s+)?connected|devices?\s+connected|dhcp\s*(?:leases?|hosts?)|wifi\s+clients?|lan\s+clients?)\b/i, score: 11 },
    { slug: 'noc', label: 'network device cli', regex: /\b(olt|mikrotik|bng|bras|vlan|switch|router|firewall|fortigate|cisco|juniper|nokia|huawei|esxi|vmware|proxmox|vps|server|freeradius|radius|clickhouse|dns|librenms|ssh|telnet)\b.{0,80}\b(check|status|create|add|dekho|kya|huwa|hua|verify|print|show|ping|interface|configure|set|krna|karna|restart|service|disk|cpu|ram|memory|port|logs?|uptime|version|inspect|run)\b|\b(check|status|create|add|dekho|verify|ping|inspect|run)\b.{0,80}\b(olt|mikrotik|bng|bras|vlan|switch|router|firewall|fortigate|cisco|juniper|nokia|huawei|esxi|vmware|proxmox|vps|server|freeradius|radius|clickhouse|dns|librenms|ssh|telnet)\b/i, score: 9 },
    { slug: 'support', label: 'customer lookup', regex: /\bcustomer\b.{0,50}\b(performance|status|device|details|issue|problem|check|info|profile|bill|ticket)\b|\b(performance|status|device|details|issue|problem|check|info|profile)\b.{0,50}\bcustomer\b/i, score: 6 },
    { slug: 'noc', label: 'internet slow', regex: /\b(internet|wifi|net|network)\b.{0,40}\b(slow|dhilo|down|offline|not working)\b|\b(slow|dhilo|down|offline)\b.{0,40}\b(internet|wifi|net|network)\b/i, score: 4 },
    { slug: 'noc', label: 'device status', regex: /\b(device|router|onu|ont)\b.{0,40}\b(status|online|offline|sync|resync)\b/i, score: 3 },
    { slug: 'noc', label: 'wifi configuration', regex: /\b(update|change|set|rename|modify|configure)\b.{0,50}\b(wifi|wi-fi|ssid|wlan|wireless)\b|\b(wifi|wi-fi|ssid|wlan|wireless)\b.{0,50}\b(update|change|set|rename|modify|configure)\b/i, score: 6 },
    { slug: 'support', label: 'create ticket', regex: /\b(create|open|raise|log|make|generate|new)\b.{0,40}\btickets?\b|\btickets?\b.{0,40}\b(create|open|raise|log|make|generate|new)\b/i, score: 7 },
    { slug: 'billing', label: 'billing due', regex: /\b(bill|invoice|payment|due|balance)\b.{0,40}\b(check|show|how much|status|pay)\b/i, score: 3 },
    { slug: 'manager', label: 'identity', regex: /\b(?:who am i|(?:who|what|know|tell).{0,30}(?:my (?:actual |real )?name|logged|profile)|my (?:actual |real )?name)\b/i, score: 7 }
  ];
  for (const pattern of patternRoutes) {
    const targetText = pattern.raw ? String(message || '') : text;
    if (pattern.regex.test(targetText) && pattern.score > best.score) {
      best = { slug: pattern.slug, score: pattern.score, matched: [pattern.label] };
    }
  }

  const confidence = best.score ? Math.min(0.98, 0.52 + best.score * 0.08) : 0.4;
  return { ...best, confidence, language: detectLanguage(message) };
}

async function resolveAgent(prisma, ispId, message, requestedAgentId, structuredIntent = null) {
  if (requestedAgentId) {
    const requested = await prisma.aiAgent.findFirst({ where: { id: Number(requestedAgentId), ispId, status: 'ACTIVE' } });
    if (requested && requested.slug !== 'manager') {
      return { agent: requested, routing: { slug: requested.slug, confidence: 1, matched: [], manual: true, language: detectLanguage(message) } };
    }
  }

  // Dynamic match against custom (non-default) active workspace agents by name, slug, role, or department
  const lowerMsg = normalizeMessage(message);
  const customAgents = await prisma.aiAgent.findMany({
    where: { ispId, status: 'ACTIVE', isDefault: false },
    select: { id: true, name: true, slug: true, role: true, department: true, description: true }
  }).catch(() => []);

  for (const custom of customAgents) {
    const cName = normalizeMessage(custom.name);
    const cSlug = normalizeMessage(custom.slug.replace(/-/g, ' '));
    const cDept = normalizeMessage(custom.department || '');
    if ((cName && cName.length >= 3 && lowerMsg.includes(cName)) || (cSlug && cSlug.length >= 3 && lowerMsg.includes(cSlug)) || (cDept && cDept.length >= 4 && lowerMsg.includes(cDept))) {
      const fullCustom = await prisma.aiAgent.findFirst({ where: { id: custom.id, ispId, status: 'ACTIVE' } });
      if (fullCustom) {
        return {
          agent: fullCustom,
          routing: { slug: fullCustom.slug, score: 9, matched: [custom.name], confidence: 0.94, language: detectLanguage(message), customMatched: true }
        };
      }
    }
  }

  const intentRouting = structuredIntent && structuredIntent.targetAgentSlug && structuredIntent.confidence >= 0.78
    ? {
      slug: structuredIntent.targetAgentSlug,
      score: Math.round(structuredIntent.confidence * 10),
      matched: [structuredIntent.intent],
      confidence: structuredIntent.confidence,
      language: structuredIntent.language,
      understoodSummary: structuredIntent.understoodSummary || null,
      modelGenerated: structuredIntent.source === 'model',
      action: structuredIntent.action,
      domain: structuredIntent.domain
    }
    : null;
  const routing = intentRouting || detectAgentIntent(message);
  const fallbackSlug = routing.score ? routing.slug : 'manager';
  const agent =
    await prisma.aiAgent.findFirst({ where: { ispId, slug: fallbackSlug, status: 'ACTIVE' } }) ||
    (fallbackSlug === 'executive-reporting-analyst-ai' ? await prisma.aiAgent.findFirst({ where: { ispId, slug: 'ceo', status: 'ACTIVE' } }) : null) ||
    await prisma.aiAgent.findFirst({ where: { ispId, slug: routing.slug, status: 'ACTIVE' } }) ||
    await prisma.aiAgent.findFirst({ where: { ispId, slug: 'manager', status: 'ACTIVE' } }) ||
    await prisma.aiAgent.findFirst({ where: { ispId, slug: 'support', status: 'ACTIVE' } });

  return { agent, routing: { ...routing, slug: agent?.slug || routing.slug, fallback: !intentRouting } };
}

module.exports = { detectAgentIntent, detectLanguage, resolveAgent };

const crypto = require('crypto');
const net = require('net');
const { tools: metadataTools } = require('./ai-tool.registry');
const getExecuteOperation = () => require('./ai-operation-executor.service').executeOperation;
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { MikrotikClient } = require('./mikrotikClient');
const { executeRoleTask, runLiveDeviceDiagnostic } = require('./ai-role-task-executor.service');
const { extractTaskCredentials, sealTaskCredentials } = require('./ai-nas-task-executor.service');
const { requestBossApproval, consultPeerAgent, delegateWorkToAgent, runDeepNocInvestigation } = require('./ai-agent-collaboration.service');
const { formatAiOperationResponse } = require('./ai-response-formatter.service');
const { emitWorkforceEvent, getWorkforceSnapshot } = require('./ai-workforce-events.service');
const { investigateAcsAndOntCohort } = require('./ai-acs-diagnostic.service');
const { executeSshCommand, executeTelnetCommand, executePlaywrightCheck, executeFirewallInspect, executeVirtualizationInspect, executeInfrastructureInventory } = require('./ai-noc-infra-tools.service');
const { getHrOrgSnapshot, hireAiAgentViaCeo } = require('./ai-hr-workforce.service');
const { placeVoipCall, listVoipExtensionsStatus, listVoipCallLogs } = require('./ai-voip-call.service');
const { resolveOrRequestCredentialAccess, verifyEmailPermissionReplies, applyGenieAcsMultiVendorConfig } = require('./ai-ceo-email-governance.service');
const { sendRealAgentEmail } = require('./ai-email-report.service');
const { inspectFiberSplitterHierarchy, getAgentIncomingCalls, callVirtualAgentService } = require('./ai-fiber-field-intel.service');
// Only inter-agent collaboration is universal across all roles; specialist tools (SSH, email, billing, VoIP, HR) stay strictly role-scoped!
const UNIVERSAL_WORKSPACE_TOOLS = new Set(['consultAgent', 'requestAgentApproval', 'delegateToAgent', 'getMyIncomingCalls', 'callVirtualAgent']);

const SECRET_KEYS = /secret|password|passwd|pwd|token|api.?key|credential/i;
const jsonSafe = value => JSON.parse(JSON.stringify(value ?? null));
const mask = value => {
  if (Array.isArray(value)) return value.map(mask);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEYS.test(key) ? '••••••••' : mask(item)]));
};

class ToolExecutionError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

class ExecutableToolRegistry {
  constructor() { this.tools = new Map(); }
  registerTool(definition) {
    if (!definition?.name || typeof definition.execute !== 'function') throw new Error('Executable tools require name and execute().');
    this.tools.set(definition.name, Object.freeze({ retryPolicy:{ maxAttempts:1 }, idempotencyRequired:false, ...definition }));
    return this.tools.get(definition.name);
  }
  getTool(name) { return this.tools.get(name) || null; }
  listTools() { return [...this.tools.values()]; }
  listAuthorizedTools({ userPermissions = [], agentToolKeys = [] }) {
    return this.listTools().filter(tool =>
      UNIVERSAL_WORKSPACE_TOOLS.has(tool.name) ||
      (agentToolKeys.includes(tool.name) && (tool.requiredPermissions || []).every(permission => userPermissions.includes(permission)))
    );
  }
  validateInput(tool, input = {}) {
    const schema = tool.inputSchema || { type:'object' };
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ToolExecutionError('INVALID_INPUT', `${tool.displayName || tool.name} requires an object input.`);
    for (const key of schema.required || []) if (input[key] === undefined || input[key] === null || input[key] === '') throw new ToolExecutionError('MISSING_ARGUMENT', `${key} is required.`);
    for (const [key, rule] of Object.entries(schema.properties || {})) {
      if (input[key] === undefined || input[key] === null) continue;
      if (rule.type === 'string' && typeof input[key] !== 'string') throw new ToolExecutionError('INVALID_ARGUMENT', `${key} must be a string.`);
      if (rule.format === 'ipv4' && net.isIP(String(input[key])) !== 4) throw new ToolExecutionError('INVALID_IP', `${key} must be a valid IPv4 address.`);
    }
    return input;
  }
  authorize(tool, context) {
    const userPermissions = context.user?.permissions || [];
    const agentToolKeys = context.agentToolKeys || [];
    if (!UNIVERSAL_WORKSPACE_TOOLS.has(tool.name)) {
      if (!agentToolKeys.includes(tool.name)) throw new ToolExecutionError('AGENT_TOOL_DENIED', `${tool.displayName || tool.name} is not enabled for this specialist.`, 403);
      const missing = (tool.requiredPermissions || []).filter(permission => !userPermissions.includes(permission));
      if (missing.length) throw new ToolExecutionError('USER_PERMISSION_DENIED', `The signed-in user lacks permission: ${missing.join(', ')}.`, 403);
    }
    if (!context.ispId || Number(context.ispId) !== Number(context.tenantId || context.ispId)) throw new ToolExecutionError('TENANT_DENIED', 'Tenant context is invalid.', 403);
    return true;
  }
  async execute(name, input, context) {
    const tool = this.getTool(name);
    if (!tool) throw new ToolExecutionError('UNKNOWN_TOOL', `Tool ${name} is not registered.`, 404);
    this.authorize(tool, context);
    this.validateInput(tool, input);
    if (tool.requiresApproval && !context.approved) return { status:'AWAITING_APPROVAL', approvalRequired:true, toolName:name, riskLevel:tool.riskLevel, input:mask(input) };
    const idempotencyKey = context.idempotencyKey || crypto.createHash('sha256').update(`${context.ispId}:${context.conversationId}:${name}:${JSON.stringify(mask(input))}`).digest('hex');
    if (tool.idempotencyRequired && context.prisma?.aiToolExecution) {
      const prior = await context.prisma.aiToolExecution.findUnique({ where:{ ispId_idempotencyKey:{ ispId:context.ispId, idempotencyKey } } }).catch(()=>null);
      if (prior?.status === 'COMPLETED') return { ...prior.result, idempotentReplay:true, executionId:prior.id };
      if (prior?.status === 'EXECUTING') throw new ToolExecutionError('DUPLICATE_EXECUTION', 'This operation is already executing.', 409);
    }
    const started = Date.now();
    let execution = null;
    if (context.prisma?.aiToolExecution && context.conversationId) execution = await context.prisma.aiToolExecution.upsert({
      where:{ ispId_idempotencyKey:{ ispId:context.ispId,idempotencyKey } },
      update:{ status:'EXECUTING',startedAt:new Date(),errorCode:null,errorMessage:null },
      create:{ ispId:context.ispId,conversationId:context.conversationId,agentId:context.agent.id,userId:context.user.id,pendingActionId:context.pendingActionId||null,toolName:name,idempotencyKey,requestId:context.requestId||null,status:'EXECUTING',inputMasked:mask(input),startedAt:new Date() }
    });
    try {
      const timeoutMs = tool.timeoutMs || 15000;
      let timeout;
      const timeoutPromise = new Promise((_,reject)=>{ timeout=setTimeout(()=>reject(new ToolExecutionError('TOOL_TIMEOUT', `${tool.displayName || name} timed out.`)),timeoutMs); });
      let result;
      try { result = await Promise.race([tool.execute({ ...context, input }),timeoutPromise]); }
      finally { clearTimeout(timeout); }
      const safeResult = jsonSafe(result);
      if (execution) await context.prisma.aiToolExecution.update({ where:{id:execution.id},data:{status:'COMPLETED',result:safeResult,durationMs:Date.now()-started,completedAt:new Date()} });
      return { ...safeResult, status:'COMPLETED', executionId:execution?.id || null, durationMs:Date.now()-started };
    } catch (error) {
      if (execution) await context.prisma.aiToolExecution.update({ where:{id:execution.id},data:{status:'FAILED',errorCode:error.code||'TOOL_ERROR',errorMessage:String(error.message||error),durationMs:Date.now()-started,completedAt:new Date()} }).catch(()=>null);
      throw error;
    }
  }
  healthCheck() { return { healthy:true, registered:this.tools.size, executable:this.listTools().filter(tool=>typeof tool.execute==='function').length }; }
  toModelTools(tools) { return tools.map(tool => ({ name:tool.name,description:tool.description,inputSchema:tool.inputSchema })); }
}

const registry = new ExecutableToolRegistry();
const meta = name => metadataTools.find(item => item.name === name) || {};
const register = definition => registry.registerTool({ ...meta(definition.name),displayName:definition.displayName || definition.name,category:definition.category || 'OPERATIONS',...definition });

const legacyHandler = name => async context => {
  if (name === 'getSplitterDetails') {
    const input = context.input || {};
    const q = input.query || input.filter || input.name || context.resolvedMessage || context.message || '';
    const data = await inspectFiberSplitterHierarchy({
      prisma: context.prisma,
      ispId: context.ispId,
      query: q,
      region: input.region || ''
    });
    return { operation: 'getSplitterDetails', performed: ['getSplitterDetails'], data };
  }
  const input = context.input || {};
  const extraHints = [
    input.ticketNumber,
    input.ticketId ? `ticket ${input.ticketId}` : '',
    input.customerName,
    input.name,
    input.query,
    input.filter,
    input.status,
    input.vendor,
    input.ip,
    input.serial,
    input.customerRef,
    input.limit ? `limit ${input.limit}` : ''
  ].filter(Boolean).join(' ');
  const baseMsg = String(context.resolvedMessage || context.message || '');
  const enrichedMessage = extraHints && !baseMsg.toLowerCase().includes(extraHints.toLowerCase()) ? `${baseMsg} ${extraHints}`.trim() : baseMsg;
  const executeOperation = getExecuteOperation();
  let operation = await executeOperation({ prisma:context.prisma,ispId:context.ispId,user:context.user,message:enrichedMessage,contextMessage:context.contextMessage || '' });
  if (!operation && ['getDevice','getDeviceHealth','getTR069DeviceStatus','getOLTStatus','getNetworkAlarms'].includes(name)) {
    operation = await executeOperation({ prisma:context.prisma,ispId:context.ispId,user:context.user,message:`check device status ${extraHints}`.trim(),contextMessage:context.contextMessage || '' });
  }
  if (!operation && ['getInvoice','getInvoiceSummary','listInvoices'].includes(name)) {
    operation = await executeOperation({ prisma:context.prisma,ispId:context.ispId,user:context.user,message:`list invoices ${extraHints}`.trim(),contextMessage:context.contextMessage || '' });
  }
  if (!operation) throw new ToolExecutionError('NO_RESULT', `${name} did not return a verified result.`);
  return { operation:operation.operation,performed:operation.performed || [name],data:operation.data || null,error:operation.error || null };
};

function editDistance(a = '', b = '') {
  const s = String(a).toLowerCase(), t = String(b).toLowerCase();
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = Array.from({ length: s.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= t.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    for (let j = 1; j <= t.length; j += 1) {
      dp[i][j] = s[i - 1] === t[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[s.length][t.length];
}

function extractCustomerQueryFromText(text = '') {
  const cleaned = String(text || '')
    .replace(/\b(hello|hi|hey|please|pls|check|show|get|find|list|count|how|many|look\s*up|status|performance|of|for|about|customer|subscriber|client|user|and|their|his|her|device|devices|connected|clients|hosts|details|detail|router|onu|ont|cpe|issue|problem|what|is|are|the|in|on|me|us|can|you|btana|batana|batao|bataiye|jara|zara|ka|ki|ke|ko|se|mein|uske|uska|kitne|kitna|kati|cha|hai|hain|wahi|total|online|offline|signal|power|weak|low)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9@._\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
}

async function smartCustomerLookup({ prisma, ispId, input = {}, message = '' }) {
  const rawInput = String(
    input.query || input.name || input.customerName || input.customerId || input.username || input.phone || input.email || input.search || ''
  ).trim();
  const extractedFromMsg = extractCustomerQueryFromText(message);
  const extractedFromInput = extractCustomerQueryFromText(rawInput);
  const rawQuery = (extractedFromInput || rawInput || extractedFromMsg || '').trim();
  const q = rawQuery.toLowerCase();
  const qTokens = q.split(/\s+/).filter(t => t.length >= 2);

  // Run targeted OR filter when query tokens exist so large ISPs (>400 customers) never miss a match!
  const targetedOr = qTokens.flatMap(tok => ([
    { customerUniqueId: { contains: tok, mode: 'insensitive' } },
    { lead: { firstName: { contains: tok, mode: 'insensitive' } } },
    { lead: { middleName: { contains: tok, mode: 'insensitive' } } },
    { lead: { lastName: { contains: tok, mode: 'insensitive' } } },
    { lead: { phoneNumber: { contains: tok } } },
    { lead: { email: { contains: tok, mode: 'insensitive' } } },
    { connectionUsers: { some: { username: { contains: tok, mode: 'insensitive' }, isDeleted: false } } }
  ]));

  const targetedCustomers = targetedOr.length
    ? await prisma.customer.findMany({
        where: { ispId, isDeleted: false, OR: targetedOr },
        select: {
          id: true,
          customerUniqueId: true,
          status: true,
          leadId: true,
          lead: { select: { firstName: true, middleName: true, lastName: true, email: true, phoneNumber: true } },
          subscribedPkg: { select: { packageName: true } },
          connectionUsers: { select: { username: true, isActive: true }, take: 3 },
          olt: { select: { name: true, ipAddress: true, status: true } },
          splitter: { select: { name: true, status: true } },
          devices: { select: { deviceType: true, brand: true, model: true, serialNumber: true, macAddress: true, ponSerial: true, provisioningStatus: true }, take: 5 },
          tickets: { where: { isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } }, select: { id: true, ticketNumber: true, title: true, status: true, priority: true }, take: 5 },
          orders: { where: { isDeleted: false }, orderBy: { orderDate: 'desc' }, select: { id: true, invoiceId: true, totalAmount: true, isPaid: true, packageEnd: true }, take: 1 }
        },
        take: 100
      }).catch(() => [])
    : [];

  const customers = targetedCustomers.length
    ? targetedCustomers
    : await prisma.customer.findMany({
        where: { ispId, isDeleted: false },
        select: {
          id: true,
          customerUniqueId: true,
          status: true,
          leadId: true,
          lead: { select: { firstName: true, middleName: true, lastName: true, email: true, phoneNumber: true } },
          subscribedPkg: { select: { packageName: true } },
          connectionUsers: { select: { username: true, isActive: true }, take: 3 },
          olt: { select: { name: true, ipAddress: true, status: true } },
          splitter: { select: { name: true, status: true } },
          devices: { select: { deviceType: true, brand: true, model: true, serialNumber: true, macAddress: true, ponSerial: true, provisioningStatus: true }, take: 5 },
          tickets: { where: { isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } }, select: { id: true, ticketNumber: true, title: true, status: true, priority: true }, take: 5 },
          orders: { where: { isDeleted: false }, orderBy: { orderDate: 'desc' }, select: { id: true, invoiceId: true, totalAmount: true, isPaid: true, packageEnd: true }, take: 1 }
        },
        take: 400
      });

  const leadIds = customers.map(c => c.leadId).filter(Boolean);
  const tr069All = leadIds.length && prisma.tr069Device?.findMany
    ? await prisma.tr069Device.findMany({
        where: { ispId, isDeleted: false, leadId: { in: leadIds } },
        select: { id: true, leadId: true, serialNumber: true, manufacturer: true, modelName: true, firmwareVersion: true, ipAddress: true, macAddress: true, status: true, rxPower: true, lastContact: true }
      }).catch(() => [])
    : [];

  const enriched = customers.map(c => {
    const fullName = [c.lead?.firstName, c.lead?.middleName, c.lead?.lastName].filter(Boolean).join(' ').trim() || c.customerUniqueId || `Customer #${c.id}`;
    const tr069 = tr069All.filter(d => d.leadId === c.leadId);
    const username = c.connectionUsers?.[0]?.username || null;
    const phone = c.lead?.phoneNumber || null;
    const email = c.lead?.email || null;
    return {
      id: c.id,
      customerUniqueId: c.customerUniqueId,
      fullName,
      status: c.status || 'unknown',
      phone,
      email,
      username,
      radiusActive: c.connectionUsers?.some(u => u.isActive) || false,
      plan: c.subscribedPkg?.packageName || null,
      olt: c.olt || null,
      splitter: c.splitter || null,
      tr069Devices: tr069,
      assignedDevices: c.devices || [],
      openTickets: c.tickets || [],
      latestOrder: c.orders?.[0] || null
    };
  });

  if (!q) {
    return {
      found: false,
      ambiguous: false,
      query: '',
      totalCustomersInIsp: enriched.length,
      matches: [],
      similarCustomers: enriched.slice(0, 8).map(c => ({ id: c.id, customerUniqueId: c.customerUniqueId, fullName: c.fullName, phone: c.phone, status: c.status, username: c.username, devices: c.tr069Devices.map(d => `${d.serialNumber} (${d.status})`) })),
      note: 'No customer name or ID was specified. Ask the user which customer they want to check.'
    };
  }

  const directMatches = [];
  const fuzzyCandidates = [];

  for (const c of enriched) {
    const haystacks = [c.fullName, c.customerUniqueId, c.phone, c.email, c.username, ...c.tr069Devices.map(d => d.serialNumber)].filter(Boolean).map(v => String(v).toLowerCase());
    if (haystacks.some(h => h === q || h.includes(q))) {
      directMatches.push(c);
      continue;
    }
    const qTokens = q.split(/\s+/).filter(t => t.length >= 3);
    if (qTokens.length && qTokens.every(qt => haystacks.some(h => h.split(/\s+/).includes(qt) || h === qt))) {
      directMatches.push(c);
      continue;
    }
    const nameTokens = c.fullName.toLowerCase().split(/\s+/).filter(Boolean);
    const allQTokens = q.split(/\s+/).filter(Boolean);
    let bestDist = 99;
    for (const qt of allQTokens) {
      if (qt.length < 2) continue;
      for (const nt of nameTokens) {
        const d = editDistance(qt, nt);
        if (d < bestDist) bestDist = d;
        if (qt.length >= 3 && nt.startsWith(qt.slice(0, 3))) bestDist = Math.min(bestDist, 1.5);
      }
    }
    if (bestDist <= 2) {
      fuzzyCandidates.push({ customer: c, score: bestDist });
    }
  }

  if (directMatches.length === 1) {
    const c = directMatches[0];
    return {
      found: true,
      ambiguous: false,
      query: rawQuery,
      customer: c,
      tr069Devices: c.tr069Devices,
      note: `Verified exact customer match: ${c.fullName} (${c.customerUniqueId || `#${c.id}`}). Report ONLY these verified database values — never invent signal levels or ping results.`
    };
  }

  if (directMatches.length > 1) {
    return {
      found: true,
      ambiguous: true,
      query: rawQuery,
      matchCount: directMatches.length,
      matches: directMatches.slice(0, 10).map(c => ({
        id: c.id,
        customerUniqueId: c.customerUniqueId,
        fullName: c.fullName,
        phone: c.phone,
        status: c.status,
        plan: c.plan,
        username: c.username,
        devices: c.tr069Devices.map(d => ({ serialNumber: d.serialNumber, model: d.modelName, status: d.status, ipAddress: d.ipAddress }))
      })),
      note: `Found ${directMatches.length} customers matching "${rawQuery}". List these matches with their ID, phone, and linked devices, and ask the user which one they want to inspect.`
    };
  }

  const similarCustomers = fuzzyCandidates
    .sort((a, b) => a.score - b.score)
    .slice(0, 6)
    .map(({ customer: c }) => ({
      id: c.id,
      customerUniqueId: c.customerUniqueId,
      fullName: c.fullName,
      phone: c.phone,
      status: c.status,
      plan: c.plan,
      username: c.username,
      devices: c.tr069Devices.map(d => ({ serialNumber: d.serialNumber, model: d.modelName, status: d.status, ipAddress: d.ipAddress }))
    }));

  return {
    found: false,
    ambiguous: false,
    query: rawQuery,
    totalCustomersInIsp: enriched.length,
    matches: [],
    similarCustomers,
    note: similarCustomers.length
      ? `No exact customer found matching "${rawQuery}". Show the ${similarCustomers.length} similar customer(s) found and ask the user which one they meant. NEVER invent details for "${rawQuery}".`
      : `No customer found matching "${rawQuery}" out of ${enriched.length} customers in the database. Clearly inform the user that no customer named "${rawQuery}" exists and ask for the exact name, phone, username, or customer ID. NEVER invent customer or device data.`
  };
}

for (const custTool of ['getCustomer', 'searchCustomers']) {
  register({
    name: custTool,
    displayName: custTool === 'getCustomer' ? 'Get Customer & Linked Devices' : 'Search Customers (Exact & Similar)',
    category: 'CUSTOMER',
    riskLevel: 'LOW',
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Customer name, unique ID, phone, email, or PPPoE username' },
        name: { type: 'string', description: 'Customer name to search' },
        customerId: { type: 'string', description: 'Customer ID or unique ID' }
      }
    },
    async execute({ prisma, ispId, input = {}, message = '' }) {
      const data = await smartCustomerLookup({ prisma, ispId, input, message });
      return { operation: custTool, performed: [custTool], data };
    }
  });
}

for (const name of ['getTicket','getInvoice','getInvoiceSummary','listInvoices','getServiceSummary','listServices','getNasSummary','resyncNas','getSplitterDetails','getTicketSummary','getLeadSummary','getCustomerSummary','getTR069DeviceStatus','getOLTStatus','getDevice','getDeviceHealth','getNetworkAlarms']) {
  register({ name,execute:legacyHandler(name) });
}

const roleTaskTool = (name, displayName, taskType, description, inputSchema) => register({
  name,
  displayName,
  category: 'WORKFLOW',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 45000,
  description,
  inputSchema,
  async execute({ prisma, ispId, user, agent, message, secureArguments, input = {} }) {
    const rawDetails = [
      input.title || input.instruction || input.description || message || displayName,
      input.name ? `name ${input.name}` : '',
      input.deviceType ? `type ${input.deviceType}` : '',
      input.host ? `host ${input.host}` : '',
      input.sourceHost ? `mikrotik ${input.sourceHost}` : '',
      input.targetHost ? `bng ${input.targetHost}` : '',
      input.vlanId ? `vlan ${input.vlanId}` : '',
      input.interface ? `interface ${input.interface}` : '',
      input.segment ? `segment ${input.segment}` : '',
      input.message ? `message ${input.message}` : ''
    ].filter(Boolean).join(' ');
    const isPlaceholderPwd = v => !v || /^(?:password123|\[?(?:masked|removed|hidden|redacted)\]?|\*{3,}|•{3,})$/i.test(String(v).trim());
    const extracted = extractTaskCredentials(message || '', {}) || {};
    const creds = {
      ...(extracted.username ? { username: extracted.username } : {}),
      ...(extracted.password ? { password: extracted.password } : {}),
      ...(input.username && !isPlaceholderPwd(input.username) ? { username: input.username } : {}),
      ...(input.password && !isPlaceholderPwd(input.password) ? { password: input.password } : {}),
      ...(secureArguments?.username ? { username: secureArguments.username } : {}),
      ...(secureArguments?.password ? { password: secureArguments.password } : {})
    };
    const sealedCredentials = sealTaskCredentials(Object.keys(creds).length ? creds : null);
    const createdTask = await prisma.aiAgentTask.create({
      data: {
        ispId,
        agentId: agent.id,
        requestedBy: user.id,
        title: String(input.title || displayName || rawDetails).slice(0, 180),
        description: rawDetails.replace(/\b(password|passwd|pwd)\s*(?:is|=|:)?\s*\S+/gi, '$1 [removed]').slice(0, 4000),
        taskType,
        priority: String(input.priority || 'HIGH').toUpperCase(),
        status: 'IN_PROGRESS',
        startedAt: new Date(),
        input: { ...input, deviceIp: input.host || input.sourceHost || undefined, rawRequest: rawDetails.replace(/\b(password|passwd|pwd)\s*(?:is|=|:)?\s*\S+/gi, '$1 [removed]'), sealedCredentials, credentialsStored: Boolean(sealedCredentials) }
      }
    });
    const execResult = await executeRoleTask({ prisma, ispId, user, agent, task: createdTask });
    const outputPayload = { ...execResult, taskId: createdTask.id, provider: 'role-executor', model: agent.slug };
    await prisma.aiAgentTask.update({
      where: { id: createdTask.id },
      data: { status: 'COMPLETED', output: outputPayload, completedAt: new Date() }
    });
    return { operation: taskType, performed: [name], data: outputPayload };
  }
});

roleTaskTool('addManagedDevice', 'Add & Verify Managed Device', 'DEVICE_ONBOARD', 'Add or update a MikroTik, OLT, BNG, Switch, Firewall, or server in Device Management and run live connectivity verification.', {
  type: 'object',
  properties: {
    host: { type: 'string', description: 'Device IP address or hostname' },
    name: { type: 'string', description: 'Friendly device name' },
    deviceType: { type: 'string', description: 'Device type e.g. mikrotik, olt, bng, switch, firewall, server' },
    username: { type: 'string', description: 'Device API/SSH username' },
    password: { type: 'string', description: 'Device API/SSH password' }
  }
});

roleTaskTool('createDeviceVlan', 'Create & Verify VLAN', 'VLAN_CONNECTIVITY', 'Create or verify a VLAN on MikroTik and check connectivity to BNG.', {
  type: 'object',
  properties: {
    host: { type: 'string', description: 'MikroTik IP address' },
    targetHost: { type: 'string', description: 'BNG IP address to test reachability against' },
    vlanId: { type: 'number', description: 'VLAN ID number (1-4094)' },
    interface: { type: 'string', description: 'Parent interface name e.g. ether1, sfp-sfpplus1' }
  }
});

register({
  name: 'checkDeviceConnectivity',
  displayName: 'Live Device Ping & Connectivity Check',
  category: 'NETWORK',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 45000,
  async execute({ prisma, ispId, user, agent, message, input = {} }) {
    const hasVlan = Boolean(input.vlanId) || /\bvlan\s*\d+/i.test(String(message || ''));
    if (!hasVlan) {
      const diag = await runLiveDeviceDiagnostic({
        prisma,
        ispId,
        sourceDeviceHint: input.sourceDevice || input.sourceHost || message,
        targetIp: input.targetIp || input.targetHost || null,
        diagnosticType: 'ping',
        rawMessage: message || ''
      });
      return { operation: 'runDiagnostic', performed: ['checkDeviceConnectivity'], data: diag };
    }
    const createdTask = await prisma.aiAgentTask.create({
      data: {
        ispId,
        agentId: agent.id,
        requestedBy: user.id,
        title: String(message || 'VLAN & BNG Connectivity Check').slice(0, 180),
        description: String(message || '').slice(0, 4000),
        taskType: 'VLAN_CONNECTIVITY',
        priority: 'HIGH',
        status: 'IN_PROGRESS',
        startedAt: new Date(),
        input: { ...input }
      }
    });
    const execResult = await executeRoleTask({ prisma, ispId, user, agent, task: createdTask });
    await prisma.aiAgentTask.update({ where: { id: createdTask.id }, data: { status: 'COMPLETED', output: { ...execResult, taskId: createdTask.id }, completedAt: new Date() } });
    return { operation: 'VLAN_CONNECTIVITY', performed: ['checkDeviceConnectivity'], data: { ...execResult, taskId: createdTask.id } };
  }
});

register({
  name: 'runDiagnostic',
  displayName: 'Live Device Diagnostic & Ping',
  category: 'NETWORK',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 45000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    const rawMsg = String(message || '');
    const hint = String(input.sourceDevice || input.sourceHost || input.host || rawMsg);
    if (/\b(acs|genieacs|cdata|cdtc|tr-?069|provision)\b/i.test(`${hint} ${rawMsg}`)) {
      const acsDiag = await investigateAcsAndOntCohort({
        prisma,
        ispId,
        serialNumber: input.serialNumber || null,
        vendorHint: hint,
        commentText: rawMsg,
        secureCreds: secureArguments
      });
      return { operation: 'investigateAcsServer', performed: ['runDiagnostic', 'investigateAcsServer'], data: acsDiag };
    }
    const diag = await runLiveDeviceDiagnostic({
      prisma,
      ispId,
      sourceDeviceHint: input.sourceDevice || input.sourceHost || input.host || message,
      targetIp: input.targetIp || input.targetHost || null,
      diagnosticType: input.diagnosticType || 'ping',
      rawMessage: message || ''
    });
    return { operation: 'runDiagnostic', performed: ['runDiagnostic'], data: diag };
  }
});

register({
  name: 'investigateAcsServer',
  displayName: 'ACS / CData ONT Cohort & SSH Diagnostic',
  category: 'NETWORK',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 35000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    let customer = null;
    if (input.customerQuery || input.query) {
      const lookup = await smartCustomerLookup({ prisma, ispId, input: { query: input.customerQuery || input.query }, message }).catch(() => null);
      if (lookup?.found && !lookup.ambiguous) customer = lookup.customer;
    }
    const serial = input.serialNumber || customer?.tr069Devices?.[0]?.serialNumber || null;
    const acsDiag = await investigateAcsAndOntCohort({
      prisma,
      ispId,
      serialNumber: serial,
      vendorHint: input.vendor || 'CDTC',
      customer,
      commentText: input.commentContext || message || '',
      secureCreds: secureArguments
    });
    return { operation: 'investigateAcsServer', performed: ['investigateAcsServer'], data: acsDiag };
  }
});

register({
  name: 'runSshCommand',
  displayName: 'SSH Server & Network Command',
  category: 'NETWORK',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    const res = await executeSshCommand({
      prisma, ispId,
      target: input.target || input.host || message,
      host: input.host || null,
      port: input.port || null,
      command: input.command || null,
      commands: Array.isArray(input.commands) ? input.commands : null,
      secureCreds: secureArguments
    });
    return { operation: 'runSshCommand', performed: ['runSshCommand'], data: res };
  }
});

register({
  name: 'runTelnetCommand',
  displayName: 'Telnet OLT & Switch Command',
  category: 'NETWORK',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    const res = await executeTelnetCommand({
      prisma, ispId,
      target: input.target || input.host || message,
      host: input.host || null,
      port: input.port || 23,
      command: input.command || null,
      secureCreds: secureArguments
    });
    return { operation: 'runTelnetCommand', performed: ['runTelnetCommand'], data: res };
  }
});

register({
  name: 'runPlaywrightBrowser',
  displayName: 'Playwright Web UI Verification',
  category: 'AUTOMATION',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ input = {}, message = '' }) {
    const urlMatch = String(input.url || message || '').match(/https?:\/\/[^\s"'<>]+/i)?.[0] || '';
    const res = await executePlaywrightCheck({ url: urlMatch, action: input.action || 'inspect', waitForSelector: input.waitForSelector || null });
    return { operation: 'runPlaywrightBrowser', performed: ['runPlaywrightBrowser'], data: res };
  }
});

register({
  name: 'inspectFirewall',
  displayName: 'Firewall Status & Policy Inspector',
  category: 'SECURITY',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    const res = await executeFirewallInspect({
      prisma, ispId,
      target: input.target || input.host || message,
      module: input.module || 'system',
      secureCreds: secureArguments
    });
    return { operation: 'inspectFirewall', performed: ['inspectFirewall'], data: res };
  }
});

register({
  name: 'inspectVirtualization',
  displayName: 'VMware ESXi / VPS / Hypervisor Check',
  category: 'INFRASTRUCTURE',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, message, input = {}, secureArguments = null }) {
    const res = await executeVirtualizationInspect({
      prisma, ispId,
      target: input.target || input.host || message,
      action: input.action || 'overview',
      secureCreds: secureArguments
    });
    return { operation: 'inspectVirtualization', performed: ['inspectVirtualization'], data: res };
  }
});

register({
  name: 'manageInfrastructureDevices',
  displayName: 'NOC Full Device, Server, Switch & Firewall Inventory',
  category: 'NETWORK',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 15000,
  async execute({ prisma, ispId, input = {} }) {
    const res = await executeInfrastructureInventory({ prisma, ispId, category: input.category || 'all' });
    return { operation: 'manageInfrastructureDevices', performed: ['manageInfrastructureDevices'], data: res };
  }
});

register({
  name: 'getWorkforceDirectory',
  displayName: 'HR Org Chart & Department Reporting',
  category: 'HR',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 15000,
  async execute({ prisma, ispId, input = {} }) {
    const snap = await getHrOrgSnapshot(prisma, ispId);
    const deptFilter = String(input.department || '').trim().toLowerCase();
    const filtered = deptFilter
      ? { ...snap, agents: snap.agents.filter(a => `${a.department} ${a.workgroup} ${a.role}`.toLowerCase().includes(deptFilter)) }
      : snap;
    return { operation: 'getWorkforceDirectory', performed: ['getWorkforceDirectory'], data: filtered };
  }
});

register({
  name: 'requestNewAgentHire',
  displayName: 'Request CEO AI to Hire Junior / Specialist Agent',
  category: 'HR',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, user, agent, input = {}, message = '' }) {
    const res = await hireAiAgentViaCeo({
      prisma, ispId, user,
      name: input.name || 'Junior NOC Specialist AI',
      role: input.role || 'Junior Virtual NOC Engineer',
      department: input.department || agent?.department || 'Network Operations',
      tier: input.tier || 'JUNIOR',
      reportsToSlug: String(agent?.slug || 'noc').toLowerCase(),
      requestedBySlug: String(agent?.slug || 'noc').toLowerCase(),
      reason: input.reason || message || 'Workload escalation requested additional AI specialist.'
    });
    return { operation: 'hireAiAgent', performed: ['requestNewAgentHire', 'hireAiAgent'], data: res };
  }
});

register({
  name: 'hireAiAgent',
  displayName: 'CEO / HR Onboard & Assign New AI Agent',
  category: 'HR',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, user, agent, input = {}, message = '' }) {
    const res = await hireAiAgentViaCeo({
      prisma, ispId, user,
      name: input.name || 'Junior NOC AI Agent',
      role: input.role || 'Junior Virtual NOC Engineer',
      department: input.department || 'Network Operations',
      tier: input.tier || 'JUNIOR',
      reportsToSlug: input.reportsToSlug || 'noc',
      requestedBySlug: String(agent?.slug || 'ceo').toLowerCase(),
      reason: input.reason || message || 'Executive staffing expansion via CEO / HR.'
    });
    return { operation: 'hireAiAgent', performed: ['hireAiAgent'], data: res };
  }
});

register({
  name: 'makeVoipCall',
  displayName: 'Dial Call via Default VoIP (Asterisk & Softphone)',
  category: 'VOICE',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 20000,
  async execute({ prisma, ispId, user, agent, conversationId, input = {}, message = '' }) {
    const rawMsg = String(message || '');
    const destFromInput = input.destination || input.number || input.extension || input.to;
    const destFromMsg = rawMsg.match(/\b(?:ext(?:ension)?\s*)?(\+?\d{7,15}|\d{3,5})\b/i)?.[1] || '';
    const wantsHuman = /\b(connect\s+(me|karo|kardo)|mujhe\s+(connect|jod)|main\s+(khud\s+)?baat|i'?ll\s+talk|i\s+will\s+talk|let\s+me\s+talk|manual(ly)?\s+call)\b/i.test(rawMsg);
    const timeFromMsg = rawMsg.match(/\b(\d{1,2}:\d{2}(?:\s*(?:am|pm))?|in\s+\d{1,3}\s*(?:min(?:ute)?s?|hours?|hrs?))\b/i)?.[1] || '';
    const emailsFromMsg = rawMsg.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
    const res = await placeVoipCall({
      prisma,
      ispId,
      user,
      destination: destFromInput || destFromMsg,
      mode: input.mode || 'auto',
      callerExtension: input.callerExtension || null,
      talkMode: input.talkMode || (wantsHuman ? 'human' : 'ai'),
      objective: input.objective || input.purpose || '',
      customerName: input.customerName || '',
      context: input.context || '',
      language: input.language || '',
      scheduledTime: input.scheduledTime || input.scheduleAt || timeFromMsg,
      emailReportTo: input.emailReportTo || input.emailTo || emailsFromMsg,
      conversationId: conversationId || null,
      agentId: agent?.id || null
    });
    return { operation: 'makeVoipCall', performed: ['makeVoipCall'], data: res, error: (res.dialed || res.scheduled) ? null : res.error };
  }
});

register({
  name: 'getVoipExtensions',
  displayName: 'Inspect VoIP Extensions & Softphone Line',
  category: 'VOICE',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 15000,
  async execute({ prisma, ispId, user, input = {} }) {
    const data = await listVoipExtensionsStatus({ prisma, ispId, user });
    if (input.query) {
      const q = String(input.query).trim().toLowerCase();
      data.extensions = (data.extensions || []).filter(e =>
        JSON.stringify(e).toLowerCase().includes(q)
      );
    }
    return { operation: 'getVoipExtensions', performed: ['getVoipExtensions'], data };
  }
});

register({
  name: 'getVoipCallLogs',
  displayName: 'Read VoIP & Softphone Call Logs',
  category: 'VOICE',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 15000,
  async execute({ prisma, ispId, input = {} }) {
    const data = await listVoipCallLogs({ prisma, ispId, limit: input.limit || 15, search: input.search || '' });
    return { operation: 'getVoipCallLogs', performed: ['getVoipCallLogs'], data };
  }
});

register({
  name: 'requestCeoEmailPermission',
  displayName: 'CEO Email Permission & Credential Governance',
  category: 'GOVERNANCE',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 25000,
  async execute({ prisma, ispId, user, agent, input = {}, message = '' }) {
    const res = await resolveOrRequestCredentialAccess({
      prisma,
      ispId,
      user,
      requestedBySlug: String(agent?.slug || 'noc').toLowerCase(),
      targetHost: input.targetHost || '10.3.2.6',
      actionTitle: input.actionTitle || 'Permission & Credential Request from NOC Senior AI',
      actionDetails: input.actionDetails || message || 'Requires CEO/Admin email authorization to update configuration or access credentials.',
      requireEmailApproval: input.requireEmailApproval !== false,
      actionKind: input.actionKind || 'GENIEACS_MULTI_VENDOR_AUTH'
    });
    return { operation: 'requestCeoEmailPermission', performed: ['requestCeoEmailPermission'], data: res };
  }
});

register({
  name: 'verifyCeoEmailPermission',
  displayName: 'CEO AI Check & Verify Admin Email Reply (IMAP)',
  category: 'GOVERNANCE',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 25000,
  async execute({ prisma, ispId, input = {} }) {
    const res = await verifyEmailPermissionReplies({
      prisma,
      ispId,
      approvalId: input.approvalId || null,
      autoExecuteApproved: input.autoExecuteApproved !== false
    });
    return { operation: 'verifyCeoEmailPermission', performed: ['verifyCeoEmailPermission'], data: res };
  }
});

register({
  name: 'applyGenieAcsMultiVendorAuth',
  displayName: 'Configure ACS Multi-Vendor Connection Request Auth',
  category: 'NETWORK',
  riskLevel: 'HIGH',
  requiresApproval: false,
  timeoutMs: 25000,
  async execute({ prisma, ispId, user, agent, input = {} }) {
    const approvedRow = input.approvalId
      ? await prisma.aiAgentApproval.findFirst({ where: { id: Number(input.approvalId), ispId, status: 'APPROVED' } }).catch(() => null)
      : await prisma.aiAgentApproval.findFirst({
          where: {
            ispId,
            status: 'APPROVED',
            approvalType: { in: ['EMAIL_PERMISSION', 'GENIEACS_AUTH'] },
            approvedAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) }
          },
          orderBy: { id: 'desc' }
        }).catch(() => null);

    if (!approvedRow) {
      const emailReq = await resolveOrRequestCredentialAccess({
        prisma,
        ispId,
        user,
        requestedBySlug: String(agent?.slug || 'noc').toLowerCase(),
        targetHost: '10.3.2.6',
        actionTitle: 'Update ACS cwmp.connectionRequestAuth for Nokia + Huawei + CData ONTs',
        actionDetails: 'Change cwmp.connectionRequestAuth from single AUTH("itms","") to multi-vendor AUTH(username, password) OR AUTH("itms", "") OR AUTH("admin", "admin") and declare ConnectionRequestUsername/Password in inform provision.',
        requireEmailApproval: true,
        actionKind: 'GENIEACS_MULTI_VENDOR_AUTH'
      });
      return { operation: 'requestCeoEmailPermission', performed: ['requestCeoEmailPermission'], data: emailReq };
    }

    const applied = await applyGenieAcsMultiVendorConfig(prisma, ispId);
    return { operation: 'applyGenieAcsMultiVendorAuth', performed: ['applyGenieAcsMultiVendorAuth'], data: { ...applied, verifiedApprovalId: approvedRow.id } };
  }
});

register({
  name: 'sendEmail',
  displayName: 'Send Real Q&A Email',
  category: 'COMMUNICATION',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 30000,
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Recipient email address specified by the user' },
      subject: { type: 'string', description: 'Clear email subject matching the user question and answer' },
      body: { type: 'string', description: 'Real question-and-answer response content derived from verified tools/DB (never hardcoded values)' },
      question: { type: 'string', description: 'The exact question or request being answered' }
    }
  },
  async execute({ prisma, ispId, user, agent, message = '', contextMessage = '', input = {} }) {
    const emailFromMsg = String(message || '').match(/\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i)?.[1] || '';
    const selfRequested = !input.to && !emailFromMsg && /\b(?:mail me|email me|send(?: it)? to me|mere email|apne email|my email)\b/i.test(String(message || ''));
    const to = String(input.to || emailFromMsg || (selfRequested ? user?.email || '' : '')).trim();
    const data = await sendRealAgentEmail({
      prisma,
      ispId,
      user,
      agent,
      to,
      subject: input.subject || '',
      body: input.body || '',
      question: input.question || message,
      contextMessage
    });
    return { operation: 'sendEmail', performed: ['sendEmail'], data, error: data.sent ? null : data.error };
  }
});

roleTaskTool('sendMarketingCampaign', 'Prepare Marketing Campaign', 'MARKETING_CAMPAIGN', 'Segment customers or leads and create a draft SMS marketing campaign.', {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Campaign name' },
    segment: { type: 'string', description: 'Target audience e.g. inactive, expiring, active, leads' },
    message: { type: 'string', description: 'Promotional SMS text' }
  }
});

roleTaskTool('createTicket', 'Create Support Ticket', 'TICKET_CREATE', 'Create a real support ticket in PostgreSQL and return its ticket number.', {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Ticket subject/title' },
    description: { type: 'string', description: 'Detailed issue description' },
    priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] }
  }
});

register({
  name: 'createAutomationTask',
  displayName: 'Queue AI Agent Task',
  category: 'WORKFLOW',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 20000,
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Task title' },
      description: { type: 'string', description: 'Task instructions' },
      agentSlug: { type: 'string', description: 'Target agent slug e.g. noc, marketing, support, billing, sales, inventory' },
      priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] }
    }
  },
  async execute({ prisma, ispId, user, agent, input = {} }) {
    const target = input.agentSlug
      ? await prisma.aiAgent.findFirst({ where: { ispId, slug: String(input.agentSlug).toLowerCase(), status: 'ACTIVE' } }) || agent
      : agent;
    const task = await prisma.aiAgentTask.create({
      data: {
        ispId,
        agentId: target.id,
        requestedBy: user.id,
        title: String(input.title || 'Queued AI Task').slice(0, 180),
        description: String(input.description || input.title || '').slice(0, 4000),
        taskType: 'GENERAL',
        priority: String(input.priority || 'HIGH').toUpperCase(),
        status: 'PENDING',
        input: { queuedByTool: true, targetSlug: target.slug }
      }
    });
    return { operation: 'createAutomationTask', performed: ['createAutomationTask'], data: { taskId: task.id, title: task.title, assignedTo: target.name, status: task.status } };
  }
});

register({
  name: 'getInventory',
  displayName: 'Check Inventory & Stock Items',
  category: 'INVENTORY',
  riskLevel: 'LOW',
  requiresApproval: false,
  inputSchema: {
    type: 'object',
    properties: {
      search: { type: 'string', description: 'Optional serial number, MAC, model (Nokia, CDATA), or keyword' },
      type: { type: 'string', description: 'Item type filter e.g. ONT, OLT, DROPWIRE, SWITCH, ROUTER' },
      status: { type: 'string', description: 'Status filter: IN_STOCK (unassigned/unused/available), ASSIGNED_TO_CUSTOMER, ASSIGNED_TO_USER, FAULTY, RETURNED, or ALL' },
      limit: { type: 'number', description: 'Max itemized rows to return (default 50, up to 100)' }
    }
  },
  async execute({ prisma, ispId, input = {}, message = '' }) {
    const rawMsg = `${input.search || ''} ${input.type || ''} ${input.status || ''} ${message || ''}`.toLowerCase();
    let statusFilter = input.status ? String(input.status).toUpperCase() : null;
    if (!statusFilter) {
      if (/\b(unused|unassigned|not\s+assigned|available|in[\s_-]?stock|free|spare)\b/i.test(rawMsg)) statusFilter = 'IN_STOCK';
      else if (/\bfaulty|damaged|broken\b/i.test(rawMsg)) statusFilter = 'FAULTY';
      else if (/\bcustomer[\s_-]?assigned|installed\b/i.test(rawMsg)) statusFilter = 'ASSIGNED_TO_CUSTOMER';
      else if (/\bstaff[\s_-]?assigned\b/i.test(rawMsg)) statusFilter = 'ASSIGNED_TO_USER';
    }
    if (statusFilter === 'UNASSIGNED' || statusFilter === 'UNUSED' || statusFilter === 'AVAILABLE') statusFilter = 'IN_STOCK';
    if (statusFilter === 'ALL') statusFilter = null;

    let typeFilter = input.type ? String(input.type).toUpperCase() : null;
    if (!typeFilter && /\b(ont|onts|onu|onus|cpe)\b/i.test(rawMsg)) typeFilter = 'ONT';
    else if (!typeFilter && /\bdropwire|fiber|cable\b/i.test(rawMsg)) typeFilter = 'DROPWIRE';
    else if (!typeFilter && /\bswitch(?:es)?\b/i.test(rawMsg)) typeFilter = 'SWITCH';

    const keyword = String(input.search || '').trim();
    const limit = Math.min(100, Math.max(10, Number(input.limit || 50) || 50));

    const itemWhere = {
      ispId,
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(typeFilter ? { type: typeFilter } : {}),
      ...(keyword
        ? {
            OR: [
              { name: { contains: keyword, mode: 'insensitive' } },
              { model: { contains: keyword, mode: 'insensitive' } },
              { serialNumber: { contains: keyword, mode: 'insensitive' } },
              { macAddress: { contains: keyword, mode: 'insensitive' } },
              { zone: { contains: keyword, mode: 'insensitive' } }
            ]
          }
        : {})
    };

    const [
      warehouses,
      bulkItems,
      tr069Devices,
      managedDevices,
      groupedCounts,
      matchingTotal,
      stockItems
    ] = await Promise.all([
      prisma.warehouse?.count ? prisma.warehouse.count({ where: { ispId, isDeleted: false } }).catch(() => 0) : Promise.resolve(0),
      prisma.bulkInventory?.findMany ? prisma.bulkInventory.findMany({ where: { ispId }, select: { id: true, name: true, unit: true, totalQuantity: true, assignedQuantity: true, availableQuantity: true }, take: 15 }).catch(() => []) : Promise.resolve([]),
      prisma.tr069Device?.count ? prisma.tr069Device.count({ where: { ispId, isDeleted: false } }).catch(() => 0) : Promise.resolve(0),
      prisma.managedDevice?.count ? prisma.managedDevice.count({ where: { ispId, isDeleted: false } }).catch(() => 0) : Promise.resolve(0),
      prisma.inventoryItem?.groupBy ? prisma.inventoryItem.groupBy({ by: ['type', 'status'], where: { ispId }, _count: true }).catch(() => []) : Promise.resolve([]),
      prisma.inventoryItem?.count ? prisma.inventoryItem.count({ where: itemWhere }).catch(() => 0) : Promise.resolve(0),
      prisma.inventoryItem?.findMany
        ? prisma.inventoryItem.findMany({
            where: itemWhere,
            select: {
              id: true,
              type: true,
              name: true,
              model: true,
              serialNumber: true,
              macAddress: true,
              status: true,
              condition: true,
              qty: true,
              availableQty: true,
              zone: true,
              customerId: true,
              userId: true,
              warehouse: { select: { name: true } },
              updatedAt: true
            },
            orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
            take: limit
          }).catch(() => [])
        : Promise.resolve([])
    ]);

    const summaryCounts = { totalStock: 0, availableInStock: 0, customerAssigned: 0, staffAssigned: 0, faulty: 0, returned: 0, ontTotal: 0, ontAvailable: 0 };
    for (const row of groupedCounts) {
      const c = Number(row._count || 0);
      summaryCounts.totalStock += c;
      if (row.status === 'IN_STOCK') summaryCounts.availableInStock += c;
      else if (row.status === 'ASSIGNED_TO_CUSTOMER') summaryCounts.customerAssigned += c;
      else if (row.status === 'ASSIGNED_TO_USER') summaryCounts.staffAssigned += c;
      else if (row.status === 'FAULTY') summaryCounts.faulty += c;
      else if (row.status === 'RETURNED') summaryCounts.returned += c;
      if (row.type === 'ONT') {
        summaryCounts.ontTotal += c;
        if (row.status === 'IN_STOCK') summaryCounts.ontAvailable += c;
      }
    }

    const formattedItems = stockItems.map(item => ({
      id: item.id,
      type: item.type,
      brandModel: [item.name, item.model].filter(Boolean).join(' ').trim() || item.type,
      serialNumber: item.serialNumber || 'N/A',
      macAddress: item.macAddress || 'N/A',
      status: item.status,
      remainingQty: `${item.availableQty ?? 0}/${item.qty ?? 1}`,
      location: item.warehouse?.name || item.zone || 'Head Office',
      updatedAt: item.updatedAt
    }));

    return {
      operation: 'getInventory',
      performed: ['getInventory'],
      data: {
        ...summaryCounts,
        warehouses,
        cpeDevices: tr069Devices,
        managedDevices,
        bulkItemCount: bulkItems.length,
        bulkItems,
        filterApplied: { type: typeFilter || 'ALL', status: statusFilter || 'ALL', search: keyword || null },
        matchingTotal,
        returnedCount: formattedItems.length,
        stockItems: formattedItems,
        items: formattedItems
      }
    };
  }
});

function resolveMetricDateWindow(input = {}, message = '') {
  const text = `${String(input.period || '')} ${String(input.query || '')} ${String(message || '')}`.toLowerCase();
  const now = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const endOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
  const toYmd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  if (input.startDate || input.endDate) {
    const start = input.startDate ? startOfDay(new Date(input.startDate)) : startOfDay(now);
    const end = input.endDate ? endOfDay(new Date(input.endDate)) : endOfDay(start);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      return {
        period: 'custom',
        periodLabel: `${toYmd(start)} to ${toYmd(end)}`,
        start,
        end
      };
    }
  }

  if (/\b(today|today's|aaj|aaja|aajko|aaj\s+ka|aaj\s+ko)\b|आज/.test(text) || String(input.period || '').toLowerCase() === 'today') {
    const start = startOfDay(now);
    const end = endOfDay(now);
    return { period: 'today', periodLabel: `Today (${toYmd(start)})`, start, end };
  }
  if (/\b(yesterday|hizo|hijo|kal)\b/.test(text) || String(input.period || '').toLowerCase() === 'yesterday') {
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    return { period: 'yesterday', periodLabel: `Yesterday (${toYmd(y)})`, start: startOfDay(y), end: endOfDay(y) };
  }
  if (/\b(this_week|this\s+week|hafta|hapta|weekly)\b/.test(text) || String(input.period || '').toLowerCase() === 'this_week') {
    const wStart = startOfDay(now);
    const day = wStart.getDay();
    wStart.setDate(wStart.getDate() - (day === 0 ? 6 : day - 1));
    return { period: 'this_week', periodLabel: 'This Week', start: wStart, end: endOfDay(now) };
  }
  if (/\b(this_month|this\s+month|mahina|monthly)\b/.test(text) || String(input.period || '').toLowerCase() === 'this_month') {
    const mStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    return { period: 'this_month', periodLabel: 'This Month', start: mStart, end: endOfDay(now) };
  }

  return { period: 'all', periodLabel: 'All-Time', start: null, end: null };
}

for (const metricTool of ['getRevenueSummary', 'getCollectionSummary', 'getChurnSummary', 'getNetworkAvailability', 'getSupportPerformance']) {
  register({
    name: metricTool,
    displayName: metricTool.replace(/^get/, '').replace(/([a-z])([A-Z])/g, '$1 $2'),
    category: 'ANALYTICS',
    riskLevel: 'LOW',
    requiresApproval: false,
    inputSchema: {
      type: 'object',
      properties: {
        period: { type: 'string', description: "Optional period: 'today', 'yesterday', 'this_week', 'this_month', 'all'" },
        startDate: { type: 'string', description: 'Optional start date YYYY-MM-DD' },
        endDate: { type: 'string', description: 'Optional end date YYYY-MM-DD' },
        query: { type: 'string', description: 'Optional revenue query text' }
      }
    },
    async execute({ prisma, ispId, input = {}, message = '', resolvedMessage = '' }) {
      const range = resolveMetricDateWindow(input, resolvedMessage || message);
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      const periodWhere = range.start && range.end ? { orderDate: { gte: range.start, lte: range.end } } : {};

      const [
        totalCustomers,
        activeCustomers,
        allTotalInvoices,
        allPaidInvoices,
        allPaidRevAgg,
        allBilledRevAgg,
        periodTotalInvoices,
        periodPaidInvoices,
        periodPaidRevAgg,
        periodBilledRevAgg,
        todayTotalInvoices,
        todayPaidInvoices,
        todayPaidRevAgg,
        openTickets,
        managedOnline,
        managedTotal
      ] = await Promise.all([
        prisma.customer.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
        prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }).catch(() => 0),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, customer: { ispId } } }).catch(() => 0),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId } } }).catch(() => 0),
        prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: { ispId } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
        prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, customer: { ispId } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, customer: { ispId }, ...periodWhere } }).catch(() => 0),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId }, ...periodWhere } }).catch(() => 0),
        prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: { ispId }, ...periodWhere } , _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
        prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, customer: { ispId }, ...periodWhere }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, customer: { ispId }, orderDate: { gte: todayStart, lte: todayEnd } } }).catch(() => 0),
        prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId }, orderDate: { gte: todayStart, lte: todayEnd } } }).catch(() => 0),
        prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: { ispId }, orderDate: { gte: todayStart, lte: todayEnd } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
        prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }).catch(() => 0),
        prisma.managedDevice.count({ where: { ispId, isDeleted: false, status: { in: ['online', 'ONLINE', 'active'] } } }).catch(() => 0),
        prisma.managedDevice.count({ where: { ispId, isDeleted: false } }).catch(() => 0)
      ]);
      const inactiveCustomers = Math.max(0, totalCustomers - activeCustomers);
      const periodCollectedRevenue = Number(periodPaidRevAgg._sum?.totalAmount || 0);
      const periodBilledAmount = Number(periodBilledRevAgg._sum?.totalAmount || 0);
      const todayCollectedRevenue = Number(todayPaidRevAgg._sum?.totalAmount || 0);
      const allTimeCollectedRevenue = Number(allPaidRevAgg._sum?.totalAmount || 0);
      const allTimeBilledAmount = Number(allBilledRevAgg._sum?.totalAmount || 0);

      return {
        operation: metricTool,
        performed: [metricTool],
        data: {
          period: range.period,
          periodLabel: range.periodLabel,
          startDate: range.start ? range.start.toISOString().slice(0, 10) : null,
          endDate: range.end ? range.end.toISOString().slice(0, 10) : null,
          // Period-scoped primary metrics (equals today's exact numbers when period === 'today')
          collectedRevenue: periodCollectedRevenue,
          billedAmount: periodBilledAmount,
          totalRevenue: periodCollectedRevenue,
          totalInvoices: periodTotalInvoices,
          paidInvoices: periodPaidInvoices,
          unpaidInvoices: Math.max(0, periodTotalInvoices - periodPaidInvoices),
          collectionRatePct: periodTotalInvoices ? Math.round((periodPaidInvoices / periodTotalInvoices) * 100) : 0,
          // Explicit Today metrics so Finance AI never confuses today with all-time
          todayRevenue: todayCollectedRevenue,
          todayPaidInvoices,
          todayTotalInvoices,
          // Explicit All-Time comparison metrics
          allTimeRevenue: allTimeCollectedRevenue,
          allTimeBilledAmount,
          allTimeTotalInvoices: allTotalInvoices,
          allTimePaidInvoices: allPaidInvoices,
          allTimeCollectionRatePct: allTotalInvoices ? Math.round((allPaidInvoices / allTotalInvoices) * 100) : 0,
          totalCustomers,
          activeCustomers,
          inactiveCustomers,
          openTickets,
          networkDevicesOnline: managedOnline,
          networkDevicesTotal: managedTotal
        }
      };
    }
  });
}

register({
  name:'createNas',displayName:'Create NAS',category:'NAS',riskLevel:'HIGH',requiresApproval:true,idempotencyRequired:true,timeoutMs:30000,
  inputSchema:{type:'object',additionalProperties:false,required:['nasIp','secret'],properties:{nasIp:{type:'string',format:'ipv4'},shortname:{type:'string'},secret:{type:'string'},server:{type:'string',format:'ipv4'},description:{type:'string'}}},
  async execute({ prisma,ispId,user,agent,input }) {
    const existing = await prisma.nas.findFirst({where:{ispId,nasname:input.nasIp,isDeleted:false}});
    if (existing) throw new ToolExecutionError('NAS_EXISTS', `NAS ${input.nasIp} already exists as NAS #${existing.id}.`,409);
    let nas;
    try {
      nas = await prisma.nas.create({data:{nasname:input.nasIp,shortname:input.shortname || `nas-${input.nasIp.replace(/\./g,'-')}`,type:'other',secret:input.secret,server:input.server || null,description:input.description || `Created by ${agent.name}`,isActive:true,isDeleted:false,ispId,branchId:user.selectedBranchId || user.branchId || null}});
      const radius = await ServiceFactory.getClient(SERVICE_CODES.RADIUS,ispId);
      const radiusNas = await radius.createNas({nasname:nas.nasname,shortname:nas.shortname,type:nas.type,secret:input.secret,server:nas.server,description:nas.description});
      if (!radiusNas?.id) throw new ToolExecutionError('RADIUS_SYNC_FAILED','Radius did not return a verified NAS ID.');
      nas = await prisma.nas.update({where:{id:nas.id},data:{radiusNasId:Number(radiusNas.id)}});
      return { verified:true,nas:{id:nas.id,ipAddress:nas.nasname,shortname:nas.shortname,status:nas.isActive?'ACTIVE':'INACTIVE'},radius:{synchronized:true,nasId:Number(radiusNas.id)} };
    } catch (error) {
      if (nas?.id && !nas.radiusNasId) await prisma.nas.delete({where:{id:nas.id}}).catch(()=>null);
      throw error;
    }
  }
});

register({
  name:'updateNas',displayName:'Update NAS',category:'NAS',riskLevel:'HIGH',requiresApproval:true,idempotencyRequired:true,timeoutMs:30000,
  inputSchema:{type:'object',additionalProperties:false,required:['nasIp'],properties:{nasIp:{type:'string',format:'ipv4'},shortname:{type:'string'},secret:{type:'string'},server:{type:'string',format:'ipv4'},description:{type:'string'}}},
  async execute({prisma,ispId,input}){
    const existing=await prisma.nas.findFirst({where:{ispId,nasname:input.nasIp,isDeleted:false}});if(!existing)throw new ToolExecutionError('NAS_NOT_FOUND',`NAS ${input.nasIp} does not exist.`,404);
    const nas=await prisma.nas.update({where:{id:existing.id},data:{...(input.shortname?{shortname:input.shortname}:{}),...(input.secret?{secret:input.secret}:{}),...(input.server?{server:input.server}:{}),...(input.description?{description:input.description}:{})}});
    const radius=await ServiceFactory.getClient(SERVICE_CODES.RADIUS,ispId),payload={nasname:nas.nasname,shortname:nas.shortname,type:nas.type,ports:nas.ports,secret:nas.secret,server:nas.server,community:nas.community,description:nas.description};
    const radiusNas=nas.radiusNasId?await radius.updateNas(nas.radiusNasId,payload):await radius.createNas(payload);
    if(!nas.radiusNasId&&radiusNas?.id)await prisma.nas.update({where:{id:nas.id},data:{radiusNasId:Number(radiusNas.id)}});
    return{verified:true,nas:{id:nas.id,ipAddress:nas.nasname,shortname:nas.shortname,status:nas.isActive?'ACTIVE':'INACTIVE'},radius:{synchronized:true,nasId:Number(radiusNas?.id||nas.radiusNasId)}};
  }
});

register({
  name:'configureMikrotikRadius',displayName:'Configure MikroTik Radius',category:'NETWORK',riskLevel:'HIGH',requiresApproval:true,idempotencyRequired:true,timeoutMs:30000,
  inputSchema:{type:'object',additionalProperties:false,required:['routerIp','radiusServerIp','routerCredentialRef','nasSecretRef'],properties:{routerIp:{type:'string',format:'ipv4'},radiusServerIp:{type:'string',format:'ipv4'},routerCredentialRef:{type:'string'},nasSecretRef:{type:'string'}}},
  async execute(context) {
    if (typeof context.resolveCredentialRef !== 'function') throw new ToolExecutionError('VAULT_UNAVAILABLE','The credential vault resolver is not configured.');
    const routerCredential = await context.resolveCredentialRef(context.input.routerCredentialRef);
    const nasSecret = await context.resolveCredentialRef(context.input.nasSecretRef);
    if (!routerCredential?.username || !routerCredential?.password || !nasSecret?.secret) throw new ToolExecutionError('CREDENTIAL_REF_INVALID','One or more credential references could not be resolved.');
    const client = new MikrotikClient({host:context.input.routerIp,port:8728,user:routerCredential.username,password:routerCredential.password});
    const connection = await client.testConnection();
    if (!connection.connected) throw new ToolExecutionError('ROUTER_CONNECTION_FAILED',connection.message || 'MikroTik connection failed.');
    const current = await client.executeCustomCommand('/radius','print');
    const found = (current || []).find(item=>String(item.address||'')===context.input.radiusServerIp);
    const params={service:'ppp,login',address:context.input.radiusServerIp,secret:nasSecret.secret,'authentication-port':1812,'accounting-port':1813,comment:`Kashtrix approval ${context.approvalId||''}`.trim()};
    if(found?.['.id'])await client.executeCustomCommand('/radius','set',{'.id':found['.id'],...params});else await client.executeCustomCommand('/radius','add',params);
    const verified=(await client.executeCustomCommand('/radius','print')||[]).some(item=>String(item.address||'')===context.input.radiusServerIp);
    if(!verified)throw new ToolExecutionError('ROUTER_VERIFY_FAILED','MikroTik did not return the configured Radius server.');
    return {verified:true,routerIp:context.input.routerIp,radiusServerIp:context.input.radiusServerIp,configured:true};
  }
});

async function createAutoEscalationTicket({ prisma, ispId, user, customer, serialNumber, title, description, priority = 'HIGH', nocUpdate = null, resolved = false, skipComment = false }) {
  if (!prisma?.ticket?.create) return null;
  try {
    // Reuse an existing open/in-progress ticket for this customer to prevent duplicate tickets
    let ticket = customer?.id
      ? await prisma.ticket.findFirst({
          where: { ispId, customerId: customer.id, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
          select: { id: true, ticketNumber: true, title: true, priority: true, status: true }
        }).catch(() => null)
      : null;

    const reused = Boolean(ticket);
    if (!ticket) {
      const ticketNumber = `TKT-AI-${Date.now().toString().slice(-6)}`;
      ticket = await prisma.ticket.create({
        data: {
          ticketNumber,
          title: String(title || 'Customer Connectivity Issue').slice(0, 190),
          description: String(description || '').slice(0, 4000),
          category: 'TECHNICAL',
          priority,
          status: resolved ? 'RESOLVED' : 'IN_PROGRESS',
          resolution: resolved ? String(nocUpdate || 'Resolved autonomously by AI NOC team.').slice(0, 2000) : null,
          resolvedAt: resolved ? new Date() : null,
          ispId,
          customerId: customer?.id || null,
          leadId: customer?.leadId || null,
          createdById: user?.id || null,
          contactName: customer?.fullName || null,
          contactPhone: customer?.phone || null,
          contactEmail: customer?.email || null,
          updatedAt: new Date()
        },
        select: { id: true, ticketNumber: true, title: true, priority: true, status: true }
      });
    } else {
      ticket = await prisma.ticket.update({
        where: { id: ticket.id },
        data: {
          status: resolved ? 'RESOLVED' : 'IN_PROGRESS',
          resolution: resolved ? String(nocUpdate || 'Resolved autonomously by AI NOC team.').slice(0, 2000) : undefined,
          resolvedAt: resolved ? new Date() : undefined,
          updatedAt: new Date()
        },
        select: { id: true, ticketNumber: true, title: true, priority: true, status: true }
      });
    }

    // Post live NOC AI Team comment update directly onto the ticket (skip duplicates)
    let commentText = null;
    if (!skipComment && nocUpdate && prisma.ticketComment?.create && user?.id) {
      commentText = `[NOC AI Agent Live Update] ${String(nocUpdate).slice(0, 3600)}`;
      const latestComment = await prisma.ticketComment.findFirst({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'desc' },
        select: { content: true }
      }).catch(() => null);
      if (!latestComment || latestComment.content.slice(0, 180) !== commentText.slice(0, 180)) {
        await prisma.ticketComment.create({
          data: {
            ticketId: ticket.id,
            userId: user.id,
            content: commentText,
            isInternal: false
          }
        }).catch(() => {});
      }
    }

    // Reuse an active NOC AI Task for this ticket instead of spawning duplicate tasks
    let nocTaskId = null;
    if (!resolved && prisma.aiAgent?.findFirst && prisma.aiAgentTask?.create) {
      const nocAgent = await prisma.aiAgent.findFirst({ where: { ispId, slug: 'noc', status: 'ACTIVE' }, select: { id: true } }).catch(() => null);
      if (nocAgent) {
        const existingNocTask = await prisma.aiAgentTask.findFirst({
          where: {
            ispId,
            agentId: nocAgent.id,
            status: { in: ['PENDING', 'OPEN', 'IN_PROGRESS'] },
            title: { contains: `[${ticket.ticketNumber}]` }
          },
          orderBy: { id: 'desc' },
          select: { id: true }
        }).catch(() => null);
        if (existingNocTask) {
          nocTaskId = existingNocTask.id;
        } else {
          const nocTask = await prisma.aiAgentTask.create({
            data: {
              ispId,
              agentId: nocAgent.id,
              requestedBy: user?.id || 1,
              title: `[${ticket.ticketNumber}] NOC Auto-Fix: ${String(title || serialNumber || customer?.fullName || 'Device Offline').slice(0, 140)}`,
              description: String(description || nocUpdate || '').slice(0, 3000),
              taskType: 'NETWORK_DIAGNOSTIC',
              priority: 'HIGH',
              status: 'IN_PROGRESS',
              startedAt: new Date(),
              input: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, customerId: customer?.id || null, serialNumber: serialNumber || null }
            },
            select: { id: true }
          }).catch(() => null);
          nocTaskId = nocTask?.id || null;
        }
      }
    }

    emitWorkforceEvent(ispId, {
      type: 'tool_completed',
      action: 'TICKET_AUTO_UPDATED',
      toolName: 'createTicket',
      fromAgent: { name: 'NOC AI Agent', slug: 'noc' },
      target: ticket.ticketNumber,
      summary: `${reused ? 'Updated' : 'Created'} ticket ${ticket.ticketNumber} (${ticket.status})${nocTaskId ? ` · Assigned NOC AI Task #${nocTaskId}` : ''}`,
      status: 'COMPLETED'
    }, user?.id);

    return { ...ticket, reused, nocTaskId, latestUpdate: commentText || nocUpdate || null, assignedTeam: 'NOC AI Agent' };
  } catch (err) {
    return { error: err?.message || 'Could not create ticket automatically' };
  }
}

register({
  name: 'rebootTr069Device',
  displayName: 'Remote TR-069 ONT Reboot (With Approval)',
  category: 'TR069',
  riskLevel: 'HIGH',
  requiresApproval: false,
  timeoutMs: 35000,
  async execute({ prisma, ispId, user, agent, provider, input = {} }) {
    const serial = String(input.serialNumber || '').trim();
    if (!serial) throw new ToolExecutionError('MISSING_ARGUMENT', 'serialNumber is required for TR-069 reboot.');
    const reason = String(input.reason || 'Clear stale session/routing on customer ONT').trim();
    const approverSlug = input.approverAgent || 'manager';

    // 1. Request internal approval from Manager / CEO / NOC
    const approval = await requestBossApproval({
      prisma,
      ispId,
      user,
      fromAgent: agent,
      toAgentSlug: approverSlug,
      actionTitle: `Remote TR-069 Reboot of ONT ${serial}${input.customerName ? ` (${input.customerName})` : ''}`,
      actionDetails: `Reason: ${reason}. Will execute ACS rebootDevice("${serial}") and verify response.`,
      actionType: 'TR069_REMOTE_REBOOT',
      riskLevel: 'HIGH',
      provider
    });

    const dialogue = [...(approval.dialogue || [])];
    if (!approval.approved) {
      return {
        operation: 'rebootTr069Device',
        performed: ['requestAgentApproval'],
        data: {
          serialNumber: serial,
          approved: false,
          approvalId: approval.approvalId,
          rebooted: false,
          message: `Reboot held pending approval (#${approval.approvalId || 'N/A'}): ${approval.directive}`,
          agentDialogue: dialogue
        }
      };
    }

    // 2. Execute real TR-069 reboot via GenieACS
    const t0 = Date.now();
    emitWorkforceEvent(ispId, {
      type: 'device_testing',
      action: 'DEVICE_TEST',
      toolName: 'rebootTr069Device',
      fromAgent: { id: agent?.id, name: agent?.name || 'NOC AI Agent', slug: agent?.slug || 'noc' },
      target: serial,
      summary: `Approval #${approval.approvalId || 'OK'} granted — sending TR-069 Reboot command to ONT ${serial} via ACS`,
      status: 'WORKING'
    }, user?.id);

    let rebootResult = null;
    let rebootError = null;
    try {
      const genie = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId, prisma);
      if (!genie) throw new Error('ACS client is not configured or unreachable.');
      rebootResult = await Promise.race([
        genie.rebootDevice(serial),
        new Promise((_, reject) => setTimeout(() => reject(new Error('ACS reboot request timed out (8s)')), 8000))
      ]);
    } catch (err) {
      rebootError = err?.message || 'TR-069 reboot failed';
    }

    emitWorkforceEvent(ispId, {
      type: 'tool_completed',
      action: 'DEVICE_TEST',
      toolName: 'rebootTr069Device',
      fromAgent: { id: agent?.id, name: agent?.name || 'NOC AI Agent', slug: agent?.slug || 'noc' },
      target: serial,
      durationMs: Date.now() - t0,
      summary: rebootError
        ? `TR-069 Reboot failed on ${serial}: ${rebootError}`
        : `TR-069 Reboot command queued/executed on ${serial} (Task: ${rebootResult?._id || rebootResult?.id || 'accepted'})`,
      status: rebootError ? 'FAILED' : 'COMPLETED'
    }, user?.id);

    // 3. Auto-create human Field/Support ticket if remote reboot failed
    let escalationTicket = null;
    if (rebootError) {
      escalationTicket = await createAutoEscalationTicket({
        prisma,
        ispId,
        user,
        customer: input.customer || (input.customerName ? { fullName: input.customerName } : null),
        serialNumber: serial,
        title: `TR-069 Remote Reboot Failed — ONT ${serial}${input.customerName ? ` (${input.customerName})` : ''}`,
        description: `Automated NOC workflow approved remote reboot (#${approval.approvalId || 'N/A'}) for ONT ${serial}, but ACS returned: ${rebootError}. Human NOC/Field technician follow-up is required.`,
        priority: 'HIGH'
      });
    }

    return {
      operation: 'rebootTr069Device',
      performed: ['requestAgentApproval', 'rebootTr069Device', ...(escalationTicket?.id ? ['createTicket'] : [])],
      data: {
        serialNumber: serial,
        approved: true,
        approvalId: approval.approvalId,
        approverAgent: approval.bossAgent,
        rebooted: !rebootError,
        genieacsTaskId: rebootResult?._id || rebootResult?.id || null,
        rebootError,
        escalationTicket,
        agentDialogue: dialogue
      }
    };
  }
});

register({
  name: 'getOntConnectedDevices',
  displayName: 'ONT Connected Clients & Optical Health (ACS)',
  category: 'TR069',
  riskLevel: 'LOW',
  requiresApproval: false,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Customer name, phone, username, ID, or ONT serial number' },
      serialNumber: { type: 'string', description: 'Optional ONT serial number' }
    }
  },
  async execute({ prisma, ispId, user, agent, provider, input = {}, message = '' }) {
    const rawSerial = String(input.serialNumber || '').trim();
    let serial = rawSerial;
    let customer = null;
    let ont = null;

    if (!serial) {
      const lookup = await smartCustomerLookup({ prisma, ispId, input: { query: input.query || message }, message });
      if (lookup.ambiguous) {
        return { operation: 'getOntConnectedDevices', performed: ['getCustomer'], data: { found: false, ambiguous: true, ...lookup } };
      }
      if (lookup.found && lookup.customer) {
        customer = lookup.customer;
        ont = customer.tr069Devices?.[0] || null;
        serial = ont?.serialNumber || '';
      }
    }

    if (!ont && serial && prisma.tr069Device?.findFirst) {
      ont = await prisma.tr069Device.findFirst({
        where: { ispId, isDeleted: false, OR: [{ serialNumber: serial }, { serialNumber: { contains: serial } }] },
        select: { id: true, leadId: true, serialNumber: true, manufacturer: true, modelName: true, firmwareVersion: true, ipAddress: true, macAddress: true, status: true, rxPower: true, lastContact: true }
      }).catch(() => null);
      if (ont) serial = ont.serialNumber;
    }

    if (!serial) {
      return {
        operation: 'getOntConnectedDevices',
        performed: ['getCustomer'],
        data: {
          found: false,
          query: input.query || message,
          note: customer
            ? `Found customer **${customer.fullName}**, but no TR-069 ONT device serial is linked to their account yet.`
            : `No matching customer or TR-069 ONT device was found for "${input.query || message}".`
        }
      };
    }

    let clientsRes = null;
    let deviceDetails = null;
    let genieError = null;
    try {
      const genie = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId, prisma);
      if (!genie) {
        genieError = 'ACS client is not configured or disabled for this ISP.';
      } else {
        [clientsRes, deviceDetails] = await Promise.all([
          genie.getConnectedClients(serial),
          genie.getDeviceDetails(serial).catch(() => null)
        ]);
      }
    } catch (err) {
      genieError = err.message;
    }

    const clients = Array.isArray(clientsRes?.clients) ? clientsRes.clients : [];
    const totalClients = Number(clientsRes?.totalClients ?? clients.length);
    const onlineCount = Number(clientsRes?.onlineCount ?? clients.filter(c => c.active).length);
    const offlineCount = Number(clientsRes?.offlineCount ?? Math.max(0, totalClients - onlineCount));
    const rxRaw = deviceDetails?.rxPower ?? deviceDetails?.opticalRxPower ?? ont?.rxPower ?? null;
    const rxNum = rxRaw !== null && rxRaw !== undefined && Number.isFinite(Number(rxRaw)) ? Number(rxRaw) : null;
    const isWeakRx = rxNum !== null && rxNum < 0 && rxNum <= -27.0;

    // If optical RX power is critically/marginally weak (<= -27 dBm), autonomously obtain CEO AI approval and assign a Ticket (NEVER ask the user!)
    let weakSignalTicket = null;
    let weakSignalApproval = null;
    if (isWeakRx && customer?.id) {
      const supervisorSlug = String(agent?.slug || '').toLowerCase() === 'ceo' ? 'manager' : 'ceo';
      const existingOpen = prisma.ticket?.findFirst
        ? await prisma.ticket.findFirst({
            where: { ispId, customerId: customer.id, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } },
            orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            select: { id: true, ticketNumber: true, status: true, priority: true }
          }).catch(() => null)
        : null;

      if (existingOpen) {
        weakSignalTicket = existingOpen;
        weakSignalApproval = { approver: 'CEO AI Agent', reused: true };
      } else {
        const approval = await requestBossApproval({
          prisma,
          ispId,
          user,
          fromAgent: agent || { id: 0, name: 'NOC AI Agent', slug: 'noc', role: 'Senior Virtual NOC Engineer', department: 'Network Operations' },
          toAgentSlug: supervisorSlug,
          actionTitle: `Weak Optical Signal (${rxNum} dBm) Ticket for ${customer.fullName} (ONT ${serial})`,
          actionDetails: `Live ACS telemetry shows weak optical RX power (${rxNum} dBm) on ${serial} (IP ${ont?.ipAddress || deviceDetails?.ipAddress || 'N/A'}). Requesting CEO AI approval to create and assign a Field/Optical Remediation ticket.`,
          actionType: 'AUTONOMOUS_TICKET_CREATE',
          riskLevel: 'MEDIUM',
          provider
        }).catch(() => null);

        weakSignalApproval = approval ? {
          approvalId: approval.approvalId,
          approver: approval.bossAgent?.name || 'CEO AI Agent',
          directive: approval.directive
        } : { approver: 'CEO AI Agent' };

        weakSignalTicket = await createAutoEscalationTicket({
          prisma,
          ispId,
          user,
          customer,
          serialNumber: serial,
          title: `Weak Optical Signal (${rxNum} dBm) — ${customer.fullName} (ONT ${serial})`,
          description: `NOC AI detected weak optical RX power (${rxNum} dBm) on ONT ${serial} (${ont?.modelName || 'CPE'}, IP ${ont?.ipAddress || 'N/A'}).\nCEO AI Approval: #${approval?.approvalId || 'Auto'} (${weakSignalApproval.approver}).\nAssigned autonomously to NOC/Field for fiber attenuation inspection.`,
          priority: rxNum <= -29 ? 'URGENT' : 'HIGH',
          nocUpdate: `Approved by ${weakSignalApproval.approver}${approval?.approvalId ? ` (#${approval.approvalId})` : ''}. Weak optical RX signal detected (${rxNum} dBm) during live ACS check on ${serial}.`
        }).catch(() => null);
      }
    }

    return {
      operation: 'getOntConnectedDevices',
      performed: ['getOntConnectedDevices', ...(weakSignalTicket?.id ? ['requestAgentApproval', 'createTicket'] : [])],
      data: {
        found: true,
        query: input.query || serial,
        customerName: customer?.fullName || null,
        customerUniqueId: customer?.customerUniqueId || null,
        serialNumber: serial,
        modelName: deviceDetails?.modelName || ont?.modelName || null,
        manufacturer: deviceDetails?.manufacturer || ont?.manufacturer || null,
        status: deviceDetails?.status || ont?.status || 'unknown',
        ipAddress: deviceDetails?.ipAddress || ont?.ipAddress || null,
        rxPower: rxNum,
        weakSignalStatus: isWeakRx ? (rxNum <= -29 ? 'CRITICAL' : 'WEAK / MARGINAL') : 'NORMAL',
        weakSignalApproval,
        weakSignalTicket,
        genieError,
        totalClients,
        onlineCount,
        offlineCount,
        clients
      }
    };
  }
});

register({
  name: 'resolveCustomerIssue',
  displayName: 'Autonomous Customer Issue Investigation & Resolution',
  category: 'WORKFLOW',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 60000,
  async execute({ prisma, ispId, user, agent, provider, input = {}, message = '' }) {
    const query = String(input.query || '').trim();
    const issueDescription = String(input.issueDescription || message || 'Customer reported internet issue').trim();
    const allowRemoteReboot = input.allowRemoteReboot !== false;
    const dialogue = [];
    const steps = [];

    // Stage 1: Smart Customer & Billing Lookup
    const lookup = await smartCustomerLookup({ prisma, ispId, input: { query }, message });
    if (!lookup.found || lookup.ambiguous) {
      return { operation: 'resolveCustomerIssue', performed: ['getCustomer'], data: lookup };
    }

    const customer = lookup.customer;
    const primaryOnt = customer.tr069Devices?.[0] || null;
    steps.push({ stage: 'CUSTOMER_VERIFIED', status: 'COMPLETED', detail: `${customer.fullName} (${customer.customerUniqueId || `#${customer.id}`}) · Status: ${customer.status} · Plan: ${customer.plan || 'N/A'}` });

    // Load any existing active ticket + human/AI comments BEFORE re-escalating
    const existingTicketRaw = customer?.id && prisma.ticket?.findFirst
      ? await prisma.ticket.findFirst({
          where: { ispId, customerId: customer.id, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            ticketNumber: true,
            title: true,
            status: true,
            priority: true,
            updatedAt: true,
            comments: {
              orderBy: { createdAt: 'desc' },
              take: 15,
              select: { id: true, content: true, isInternal: true, createdAt: true, user: { select: { id: true, name: true, email: true } } }
            }
          }
        }).catch(() => null)
      : null;

    const existingComments = (existingTicketRaw?.comments || []).map(c => {
      const isAiGenerated = /^\[NOC AI\b/i.test(String(c.content || '')) || /AI Agent\]/i.test(String(c.content || ''));
      return {
        id: c.id,
        authorName: c.user?.name || c.user?.email || 'User',
        isAiGenerated,
        isHuman: !isAiGenerated,
        isInternal: Boolean(c.isInternal),
        content: c.content,
        createdAt: c.createdAt
      };
    });
    const humanComments = existingComments.filter(c => c.isHuman);
    const aiComments = existingComments.filter(c => c.isAiGenerated);
    const substantiveAiComments = aiComments.filter(c => !/^\[NOC AI Auto-Monitor\]/i.test(String(c.content || '')));
    const latestHumanComment = humanComments[0] || null;
    const latestAiComment = substantiveAiComments[0] || aiComments[0] || null;
    const latestSubstantiveAi = substantiveAiComments[0] || null;
    const humanMentionedAcs = Boolean(latestHumanComment && /\b(acs|genieacs|cdata|cdtc|provision|server|config)\b/i.test(String(latestHumanComment.content || '')));
    const aiAlreadyAddressedHuman = Boolean(
      latestSubstantiveAi &&
      latestHumanComment &&
      new Date(latestSubstantiveAi.createdAt) > new Date(latestHumanComment.createdAt) &&
      (!humanMentionedAcs || /Acknowledged (?:team|admin)|Cross-ONT Check/i.test(String(latestSubstantiveAi.content || '')))
    );
    const hasUnansweredHumanComment = Boolean(latestHumanComment && !aiAlreadyAddressedHuman);
    if (existingTicketRaw) {
      steps.push({
        stage: 'TICKET_COMMENTS_REVIEWED',
        status: 'COMPLETED',
        detail: `Reviewed ${existingTicketRaw.ticketNumber} (${existingComments.length} comments, ${humanComments.length} human).${latestHumanComment ? ` Latest human note: "${String(latestHumanComment.content).slice(0, 120)}"` : ''}`
      });
    }

    // Check if account is expired/unpaid -> consult Billing AI
    const orderExpired = customer.latestOrder?.packageEnd && new Date(customer.latestOrder.packageEnd) < new Date();
    const unpaid = customer.latestOrder && customer.latestOrder.isPaid === false;
    if (String(customer.status || '').toLowerCase() !== 'active' || orderExpired || unpaid) {
      const billingRes = await consultPeerAgent({
        prisma, ispId, user, fromAgent: agent, targetIdentifier: 'billing',
        requestText: `Verify billing/subscription status for customer ${customer.fullName} (${customer.customerUniqueId}): status=${customer.status}, unpaid=${Boolean(unpaid)}, expired=${Boolean(orderExpired)}.`,
        provider
      }).catch(() => null);
      if (billingRes?.dialogue?.length) dialogue.push(...billingRes.dialogue);
      steps.push({ stage: 'BILLING_CHECK', status: 'COMPLETED', detail: billingRes?.response || 'Billing status verified.' });
    }

    // Stage 2: Run 4-Layer Deep NOC Verification (avoid NOC -> NOC self-consultation!)
    let nocResponseText = '';
    let deepReportData = null;
    const isAlreadyNoc = String(agent?.slug || '').toLowerCase() === 'noc';
    if (isAlreadyNoc) {
      const deepReport = await runDeepNocInvestigation({
        prisma, ispId, user, peerAgent: agent,
        requestText: `ONT ${primaryOnt?.serialNumber || ''} username: ${customer.username || ''} ${issueDescription}`
      }).catch(() => null);
      deepReportData = deepReport;
      if (deepReport) {
        nocResponseText = [
          deepReport.olt ? `OLT: ${deepReport.olt.name} (${deepReport.olt.status})` : 'OLT: not linked',
          deepReport.splitter ? `Splitter: ${deepReport.splitter.name} (${deepReport.splitter.status})` : 'Splitter: not linked',
          deepReport.ont ? `ONT: ${deepReport.ont.serialNumber} (${deepReport.ont.status}, IP ${deepReport.ont.ipAddress || 'N/A'})` : null,
          deepReport.connectedClients ? `Connected Clients: ${deepReport.connectedClients.total} (${deepReport.connectedClients.onlineCount ?? 0} online, ${deepReport.connectedClients.offlineCount ?? 0} offline)` : null,
          `RADIUS: ${deepReport.radius?.username || 'N/A'} (${deepReport.radius?.active ? 'Active' : 'Inactive'})`,
          deepReport.ontTr069PingTest ? `ONT TR-069 Ping (8.8.8.8): ${deepReport.ontTr069PingTest.state}` : null,
          deepReport.pingDiagnosis || null
        ].filter(Boolean).join(' | ');
      }
    } else {
      const nocRes = await consultPeerAgent({
        prisma,
        ispId,
        user,
        fromAgent: agent,
        targetIdentifier: 'noc',
        requestText: `Run full 4-layer NOC diagnostic (OLT, Splitter, ACS connected clients & WAN, ONT-side TR-069 ping to 8.8.8.8, and RADIUS) for customer ${customer.fullName} (username: ${customer.username || 'N/A'}, ONT serial: ${primaryOnt?.serialNumber || 'none'}) reporting: ${issueDescription}`,
        provider
      });
      if (nocRes?.dialogue?.length) dialogue.push(...nocRes.dialogue);
      nocResponseText = nocRes?.response || 'NOC diagnostics completed.';
    }
    steps.push({ stage: 'NOC_4LAYER_DIAGNOSTIC', status: 'COMPLETED', detail: nocResponseText || 'NOC diagnostics completed.' });

    // Stage 2B: ACS / CData Cohort Comparison + Live NBI & SSH Check whenever ONT is offline or ACS/CData mentioned
    const acsContextText = `${issueDescription} ${humanComments.map(c => c.content).join(' ')} ${primaryOnt?.manufacturer || ''}`;
    let acsInvestigation = null;
    if (String(primaryOnt?.status || '').toLowerCase() !== 'online' || /\b(acs|genieacs|cdata|cdtc|provision|server|ssh|config)\b/i.test(acsContextText)) {
      acsInvestigation = await investigateAcsAndOntCohort({
        prisma,
        ispId,
        serialNumber: primaryOnt?.serialNumber || null,
        vendorHint: primaryOnt?.manufacturer || 'CDTC',
        customer,
        commentText: acsContextText
      }).catch(() => null);
      if (acsInvestigation) {
        steps.push({
          stage: 'ACS_COHORT_AND_SSH_CHECK',
          status: 'COMPLETED',
          detail: acsInvestigation.summaryText
        });
      }
    }

    // Stage 3: Decide Autonomous Remediation — ALWAYS ask Manager/CEO AI (NEVER duplicate existing open approval!)
    const ontOnline = String(primaryOnt?.status || '').toLowerCase() === 'online';
    const rxRawVal = deepReportData?.genieacs?.rxPower ?? primaryOnt?.rxPower ?? null;
    const rxNumVal = rxRawVal !== null && rxRawVal !== undefined && Number.isFinite(Number(rxRawVal)) ? Number(rxRawVal) : null;
    const isWeakRxSignal = rxNumVal !== null && rxNumVal < 0 && rxNumVal <= -27.0;
    let rebootOutcome = null;
    let escalationTicket = null;
    let ticketApproval = null;
    let actionTaken = 'DIAGNOSED';
    const supervisorSlug = String(agent?.slug || '').toLowerCase() === 'ceo' ? 'manager' : 'ceo';

    if (primaryOnt?.serialNumber && ontOnline && allowRemoteReboot && !isWeakRxSignal) {
      const rebootTool = registry.getTool('rebootTr069Device');
      const rb = await rebootTool.execute({
        prisma, ispId, user, agent, provider,
        input: {
          serialNumber: primaryOnt.serialNumber,
          customerName: customer.fullName,
          customer,
          reason: `Customer (${customer.fullName}) reported "${issueDescription}". Account/RADIUS active and ONT online in ACS; executing remote TR-069 reboot to clear stale WAN/Wi-Fi/ARP state.`,
          approverAgent: supervisorSlug
        }
      });
      rebootOutcome = rb.data;
      if (Array.isArray(rb.data?.agentDialogue)) dialogue.push(...rb.data.agentDialogue);
      if (rb.data?.rebooted) {
        actionTaken = 'REMOTE_TR069_REBOOT_EXECUTED';
        steps.push({ stage: 'TR069_REMOTE_REBOOT', status: 'COMPLETED', detail: `Approved (#${rb.data.approvalId || 'OK'}) and rebooted ONT ${primaryOnt.serialNumber} via ACS (Task: ${rb.data.genieacsTaskId || 'queued'}).` });
      } else {
        escalationTicket = rb.data?.escalationTicket || null;
        actionTaken = escalationTicket?.id ? 'AUTONOMOUS_NOC_TICKET_ACTIVE' : 'REBOOT_FAILED';
        steps.push({ stage: 'TR069_REMOTE_REBOOT', status: 'FAILED', detail: `Remote reboot failed (${rb.data?.rebootError || 'unapproved'}).${escalationTicket?.ticketNumber ? ` Auto-created ticket ${escalationTicket.ticketNumber}.` : ''}` });
      }
    } else {
      const mentionsAcs = /\b(acs|genieacs|cdata|cdtc|provision|server|config|ssh)\b/i.test(acsContextText);
      const criticalReason = !primaryOnt
        ? 'No TR-069 ONT device is linked to this customer record.'
        : isWeakRxSignal
          ? `Weak optical RX power (${rxNumVal} dBm) detected on ONT ${primaryOnt.serialNumber} (IP ${primaryOnt.ipAddress || 'N/A'}) — fiber attenuation field inspection required.`
          : mentionsAcs
            ? `Customer ONT ${primaryOnt.serialNumber} (${primaryOnt.manufacturer || 'CPE'}) is offline in ACS while team flagged ACS/CData provisioning investigation.`
            : `Customer ONT ${primaryOnt.serialNumber} is currently ${primaryOnt.status || 'OFFLINE'} in ACS (IP ${primaryOnt.ipAddress || 'N/A'}) — autonomous NOC recovery & ticket tracking required.`;

      // Reuse recent Executive Approval if this customer already has an open ticket & approval
      const since7d = new Date(Date.now() - 7 * 86400000);
      const existingApproval = existingTicketRaw && prisma.aiAgentApproval?.findFirst
        ? await prisma.aiAgentApproval.findFirst({
            where: {
              ispId,
              createdAt: { gte: since7d },
              status: { in: ['APPROVED', 'PENDING'] },
              OR: [
                { reason: { contains: customer.fullName } },
                ...(primaryOnt?.serialNumber ? [{ reason: { contains: primaryOnt.serialNumber } }] : [])
              ]
            },
            orderBy: { id: 'desc' },
            select: { id: true, status: true, assignedTo: true }
          }).catch(() => null)
        : null;

      if (existingApproval) {
        const approverMeta = existingApproval.assignedTo
          ? await prisma.aiAgent.findUnique({ where: { id: existingApproval.assignedTo }, select: { name: true, slug: true } }).catch(() => null)
          : null;
        ticketApproval = {
          approvalId: existingApproval.id,
          reused: true,
          bossAgent: approverMeta || { name: 'CEO AI Agent', slug: supervisorSlug },
          directive: `Reusing existing Executive Approval #${existingApproval.id} for active ticket ${existingTicketRaw.ticketNumber}.`
        };
      } else {
        ticketApproval = await requestBossApproval({
          prisma,
          ispId,
          user,
          fromAgent: agent,
          toAgentSlug: supervisorSlug,
          actionTitle: `Create HIGH-priority NOC Ticket for ${customer.fullName} (${primaryOnt?.serialNumber || 'Offline ONT'})`,
          actionDetails: `${criticalReason} Live NOC check: ${nocResponseText}`,
          actionType: 'AUTONOMOUS_TICKET_CREATE',
          riskLevel: 'MEDIUM',
          provider
        });
        if (Array.isArray(ticketApproval?.dialogue)) dialogue.push(...ticketApproval.dialogue);
      }

      const shouldPostUpdate = !existingTicketRaw || hasUnansweredHumanComment;
      const tailoredNocUpdate = existingTicketRaw && hasUnansweredHumanComment && acsInvestigation
        ? `Acknowledged team comment by ${latestHumanComment.authorName}: "${latestHumanComment.content}".\n${acsInvestigation.summaryText}\nNOC telemetry: ${nocResponseText}`
        : `Approved by ${ticketApproval?.bossAgent?.name || 'CEO AI Agent'} (#${ticketApproval?.approvalId || 'Auto'}). NOC AI Agent investigated ${customer.fullName} (ONT ${primaryOnt?.serialNumber || 'unlinked'}): ${criticalReason}${acsInvestigation ? `\n${acsInvestigation.summaryText}` : ''} Live telemetry: ${nocResponseText}`;

      escalationTicket = await createAutoEscalationTicket({
        prisma,
        ispId,
        user,
        customer,
        serialNumber: primaryOnt?.serialNumber || null,
        title: isWeakRxSignal && ontOnline
          ? `Weak Optical Signal (${rxNumVal} dBm) — ${customer.fullName}${primaryOnt?.serialNumber ? ` (ONT ${primaryOnt.serialNumber})` : ''}`
          : `ONT / ACS Offline — ${customer.fullName}${primaryOnt?.serialNumber ? ` (ONT ${primaryOnt.serialNumber})` : ''}`,
        description: `Reported/Detected issue: ${issueDescription}\nExecutive Approval: #${ticketApproval?.approvalId || 'Auto'} (${ticketApproval?.bossAgent?.name || 'CEO AI Agent'})\nRoot cause: ${criticalReason}\nNOC Telemetry: ${nocResponseText}\nAutonomously created and assigned to NOC AI Agent for live remediation.`,
        priority: 'HIGH',
        nocUpdate: tailoredNocUpdate,
        skipComment: !shouldPostUpdate
      });
      actionTaken = existingTicketRaw ? (hasUnansweredHumanComment ? 'HUMAN_COMMENT_INVESTIGATED' : 'EXISTING_TICKET_REVIEWED') : 'AUTONOMOUS_NOC_TICKET_ACTIVE';
      steps.push({
        stage: 'EXECUTIVE_APPROVAL',
        status: 'COMPLETED',
        detail: ticketApproval?.reused
          ? `Reused existing approval #${ticketApproval.approvalId} (${ticketApproval.bossAgent?.name || 'CEO AI Agent'}) — avoided duplicate request.`
          : `${ticketApproval?.bossAgent?.name || 'CEO AI Agent'} approved ticket creation (#${ticketApproval?.approvalId || 'OK'}).`
      });
      steps.push({
        stage: 'AUTONOMOUS_NOC_TICKET',
        status: 'COMPLETED',
        detail: `${criticalReason}${escalationTicket?.ticketNumber ? ` Ticket ${escalationTicket.ticketNumber} (${escalationTicket.status}) assigned to NOC AI Agent${escalationTicket.nocTaskId ? ` (Task #${escalationTicket.nocTaskId})` : ''}${shouldPostUpdate ? ' with tailored live update posted.' : ' (all existing human comments already logged).'}` : ''}`
      });
    }

    return {
      operation: 'resolveCustomerIssue',
      performed: ['getCustomer', ...(isAlreadyNoc ? [] : ['consultAgent']), ...(acsInvestigation ? ['investigateAcsServer'] : []), ...(ticketApproval?.reused ? [] : ['requestAgentApproval']), ...(rebootOutcome ? ['rebootTr069Device'] : []), ...(escalationTicket?.id ? ['createTicket'] : [])],
      data: {
        found: true,
        customer,
        primaryOnt,
        actionTaken,
        nocSummary: nocResponseText || null,
        acsInvestigation,
        ticketComments: existingComments,
        humanComments,
        latestHumanComment,
        latestAiComment,
        ticketApproval: ticketApproval ? { approvalId: ticketApproval.approvalId, reused: Boolean(ticketApproval.reused), approver: ticketApproval.bossAgent?.name, directive: ticketApproval.directive } : null,
        rebootOutcome,
        escalationTicket,
        steps,
        agentDialogue: dialogue
      }
    };
  }
});

register({
  name: 'getAgentPerformance',
  displayName: 'AI Agents Performance Report',
  category: 'ANALYTICS',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 25000,
  async execute({ prisma, ispId, input = {} }) {
    const days = Math.max(1, Math.min(365, Number(input.days || 30) || 30));
    const since = new Date(Date.now() - days * 86400000);
    const filterSlug = String(input.agentSlug || '').trim().toLowerCase();

    const [agents, tasks, toolExecs, usages, approvals, conversations, activities] = await Promise.all([
      prisma.aiAgent.findMany({ where: { ispId }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] }),
      prisma.aiAgentTask.findMany({ where: { ispId, createdAt: { gte: since } }, select: { id: true, agentId: true, status: true, title: true, createdAt: true, completedAt: true } }),
      prisma.aiToolExecution.findMany({ where: { ispId, createdAt: { gte: since } }, select: { id: true, agentId: true, toolName: true, status: true, durationMs: true, createdAt: true } }),
      prisma.aiAgentUsage.findMany({ where: { ispId, createdAt: { gte: since } }, select: { agentId: true, totalTokens: true, durationMs: true, estimatedCost: true, createdAt: true } }),
      prisma.aiAgentApproval.findMany({ where: { ispId, createdAt: { gte: since } }, select: { agentId: true, status: true, createdAt: true } }),
      prisma.aiAgentConversation.findMany({ where: { ispId, updatedAt: { gte: since } }, select: { agentId: true, lastMessageAt: true } }),
      prisma.aiAgentActivityLog.findMany({ where: { ispId, createdAt: { gte: since } }, select: { agentId: true, eventType: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 500 })
    ]);

    const filteredAgents = filterSlug
      ? agents.filter(a => a.slug.toLowerCase().includes(filterSlug) || a.name.toLowerCase().includes(filterSlug) || String(a.department || '').toLowerCase().includes(filterSlug))
      : agents;

    const liveStates = getWorkforceSnapshot(ispId)?.agentStates || {};
    const fiveMinAgo = Date.now() - 5 * 60 * 1000;

    const rows = filteredAgents.map(a => {
      const aTasks = tasks.filter(t => t.agentId === a.id);
      const tasksCompleted = aTasks.filter(t => t.status === 'COMPLETED').length;
      const tasksFailed = aTasks.filter(t => ['FAILED', 'ERROR'].includes(t.status)).length;
      const tasksPending = aTasks.filter(t => ['PENDING', 'IN_PROGRESS', 'RUNNING', 'WAITING_APPROVAL', 'BLOCKED'].includes(t.status)).length;
      const taskSuccessRate = aTasks.length ? Math.round((tasksCompleted / aTasks.length) * 100) : null;

      const aTools = toolExecs.filter(e => e.agentId === a.id);
      const toolSucceeded = aTools.filter(e => ['COMPLETED', 'SUCCESS'].includes(String(e.status || '').toUpperCase())).length;
      const toolFailed = aTools.filter(e => ['FAILED', 'ERROR'].includes(String(e.status || '').toUpperCase())).length;
      const toolSuccessRate = aTools.length ? Math.round((toolSucceeded / aTools.length) * 100) : null;

      const aUsage = usages.filter(u => u.agentId === a.id);
      const totalTokens = aUsage.reduce((sum, u) => sum + Number(u.totalTokens || 0), 0);
      const durations = [...aTools.map(e => Number(e.durationMs || 0)), ...aUsage.map(u => Number(u.durationMs || 0))].filter(d => d > 0);
      const avgLatencyMs = durations.length ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0;

      const aApprovals = approvals.filter(ap => ap.agentId === a.id);
      const pendingApprovals = aApprovals.filter(ap => ap.status === 'PENDING').length;
      const aConvs = conversations.filter(c => c.agentId === a.id);
      const aActs = activities.filter(act => act.agentId === a.id);

      const timestamps = [
        ...aTasks.map(t => t.completedAt || t.createdAt),
        ...aTools.map(e => e.createdAt),
        ...aUsage.map(u => u.createdAt),
        ...aConvs.map(c => c.lastMessageAt),
        ...aActs.map(act => act.createdAt)
      ].filter(Boolean).map(d => new Date(d).getTime()).filter(Number.isFinite);
      const lastActiveAt = timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null;

      const totalActivity = aTasks.length + aTools.length + aConvs.length + aUsage.length;
      let health = 'IDLE';
      if (totalActivity > 0) {
        const failureRatio = (tasksFailed + toolFailed) / Math.max(1, aTasks.length + aTools.length);
        health = failureRatio >= 0.35 ? 'NEEDS_ATTENTION' : failureRatio > 0.15 ? 'GOOD' : 'EXCELLENT';
      }

      const live = liveStates[String(a.slug || a.name || '').toLowerCase()] || null;
      const liveActiveMs = live?.lastActiveAt ? new Date(live.lastActiveAt).getTime() : 0;
      const workState = a.status !== 'ACTIVE'
        ? 'PAUSED'
        : (tasksPending > 0 || (live && live.mood !== 'rest' && live.mood !== 'idle' && liveActiveMs >= fiveMinAgo))
          ? 'WORKING'
          : 'RESTING';

      return {
        agentId: a.id,
        name: a.name,
        slug: a.slug,
        department: a.department || 'General',
        role: a.role || 'Specialist',
        status: a.status,
        workState,
        currentAction: live?.currentAction || (workState === 'WORKING' ? 'Working' : workState === 'PAUSED' ? 'Paused' : 'Resting / On Standby'),
        conversations: aConvs.length,
        tasksTotal: aTasks.length,
        tasksCompleted,
        tasksFailed,
        tasksPending,
        taskSuccessRate,
        toolRuns: aTools.length,
        toolSucceeded,
        toolFailed,
        toolSuccessRate,
        avgLatencyMs,
        totalTokens,
        approvalsTotal: aApprovals.length,
        pendingApprovals,
        lastActiveAt,
        health
      };
    });

    const totalToolRuns = rows.reduce((s, r) => s + r.toolRuns, 0);
    const totalToolSucceeded = rows.reduce((s, r) => s + r.toolSucceeded, 0);
    const totalTasks = rows.reduce((s, r) => s + r.tasksTotal, 0);
    const completedTasks = rows.reduce((s, r) => s + r.tasksCompleted, 0);
    const failedTasks = rows.reduce((s, r) => s + r.tasksFailed, 0);
    const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
    const activeWithTraffic = rows.filter(r => (r.tasksTotal + r.toolRuns + r.conversations) > 0);
    const topPerformer = [...activeWithTraffic].sort((a, b) => (b.tasksCompleted + b.toolSucceeded) - (a.tasksCompleted + a.toolSucceeded))[0] || null;
    const needsAttention = rows.filter(r => r.health === 'NEEDS_ATTENTION' || r.pendingApprovals > 0).map(r => r.name);
    const restingAgents = rows.filter(r => r.workState !== 'WORKING').map(r => `${r.name} (${r.workState})`);

    return {
      operation: 'getAgentPerformance',
      performed: ['getAgentPerformance'],
      data: {
        summary: {
          lookbackDays: days,
          totalAgents: rows.length,
          activeAgents: rows.filter(r => r.status === 'ACTIVE').length,
          workingNow: rows.filter(r => r.workState === 'WORKING').length,
          restingNow: rows.filter(r => r.workState !== 'WORKING').length,
          restingAgents,
          agentsWithActivity: activeWithTraffic.length,
          totalTasks,
          completedTasks,
          failedTasks,
          totalToolRuns,
          overallToolSuccessRate: totalToolRuns ? Math.round((totalToolSucceeded / totalToolRuns) * 100) : 100,
          totalTokens,
          topPerformer: topPerformer ? `${topPerformer.name} (${topPerformer.toolSucceeded} tool runs, ${topPerformer.tasksCompleted} tasks completed)` : 'None yet',
          needsAttention
        },
        agents: rows
      }
    };
  }
});

register({
  name: 'consultAgent',
  displayName: 'Consult Workspace Agent',
  category: 'COLLABORATION',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, user, agent, provider, conversationId = null, secureArguments = null, input = {} }) {
    const res = await consultPeerAgent({
      prisma,
      ispId,
      user,
      fromAgent: agent,
      targetIdentifier: input.targetAgent || input.agentSlug || 'manager',
      requestText: input.request || input.question || 'Please assist with this request.',
      provider,
      conversationId,
      secureArguments,
      toolRegistry: registry,
      executeOperationFn: getExecuteOperation(),
      formatResponseFn: formatAiOperationResponse
    });
    return {
      operation: 'consultAgent',
      performed: ['consultAgent'],
      data: {
        ok: res.ok,
        peerAgent: res.peerAgent,
        response: res.response,
        nestedOperation: res.operation || null,
        toolRuns: res.toolRuns || [],
        agentDialogue: res.dialogue || []
      },
      error: res.error || null
    };
  }
});

register({
  name: 'requestAgentApproval',
  displayName: 'Request Agent Permission',
  category: 'COLLABORATION',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 25000,
  async execute({ prisma, ispId, user, agent, provider, input = {} }) {
    const res = await requestBossApproval({
      prisma,
      ispId,
      user,
      fromAgent: agent,
      toAgentSlug: input.approverAgent || input.bossAgent || null,
      actionTitle: input.actionTitle || input.title || 'Workspace action approval',
      actionDetails: input.actionDetails || input.details || '',
      actionType: 'WORKSPACE_AGENT_APPROVAL',
      riskLevel: 'MEDIUM',
      provider
    });
    return {
      operation: 'requestAgentApproval',
      performed: ['requestAgentApproval'],
      data: {
        approved: res.approved,
        approvalId: res.approvalId,
        approverAgent: res.bossAgent,
        directive: res.directive,
        agentDialogue: res.dialogue || []
      }
    };
  }
});

register({
  name: 'delegateToAgent',
  displayName: 'Delegate Task to Workspace Agent',
  category: 'COLLABORATION',
  riskLevel: 'MEDIUM',
  requiresApproval: false,
  timeoutMs: 45000,
  async execute({ prisma, ispId, user, agent, provider, input = {} }) {
    const res = await delegateWorkToAgent({
      prisma,
      ispId,
      user,
      fromAgent: agent,
      targetIdentifier: input.targetAgent || input.agentSlug || 'manager',
      title: input.title || input.instructions || 'Delegated task',
      instructions: input.instructions || input.title || '',
      priority: input.priority || 'HIGH',
      executeNow: input.executeNow !== false,
      executeRoleTaskFn: executeRoleTask,
      requireApproverSlug: input.approverAgent || null,
      provider
    });
    return {
      operation: 'delegateToAgent',
      performed: ['delegateToAgent'],
      data: {
        ok: res.ok,
        taskId: res.taskId || null,
        approvalId: res.approvalId || null,
        targetAgent: res.targetAgent,
        status: res.status || 'PENDING',
        summary: res.result?.summary || null,
        steps: res.result?.steps || [],
        rawOutput: res.result?.rawOutput || null,
        artifacts: res.result?.artifacts || null,
        agentDialogue: res.dialogue || []
      },
      error: res.error || null
    };
  }
});

register({
  name: 'inspectFiberSplitterHierarchy',
  displayName: 'Inspect Fiber Master -> Splitter -> Subscribers & Map Location',
  category: 'OPERATIONS',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 20000,
  async execute({ prisma, ispId, input = {}, message = '' }) {
    const data = await inspectFiberSplitterHierarchy({
      prisma,
      ispId,
      query: input.query || input.splitterId || message || '',
      region: input.region || ''
    });
    return { operation: 'inspectFiberSplitterHierarchy', performed: ['inspectFiberSplitterHierarchy'], data };
  }
});

register({
  name: 'getMyIncomingCalls',
  displayName: 'Check Virtual Agent Incoming / Transferred / Trunk Calls',
  category: 'VOIP',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 10000,
  async execute({ prisma, ispId, agent, input = {} }) {
    const data = await getAgentIncomingCalls({
      prisma,
      ispId,
      agentId: agent.id,
      limit: input.limit || 25
    });
    return { operation: 'getMyIncomingCalls', performed: ['getMyIncomingCalls'], data };
  }
});

register({
  name: 'callVirtualAgent',
  displayName: 'Call Another Virtual AI Agent (Ext / Name)',
  category: 'VOIP',
  riskLevel: 'LOW',
  requiresApproval: false,
  timeoutMs: 30000,
  async execute({ prisma, ispId, agent, input = {} }) {
    const data = await callVirtualAgentService({
      prisma,
      ispId,
      callerAgent: agent,
      callerNumber: agent.voipExtension || agent.slug,
      callerName: agent.name,
      targetQuery: input.targetAgent || input.extension || input.target || '',
      topic: input.topic || input.message || 'Field/operational coordination',
      direction: 'agent_to_agent',
      callerType: 'AI_AGENT'
    });
    return { operation: 'callVirtualAgent', performed: ['callVirtualAgent'], data };
  }
});

module.exports = { ExecutableToolRegistry,ToolExecutionError,registry,registerTool:definition=>registry.registerTool(definition),mask };

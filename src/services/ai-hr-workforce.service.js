const { registry } = require('./ai-tool.registry');
const { emitWorkforceEvent, getWorkforceSnapshot } = require('./ai-workforce-events.service');

const JUNIOR_NOC_TOOLS = [
  'getNetworkAlarms',
  'getDeviceHealth',
  'getDevice',
  'getOLTStatus',
  'getONTStatus',
  'getTR069DeviceStatus',
  'getRadiusSession',
  'getSplitterDetails',
  'getNasSummary',
  'runDiagnostic',
  'runSshCommand',
  'runTelnetCommand',
  'runPlaywrightBrowser',
  'inspectFirewall',
  'inspectVirtualization',
  'manageInfrastructureDevices',
  'checkDeviceConnectivity',
  'investigateAcsServer',
  'getTicket',
  'createTicket',
  'consultAgent',
  'requestAgentApproval',
  'delegateToAgent'
];

const DEPARTMENT_TEMPLATES = {
  TECHNICAL: {
    group: 'Technical & NOC',
    defaultDepartment: 'Network Operations',
    tools: JUNIOR_NOC_TOOLS,
    modules: ['Network', 'OSS', 'NOC', 'Devices', 'OLT', 'ONT', 'Monitoring', 'Tickets', 'Automation']
  },
  SALES: {
    group: 'Sales & Marketing',
    defaultDepartment: 'Sales',
    tools: ['searchCustomers', 'getLeadSummary', 'getCustomerServices', 'createAutomationTask', 'createTicket', 'consultAgent', 'requestAgentApproval', 'delegateToAgent'],
    modules: ['CRM', 'Leads', 'Customers', 'Products', 'Quotations', 'Orders', 'Reports']
  },
  MARKETING: {
    group: 'Sales & Marketing',
    defaultDepartment: 'Marketing',
    tools: ['searchCustomers', 'getLeadSummary', 'getCustomerSummary', 'sendMarketingCampaign', 'runPlaywrightBrowser', 'createAutomationTask', 'consultAgent', 'requestAgentApproval', 'delegateToAgent'],
    modules: ['Marketing', 'Campaigns', 'SMS', 'Leads', 'Customers', 'Reports']
  },
  REPORTING: {
    group: 'Executive, HR & Reporting',
    defaultDepartment: 'Reporting & Analytics',
    tools: ['getAgentPerformance', 'getRevenueSummary', 'getCollectionSummary', 'getChurnSummary', 'getNetworkAvailability', 'getSupportPerformance', 'getCustomerSummary', 'getTicketSummary', 'getWorkforceDirectory', 'sendEmail', 'consultAgent', 'requestAgentApproval'],
    modules: ['Reports', 'Analytics', 'Finance', 'Network', 'Support', 'Sales']
  },
  HR: {
    group: 'Executive, HR & Reporting',
    defaultDepartment: 'Human Resources',
    tools: ['getAgentPerformance', 'getWorkforceDirectory', 'hireAiAgent', 'requestNewAgentHire', 'consultAgent', 'requestAgentApproval', 'delegateToAgent'],
    modules: ['AI Agents', 'HR Management', 'Reports', 'Tasks', 'Approvals']
  },
  SUPPORT: {
    group: 'Support & CX',
    defaultDepartment: 'Customer Support',
    tools: ['getCustomer', 'searchCustomers', 'getTicket', 'getTicketSummary', 'createTicket', 'escalateTicket', 'getONTStatus', 'getRadiusSession', 'consultAgent', 'requestAgentApproval', 'delegateToAgent'],
    modules: ['CRM', 'Customers', 'Support', 'Tickets', 'Knowledge Base']
  },
  FINANCE: {
    group: 'Finance & Billing',
    defaultDepartment: 'Billing & Finance',
    tools: ['getInvoice', 'getInvoiceSummary', 'listInvoices', 'getCustomerBalance', 'getRevenueSummary', 'getCollectionSummary', 'consultAgent', 'requestAgentApproval'],
    modules: ['Billing', 'Invoices', 'Finance', 'Payments', 'Collections', 'Reports']
  }
};

function classifyAgentOrg(agent = {}) {
  const slug = String(agent.slug || '').toLowerCase();
  const role = String(agent.role || '').toLowerCase();
  const dept = String(agent.department || '').toLowerCase();
  const combined = `${slug} ${role} ${dept} ${agent.name || ''}`;

  let workgroup = 'Technical & NOC';
  if (['ceo', 'manager', 'hr'].includes(slug) || /\b(chief\s+executive|\bceo\b|orchestrator|human\s*resources|\bhr\b|people|reporting|analytics)\b/i.test(combined)) {
    workgroup = 'Executive, HR & Reporting';
  } else if (['noc', 'hardware-automation', 'provisioning', 'field-operations'].includes(slug) || /\b(noc|network|firewall|ssh|telnet|olt|ont|infra|server|vps|virtualization|technical|field)\b/i.test(combined)) {
    workgroup = 'Technical & NOC';
  } else if (['support', 'chat', 'voice', 'retention'].includes(slug) || /\b(support|cx|chat|voice|retention|customer\s+success)\b/i.test(combined)) {
    workgroup = 'Support & CX';
  } else if (['sales', 'marketing', 'inventory'].includes(slug) || /\b(sales|marketing|growth|campaign|lead|inventory|warehouse|stock)\b/i.test(combined)) {
    workgroup = 'Sales & Marketing';
  } else if (['billing', 'finance', 'collections'].includes(slug) || /\b(billing|finance|collection|invoice|revenue)\b/i.test(combined)) {
    workgroup = 'Finance & Billing';
  }

  let tier = 'SPECIALIST';
  if (slug === 'ceo') tier = 'EXECUTIVE';
  else if (slug === 'manager' || slug === 'hr') tier = 'DIRECTOR';
  else if (/\bjunior|jr\.?|trainee|assistant|associate\b/i.test(combined)) tier = 'JUNIOR';
  else if (/\bsenior|sr\.?|lead|principal|head\b/i.test(combined) || ['noc', 'support', 'sales', 'marketing', 'billing', 'finance'].includes(slug)) tier = 'SENIOR';

  let reportsToSlug = 'ceo';
  const matchReport = String(agent.instructions || '').match(/Reports\s+to:\s*([a-z0-9-]+)/i);
  if (matchReport) reportsToSlug = matchReport[1].toLowerCase();
  else if (slug === 'ceo') reportsToSlug = null;
  else if (slug === 'manager' || slug === 'hr') reportsToSlug = 'ceo';
  else if (tier === 'JUNIOR' && workgroup === 'Technical & NOC') reportsToSlug = 'noc';
  else if (tier === 'JUNIOR' && workgroup === 'Sales & Marketing') reportsToSlug = /marketing/i.test(combined) ? 'marketing' : 'sales';
  else if (tier === 'JUNIOR' && workgroup === 'Support & CX') reportsToSlug = 'support';
  else if (tier === 'JUNIOR' && workgroup === 'Finance & Billing') reportsToSlug = 'billing';
  else reportsToSlug = 'manager';

  return { workgroup, tier, reportsToSlug };
}

function templateForDepartment(department = '', role = '') {
  const txt = `${department} ${role}`.toLowerCase();
  if (/hr|human\s*resource|people/i.test(txt)) return DEPARTMENT_TEMPLATES.HR;
  if (/report|analytic|bi|audit/i.test(txt)) return DEPARTMENT_TEMPLATES.REPORTING;
  if (/market|campaign|growth|seo|social/i.test(txt)) return DEPARTMENT_TEMPLATES.MARKETING;
  if (/sales|lead|deal|crm|sdr/i.test(txt)) return DEPARTMENT_TEMPLATES.SALES;
  if (/bill|financ|account|collect/i.test(txt)) return DEPARTMENT_TEMPLATES.FINANCE;
  if (/support|cx|chat|voice|ticket/i.test(txt)) return DEPARTMENT_TEMPLATES.SUPPORT;
  return DEPARTMENT_TEMPLATES.TECHNICAL;
}

async function getHrOrgSnapshot(prisma, ispId) {
  const [agents, tools, tasks, approvals] = await Promise.all([
    prisma.aiAgent.findMany({ where: { ispId }, orderBy: [{ isDefault: 'desc' }, { id: 'asc' }] }),
    prisma.aiAgentTool.findMany({ where: { agent: { ispId }, enabled: true }, select: { agentId: true, toolKey: true } }).catch(() => []),
    prisma.aiAgentTask.findMany({ where: { ispId }, select: { id: true, agentId: true, status: true, title: true, createdAt: true }, orderBy: { id: 'desc' }, take: 200 }).catch(() => []),
    prisma.aiAgentApproval.findMany({ where: { ispId }, select: { id: true, agentId: true, approvalType: true, status: true, reason: true, createdAt: true }, orderBy: { id: 'desc' }, take: 50 }).catch(() => [])
  ]);

  const toolsByAgent = new Map();
  for (const t of tools) {
    if (!toolsByAgent.has(t.agentId)) toolsByAgent.set(t.agentId, []);
    toolsByAgent.get(t.agentId).push(t.toolKey);
  }
  const tasksByAgent = new Map();
  for (const tk of tasks) {
    if (!tasksByAgent.has(tk.agentId)) tasksByAgent.set(tk.agentId, { total: 0, active: 0, completed: 0 });
    const entry = tasksByAgent.get(tk.agentId);
    entry.total += 1;
    if (['PENDING', 'IN_PROGRESS', 'ANALYZING', 'OPEN'].includes(tk.status)) entry.active += 1;
    if (tk.status === 'COMPLETED') entry.completed += 1;
  }

  const liveSnapshot = getWorkforceSnapshot(ispId);
  const liveStates = liveSnapshot?.agentStates || {};
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;

  const enrichedAgents = agents.map(a => {
    const org = classifyAgentOrg(a);
    const taskStats = tasksByAgent.get(a.id) || { total: 0, active: 0, completed: 0 };
    const toolKeys = toolsByAgent.get(a.id) || [];
    const live = liveStates[String(a.slug || a.name || '').toLowerCase()] || null;
    const liveMood = live?.mood || null;
    const lastActiveMs = live?.lastActiveAt ? new Date(live.lastActiveAt).getTime() : 0;
    let workState = 'RESTING';
    if (a.status !== 'ACTIVE') {
      workState = 'PAUSED';
    } else if (taskStats.active > 0 || (liveMood && liveMood !== 'rest' && liveMood !== 'idle' && lastActiveMs >= fiveMinAgo)) {
      workState = 'WORKING';
    }
    return {
      id: a.id,
      name: a.name,
      slug: a.slug,
      role: a.role,
      department: a.department,
      status: a.status,
      workState,
      liveMood: a.status !== 'ACTIVE' ? 'rest' : (liveMood || (taskStats.active > 0 ? 'working' : 'rest')),
      currentAction: live?.currentAction || (workState === 'WORKING' ? 'Executing active tasks' : a.status !== 'ACTIVE' ? 'Paused / Off-duty (Rest Position)' : 'On standby / Rest position'),
      lastActiveAt: live?.lastActiveAt || null,
      isDefault: a.isDefault,
      workgroup: org.workgroup,
      tier: org.tier,
      reportsToSlug: org.reportsToSlug,
      tools: toolKeys,
      toolCount: toolKeys.length,
      tasks: taskStats
    };
  });

  const byWorkgroup = {};
  for (const a of enrichedAgents) {
    if (!byWorkgroup[a.workgroup]) byWorkgroup[a.workgroup] = { workgroup: a.workgroup, total: 0, active: 0, working: 0, resting: 0, juniors: 0, seniors: 0, agents: [] };
    byWorkgroup[a.workgroup].total += 1;
    if (a.status === 'ACTIVE') byWorkgroup[a.workgroup].active += 1;
    if (a.workState === 'WORKING') byWorkgroup[a.workgroup].working += 1;
    else byWorkgroup[a.workgroup].resting += 1;
    if (a.tier === 'JUNIOR') byWorkgroup[a.workgroup].juniors += 1;
    if (['SENIOR', 'EXECUTIVE', 'DIRECTOR'].includes(a.tier)) byWorkgroup[a.workgroup].seniors += 1;
    byWorkgroup[a.workgroup].agents.push(a);
  }

  const workingAgents = enrichedAgents.filter(a => a.workState === 'WORKING');
  const restingAgents = enrichedAgents.filter(a => a.workState !== 'WORKING');

  return {
    totalAgents: enrichedAgents.length,
    activeAgents: enrichedAgents.filter(a => a.status === 'ACTIVE').length,
    workingCount: workingAgents.length,
    restingCount: restingAgents.length,
    pausedCount: enrichedAgents.filter(a => a.workState === 'PAUSED').length,
    restingAgents: restingAgents.map(a => ({ name: a.name, slug: a.slug, department: a.department, workState: a.workState, reason: a.currentAction })),
    juniorAgents: enrichedAgents.filter(a => a.tier === 'JUNIOR').length,
    recentApprovals: approvals.slice(0, 12),
    departments: Object.values(byWorkgroup),
    agents: enrichedAgents
  };
}

async function hireAiAgentViaCeo({
  prisma,
  ispId,
  user,
  name,
  role,
  department,
  tier = 'JUNIOR',
  reportsToSlug = 'noc',
  requestedBySlug = 'noc',
  reason = '',
  tools = [],
  instructions = ''
}) {
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) throw new Error('New AI agent name is required.');
  const baseSlug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || `agent-${Date.now()}`;
  const tpl = templateForDepartment(department, role);
  const normalizedTier = String(tier || 'JUNIOR').toUpperCase();
  const resolvedDept = String(department || tpl.defaultDepartment).trim().slice(0, 120);
  const resolvedRole = String(role || `${normalizedTier === 'JUNIOR' ? 'Junior ' : ''}${resolvedDept} Specialist`).trim().slice(0, 140);

  const [ceoAgent, hrAgent, requesterAgent] = await Promise.all([
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'ceo' }, select: { id: true, name: true, slug: true, avatar: true, department: true } }),
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'hr' }, select: { id: true, name: true, slug: true, avatar: true, department: true } }),
    prisma.aiAgent.findFirst({ where: { ispId, slug: String(requestedBySlug || 'noc').toLowerCase() }, select: { id: true, name: true, slug: true, avatar: true, department: true } })
  ]);

  const existingSame = await prisma.aiAgent.findFirst({ where: { ispId, slug: baseSlug } });
  const slug = existingSame ? `${baseSlug}-${Date.now().toString().slice(-4)}` : baseSlug;

  // Step 1: Requester asks CEO AI for hiring approval (visible animation on floor!)
  if (requesterAgent && ceoAgent && requesterAgent.id !== ceoAgent.id) {
    emitWorkforceEvent(ispId, {
      type: 'agent_communicating',
      action: 'HIRE_REQUEST',
      toolName: 'requestNewAgentHire',
      fromAgent: requesterAgent,
      toAgent: ceoAgent,
      target: cleanName,
      summary: `${requesterAgent.name} asking CEO AI to assign ${normalizedTier} agent "${cleanName}" (${resolvedRole})${reason ? ` — ${reason.slice(0, 90)}` : ''}`,
      status: 'WORKING'
    }, user?.id);
  }

  // Step 2: Record executive approval by CEO AI Agent
  const approval = ceoAgent && prisma.aiAgentApproval?.create
    ? await prisma.aiAgentApproval.create({
        data: {
          ispId,
          agentId: requesterAgent?.id || ceoAgent.id,
          requestedBy: user?.id || 1,
          assignedTo: ceoAgent.id,
          approvalType: 'AGENT_HIRE',
          status: 'APPROVED',
          reason: `CEO AI approved hiring ${normalizedTier} agent "${cleanName}" (${resolvedRole} in ${resolvedDept}, reports to ${reportsToSlug}). ${reason}`.slice(0, 1000),
          approvedAt: new Date()
        },
        select: { id: true, status: true }
      }).catch(() => null)
    : null;

  const toolSet = [...new Set([
    ...(Array.isArray(tools) && tools.length ? tools : tpl.tools),
    'consultAgent',
    'requestAgentApproval',
    'delegateToAgent'
  ])].filter(k => registry[k]);

  const fullInstructions = [
    `Seniority Tier: ${normalizedTier}.`,
    `Reports to: ${reportsToSlug}.`,
    `Department: ${resolvedDept}.`,
    instructions ? String(instructions).trim() : '',
    normalizedTier === 'JUNIOR'
      ? `Execute diagnostic, verification, SSH/Telnet/Playwright checks, reporting, and ticket updates inside ${resolvedDept}; escalate destructive or high-risk changes to ${reportsToSlug} or CEO AI.`
      : `Lead autonomous operations, coordinate Junior agents, and report KPIs to CEO AI.`
  ].filter(Boolean).join(' ');

  const created = await prisma.$transaction(async tx => {
    const newAgent = await tx.aiAgent.create({
      data: {
        ispId,
        name: cleanName,
        slug,
        role: resolvedRole,
        department: resolvedDept,
        description: reason ? `${resolvedRole} hired via HR/CEO workflow: ${reason.slice(0, 300)}` : `${resolvedRole} (${normalizedTier}) in ${resolvedDept}, reporting to ${reportsToSlug}.`,
        instructions: fullInstructions.slice(0, 4000),
        systemPrompt: `You are ${cleanName}, a ${normalizedTier} ${resolvedRole} in ${resolvedDept}. ${fullInstructions} Never fabricate device outputs, IPs, or records.`,
        status: 'ACTIVE',
        isPublished: true,
        isDefault: false,
        createdBy: user?.id || 1
      }
    });

    await tx.aiAgentPermission.createMany({
      data: tpl.modules.map(module => ({
        agentId: newAgent.id,
        module,
        canRead: true,
        canExecute: normalizedTier !== 'JUNIOR'
      }))
    });

    await tx.aiAgentTool.createMany({
      data: toolSet.map(key => ({
        agentId: newAgent.id,
        toolKey: key,
        toolName: registry[key].name,
        description: registry[key].description,
        requiresApproval: Boolean(registry[key].requiresApproval),
        riskLevel: registry[key].riskLevel || 'LOW',
        enabled: true
      }))
    });

    await tx.aiAgentActivityLog.create({
      data: {
        ispId,
        agentId: newAgent.id,
        userId: user?.id || 1,
        eventType: 'AGENT_HIRED',
        description: `CEO AI & HR onboarded ${newAgent.name} (${normalizedTier} ${resolvedRole}) reporting to ${reportsToSlug}`,
        metadata: { tier: normalizedTier, reportsToSlug, requestedBySlug, approvalId: approval?.id || null, tools: toolSet }
      }
    }).catch(() => {});

    return newAgent;
  });

  // Step 3: Emit live Workforce onboarding event so the new agent spawns and walks into the office room!
  const supervisor = requesterAgent || ceoAgent || { name: 'CEO AI Agent', slug: 'ceo' };
  emitWorkforceEvent(ispId, {
    type: 'agent_hired',
    action: 'AGENT_ONBOARDED',
    toolName: 'hireAiAgent',
    fromAgent: ceoAgent || hrAgent || supervisor,
    toAgent: { id: created.id, name: created.name, slug: created.slug, role: created.role, department: created.department },
    target: `${resolvedDept} (${normalizedTier})`,
    summary: `CEO AI onboarded new ${normalizedTier} agent "${created.name}" -> assigned to ${resolvedDept} reporting to ${reportsToSlug} (${toolSet.length} tools enabled)`,
    status: 'COMPLETED'
  }, user?.id);

  return {
    hired: true,
    approvalId: approval?.id || null,
    agent: {
      ...created,
      tier: normalizedTier,
      reportsToSlug,
      tools: toolSet,
      workgroup: classifyAgentOrg(created).workgroup
    }
  };
}

const lastAutoStaffEvalByIsp = new Map();
const AUTO_STAFF_COOLDOWN_MS = 10 * 60 * 1000;

async function evaluateAutonomousCeoStaffing(prisma, ispId, telemetry = {}) {
  const key = Number(ispId || 1);
  const now = Date.now();
  if (now - (lastAutoStaffEvalByIsp.get(key) || 0) < AUTO_STAFF_COOLDOWN_MS) {
    return { evaluated: false, reason: 'cooldown' };
  }
  lastAutoStaffEvalByIsp.set(key, now);

  try {
    const existingAgents = await prisma.aiAgent.findMany({
      where: { ispId: key },
      select: { id: true, slug: true, name: true, role: true, department: true, instructions: true, status: true }
    }).catch(() => []);
    if (!existingAgents.length) return { evaluated: false, reason: 'no_agents' };

    const enriched = existingAgents.map(a => ({ ...a, ...classifyAgentOrg(a) }));
    const technicalJuniors = enriched.filter(a => a.workgroup === 'Technical & NOC' && a.tier === 'JUNIOR');
    const reportingSpecialists = enriched.filter(a => /report|analytic/i.test(`${a.slug} ${a.role} ${a.department}`));

    const hired = [];
    // Rule 1: High NOC workload / offline devices / open AI tickets -> NOC Senior asks CEO AI, CEO autonomously creates Junior NOC specialist
    const nocBacklog = Number(telemetry.offlineDevices || 0) >= 4 || Number(telemetry.openTickets || 0) >= 2 || Number(telemetry.pendingTasks || 0) >= 3;
    if (nocBacklog && technicalJuniors.length === 0) {
      const res = await hireAiAgentViaCeo({
        prisma,
        ispId: key,
        user: { id: 1 },
        name: 'Junior NOC Infra Specialist',
        role: 'Junior Virtual NOC Firewall, Switch & Server Engineer',
        department: 'Network Operations',
        tier: 'JUNIOR',
        reportsToSlug: 'noc',
        requestedBySlug: 'noc',
        reason: `Autonomous CEO staffing decision: ${telemetry.offlineDevices || 0} offline infra devices, ${telemetry.openTickets || 0} open tickets, ${telemetry.pendingTasks || 0} active tasks require dedicated Junior NOC support.`
      }).catch(() => null);
      if (res?.hired) hired.push(res.agent);
    }

    // Rule 2: Active subscriber & revenue base with open tickets -> CEO autonomously assigns Executive Reporting Analyst if missing
    if (!hired.length && Number(telemetry.totalCustomers || 0) >= 10 && Number(telemetry.openTickets || 0) >= 1 && reportingSpecialists.length === 0) {
      const res = await hireAiAgentViaCeo({
        prisma,
        ispId: key,
        user: { id: 1 },
        name: 'Executive Reporting Analyst AI',
        role: 'Virtual Business Intelligence & Reporting Analyst',
        department: 'Reporting & Analytics',
        tier: 'SPECIALIST',
        reportsToSlug: 'ceo',
        requestedBySlug: 'hr',
        reason: `Autonomous CEO staffing decision: dedicated reporting across Technical, Sales, Marketing & Billing (${telemetry.totalCustomers || 0} subscribers).`
      }).catch(() => null);
      if (res?.hired) hired.push(res.agent);
    }

    return { evaluated: true, hiredCount: hired.length, hired };
  } catch (err) {
    return { evaluated: false, error: err?.message || 'Autonomous staffing evaluation failed' };
  }
}

module.exports = {
  JUNIOR_NOC_TOOLS,
  DEPARTMENT_TEMPLATES,
  classifyAgentOrg,
  getHrOrgSnapshot,
  hireAiAgentViaCeo,
  evaluateAutonomousCeoStaffing
};

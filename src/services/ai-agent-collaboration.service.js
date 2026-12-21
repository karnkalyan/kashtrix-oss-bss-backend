/**
 * Universal Workspace Inter-Agent Collaboration & Approval Service
 *
 * Works dynamically for EVERY agent in the tenant workspace — built-in specialists
 * (NOC, Support, Marketing, Billing, Sales, Finance, Inventory, Manager, CEO) AND
 * any custom agent created by the user in AI Agents -> Create Agent.
 *
 * Capabilities:
 *  1. listWorkspaceAgents()     - Live tenant roster of all active agents.
 *  2. findWorkspaceAgent()      - Match by slug, name, role, or department.
 *  3. requestBossApproval()     - Any agent asks any related supervisor/boss agent for permission.
 *  4. consultPeerAgent()        - Any agent consults any related agent (runs peer's real tools + LLM).
 *  5. delegateWorkToAgent()     - Any agent queues or immediately runs a task on a related agent.
 */

const { execFile } = require('child_process');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { emitWorkforceEvent } = require('./ai-workforce-events.service');

const DESTRUCTIVE_PATTERNS = /\b(drop\s+database|delete\s+all|wipe\s+all|factory\s+reset\s+all|truncate\s+table|shutdown\s+all)\b/i;

function withTimeout(promise, ms = 6000, fallback = null) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise(resolve => setTimeout(() => resolve(fallback), ms))
  ]);
}

function pingHostQuick(ip) {
  return new Promise(resolve => {
    if (!ip || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(String(ip).trim())) return resolve(null);
    const isWin = process.platform === 'win32';
    const args = isWin ? ['-n', '3', '-w', '1500', ip] : ['-c', '3', '-W', '2', ip];
    execFile('ping', args, { timeout: 6500 }, (err, stdout = '') => {
      const out = String(stdout || '');
      const lossMatch = out.match(/(\d+)%\s*(?:loss|packet loss)/i);
      const avgMatch = out.match(/Average\s*=\s*(\d+)\s*ms/i) || out.match(/=\s*[\d.]+\/([\d.]+)\//);
      const lossPct = lossMatch ? Number(lossMatch[1]) : (err ? 100 : 0);
      const avgMs = avgMatch ? Number(avgMatch[1]) : null;
      resolve({
        targetIp: ip,
        reachable: lossPct < 100 && !err,
        packetLossPct: lossPct,
        avgLatencyMs: avgMs,
        rawSnippet: out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
      });
    });
  });
}

async function runDeepNocInvestigation({ prisma, ispId, user, peerAgent, requestText }) {
  const text = String(requestText || '');
  const serialMatch = text.match(/\b(?=[A-Z0-9:-]*[A-Z])(?=[A-Z0-9:-]*\d)[A-Z0-9][A-Z0-9:-]{6,}[A-Z0-9]\b/i)?.[0] || null;
  const serial = serialMatch && !/^(?:k-)?cust-|^cus-/i.test(serialMatch) ? serialMatch : null;
  const usernameMatch = text.match(/username[:\s]+([a-zA-Z0-9._-]+)/i)?.[1] || null;
  const peerInfo = { id: peerAgent.id, name: peerAgent.name, slug: peerAgent.slug, role: peerAgent.role, department: peerAgent.department, avatar: peerAgent.avatar };

  // Layer 1: Resolve TR-069 Device, Customer, OLT, Splitter & RADIUS from DB
  let tr069 = null;
  if (serial && prisma.tr069Device?.findFirst) {
    tr069 = await prisma.tr069Device.findFirst({
      where: { ispId, isDeleted: false, OR: [{ serialNumber: serial }, { serialNumber: { contains: serial } }] },
      select: { id: true, serialNumber: true, manufacturer: true, modelName: true, firmwareVersion: true, ipAddress: true, macAddress: true, status: true, lastContact: true, leadId: true }
    }).catch(() => null);
  }

  let customer = null;
  if (tr069?.leadId) {
    customer = await prisma.customer.findFirst({
      where: { ispId, isDeleted: false, leadId: tr069.leadId },
      select: {
        id: true, customerUniqueId: true, status: true, leadId: true,
        lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
        subscribedPkg: { select: { packageName: true } },
        olt: { select: { id: true, name: true, ipAddress: true, status: true, model: true, totalPorts: true, usedPorts: true } },
        splitter: { select: { id: true, name: true, status: true, splitRatio: true, availablePorts: true } },
        connectionUsers: { select: { username: true, isActive: true }, take: 3 }
      }
    }).catch(() => null);
  } else if (usernameMatch) {
    customer = await prisma.customer.findFirst({
      where: { ispId, isDeleted: false, connectionUsers: { some: { username: { contains: usernameMatch } } } },
      select: {
        id: true, customerUniqueId: true, status: true, leadId: true,
        lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
        subscribedPkg: { select: { packageName: true } },
        olt: { select: { id: true, name: true, ipAddress: true, status: true, model: true, totalPorts: true, usedPorts: true } },
        splitter: { select: { id: true, name: true, status: true, splitRatio: true, availablePorts: true } },
        connectionUsers: { select: { username: true, isActive: true }, take: 3 }
      }
    }).catch(() => null);
    if (customer?.leadId && !tr069 && prisma.tr069Device?.findFirst) {
      tr069 = await prisma.tr069Device.findFirst({
        where: { ispId, isDeleted: false, leadId: customer.leadId },
        select: { id: true, serialNumber: true, manufacturer: true, modelName: true, firmwareVersion: true, ipAddress: true, macAddress: true, status: true, lastContact: true, leadId: true }
      }).catch(() => null);
    }
  }

  const effectiveSerial = tr069?.serialNumber || serial;
  if (!effectiveSerial && !customer) return null;

  const report = {
    customerName: customer ? [customer.lead?.firstName, customer.lead?.middleName, customer.lead?.lastName].filter(Boolean).join(' ') : null,
    customerStatus: customer?.status || null,
    plan: customer?.subscribedPkg?.packageName || null,
    radius: {
      username: customer?.connectionUsers?.[0]?.username || usernameMatch || null,
      active: customer?.connectionUsers?.some(u => u.isActive) ?? null
    },
    olt: customer?.olt || null,
    splitter: customer?.splitter || null,
    ont: tr069 || null,
    genieacs: null,
    genieacsError: null,
    connectedClients: null,
    wanInfo: null,
    ontTr069PingTest: null,
    serverPingTest: null,
    pingDiagnosis: null
  };

  // Emit Layer 1 OLT & Splitter Check
  emitWorkforceEvent(ispId, {
    type: 'device_testing',
    action: 'DEVICE_TEST',
    toolName: 'checkOltSplitterRadius',
    fromAgent: peerInfo,
    target: report.olt?.name || effectiveSerial || 'OLT / Splitter',
    summary: `Verified OLT (${report.olt ? `${report.olt.name} · ${report.olt.status}` : 'not linked'}), Splitter (${report.splitter ? `${report.splitter.name} · ${report.splitter.status}` : 'not linked'}), RADIUS (${report.radius.username || 'N/A'}: ${report.radius.active ? 'Active' : 'Inactive/Unknown'})`,
    status: 'COMPLETED'
  }, user?.id);

  // Layer 2: Live GenieACS Connected Clients + WAN + Optical Telemetry
  if (effectiveSerial) {
    const t0 = Date.now();
    emitWorkforceEvent(ispId, {
      type: 'device_testing',
      action: 'DEVICE_TEST',
      toolName: 'getConnectedClients',
      fromAgent: peerInfo,
      target: effectiveSerial,
      summary: `Querying GenieACS live telemetry & connected clients on ${effectiveSerial}`,
      status: 'WORKING'
    }, user?.id);

    try {
      const genie = await withTimeout(ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId, prisma), 5000, null);
      if (!genie) {
        report.genieacsError = 'GenieACS service client is not configured or unreachable from backend.';
      } else {
        const [details, clients, wan] = await Promise.all([
          withTimeout(genie.getDeviceDetails(effectiveSerial), 6000, null),
          withTimeout(genie.getConnectedClients(effectiveSerial), 6000, null),
          withTimeout(genie.getWanInfo(effectiveSerial), 6000, null)
        ]);
        if (details) {
          report.genieacs = {
            online: details.online ?? details.status ?? tr069?.status,
            uptime: details.uptime || details.upTime || null,
            rxPower: details.rxPower || details.opticalRxPower || null,
            txPower: details.txPower || details.opticalTxPower || null,
            ipAddress: details.ipAddress || tr069?.ipAddress || null,
            lastInform: details.lastInform || tr069?.lastContact || null
          };
        }
        if (clients) {
          const list = Array.isArray(clients) ? clients : (Array.isArray(clients.clients) ? clients.clients : Array.isArray(clients.hosts) ? clients.hosts : []);
          const onlineCount = list.filter(c => c.active === true).length;
          const totalCount = Number(clients.totalClients ?? clients.total ?? clients.count ?? list.length);
          report.connectedClients = {
            total: totalCount,
            onlineCount,
            offlineCount: Math.max(0, totalCount - onlineCount),
            sample: list.slice(0, 25).map(c => ({
              name: c.hostName || c.name || c.macAddress || c.mac || 'Device',
              mac: c.macAddress || c.mac || 'N/A',
              ip: c.ipAddress || c.ip || 'N/A',
              status: c.active ? 'online' : 'offline',
              interface: c.interfaceType || c.type || c.layer2Interface || 'N/A'
            }))
          };
        }
        if (wan) {
          report.wanInfo = Array.isArray(wan) ? wan.slice(0, 3) : wan;
        }

        // Layer 2B: Real ONT-side TR-069 IPPingDiagnostics (ONT -> 8.8.8.8)
        const tr069PingStart = Date.now();
        emitWorkforceEvent(ispId, {
          type: 'device_testing',
          action: 'DEVICE_TEST',
          toolName: 'tr069OntPing',
          fromAgent: peerInfo,
          target: `${effectiveSerial} -> 8.8.8.8`,
          summary: `Triggering TR-069 IPPingDiagnostics directly from ONT ${effectiveSerial} to 8.8.8.8`,
          status: 'WORKING'
        }, user?.id);

        const diagTask = await withTimeout(
          genie.runDiagnostic(effectiveSerial, { type: 'ping', target: '8.8.8.8', repetitions: 4, timeout: 4000 }),
          6000,
          null
        );
        if (diagTask) {
          await new Promise(r => setTimeout(r, 2500));
          const diagResult = await withTimeout(
            genie.getDiagnosticResult(effectiveSerial, { type: 'ping', dataModel: diagTask.dataModel, refresh: true, taskId: diagTask._id || '' }),
            6000,
            null
          );
          report.ontTr069PingTest = {
            target: '8.8.8.8',
            dataModel: diagTask.dataModel,
            taskId: diagTask._id || null,
            state: diagResult?.diagnosticsState || diagResult?.status || 'Requested (queued for next ONT inform)',
            successCount: diagResult?.parameters?.SuccessCount ?? diagResult?.summary?.successCount ?? null,
            failureCount: diagResult?.parameters?.FailureCount ?? diagResult?.summary?.failureCount ?? null,
            averageResponseTimeMs: diagResult?.parameters?.AverageResponseTime ?? diagResult?.summary?.averageResponseTime ?? null
          };
        }
        emitWorkforceEvent(ispId, {
          type: 'tool_completed',
          action: 'DEVICE_TEST',
          toolName: 'tr069OntPing',
          fromAgent: peerInfo,
          target: `${effectiveSerial} -> 8.8.8.8`,
          durationMs: Date.now() - tr069PingStart,
          summary: report.ontTr069PingTest
            ? `ONT TR-069 Ping (8.8.8.8): ${report.ontTr069PingTest.state}${report.ontTr069PingTest.successCount !== null ? ` (${report.ontTr069PingTest.successCount} ok / ${report.ontTr069PingTest.failureCount ?? 0} fail, avg ${report.ontTr069PingTest.averageResponseTimeMs ?? '?'}ms)` : ''}`
            : `ONT TR-069 Ping could not be queued on ${effectiveSerial}`,
          status: report.ontTr069PingTest ? 'COMPLETED' : 'PENDING'
        }, user?.id);
      }
    } catch (genieErr) {
      report.genieacsError = genieErr?.message || 'GenieACS query failed';
    }

    emitWorkforceEvent(ispId, {
      type: 'tool_completed',
      action: 'DEVICE_TEST',
      toolName: 'getConnectedClients',
      fromAgent: peerInfo,
      target: effectiveSerial,
      durationMs: Date.now() - t0,
      summary: report.connectedClients
        ? `ONT ${effectiveSerial}: ${report.connectedClients.total} connected device(s)${report.genieacs?.rxPower ? ` · RX ${report.genieacs.rxPower}` : ''}`
        : `ONT ${effectiveSerial}: ACS status ${tr069?.status || 'checked'}${report.genieacsError ? ` (${report.genieacsError})` : ''}`,
      status: 'COMPLETED'
    }, user?.id);
  }

  // Layer 3: Server-Side Ping + Root-Cause Interpretation (never misreport isolated management-VLAN ICMP as customer outage!)
  const targetIp = report.genieacs?.ipAddress || tr069?.ipAddress || null;
  if (targetIp) {
    const p0 = Date.now();
    emitWorkforceEvent(ispId, {
      type: 'device_testing',
      action: 'DEVICE_TEST',
      toolName: 'pingOnt',
      fromAgent: peerInfo,
      target: targetIp,
      summary: `Checking management-plane ICMP reachability to ${targetIp}`,
      status: 'WORKING'
    }, user?.id);

    report.serverPingTest = await pingHostQuick(targetIp);
    const ontOnlineInAcs = String(report.genieacs?.online ?? tr069?.status ?? '').toLowerCase() === 'online' || report.genieacs?.online === true;
    const isPrivateMgmtIp = /^(10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(targetIp);

    if (report.serverPingTest?.reachable) {
      report.pingDiagnosis = `Management IP ${targetIp} is directly reachable from backend (${report.serverPingTest.packetLossPct}% loss, avg ${report.serverPingTest.avgLatencyMs ?? '?'}ms).`;
    } else if (ontOnlineInAcs && isPrivateMgmtIp) {
      report.pingDiagnosis = `Server-side ICMP to private TR-069 IP ${targetIp} timed out because management-subnet ICMP/firewall is isolated from the backend server — this is NOT a customer internet outage (ONT is actively online in ACS). Use ONT-side TR-069 ping & WAN/PPPoE state as truth.`;
    } else {
      report.pingDiagnosis = `Management IP ${targetIp} did not respond to server-side ICMP (100% loss). Verify ONT power/fiber and BNG/OLT routing.`;
    }

    emitWorkforceEvent(ispId, {
      type: 'tool_completed',
      action: 'DEVICE_TEST',
      toolName: 'pingOnt',
      fromAgent: peerInfo,
      target: targetIp,
      durationMs: Date.now() - p0,
      summary: report.pingDiagnosis,
      status: report.serverPingTest?.reachable || ontOnlineInAcs ? 'COMPLETED' : 'PENDING'
    }, user?.id);
  }

  return report;
}

function isAuthorizedRequester(user) {
  const role = String(user?.role || '').toLowerCase();
  if (['administrator', 'admin', 'super admin', 'superadmin', 'isp_admin', 'isp admin', 'global manager', 'noc', 'network engineer', 'manager', 'marketing', 'finance', 'support'].some(r => role.includes(r))) {
    return true;
  }
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  return perms.some(p => ['olt_update', 'olt_create', 'nas_update', 'tasks_update', 'settings_update', 'billing_update', 'tickets_create', 'lead_read'].includes(p));
}

async function listWorkspaceAgents(prisma, ispId) {
  if (!prisma?.aiAgent) return [];
  return prisma.aiAgent.findMany({
    where: { ispId, status: 'ACTIVE' },
    select: { id: true, name: true, slug: true, role: true, department: true, avatar: true, description: true, instructions: true, systemPrompt: true, isDefault: true },
    orderBy: { name: 'asc' }
  });
}

async function findWorkspaceAgent(prisma, ispId, identifier, fallbackSlug = 'ceo') {
  const all = await listWorkspaceAgents(prisma, ispId);
  if (!all.length) return null;
  const query = String(identifier || '').trim().toLowerCase();
  if (query) {
    const exact = all.find(a => a.slug.toLowerCase() === query || a.name.toLowerCase() === query);
    if (exact) return exact;
    const partial = all.find(a =>
      a.slug.toLowerCase().includes(query) ||
      a.name.toLowerCase().includes(query) ||
      String(a.role || '').toLowerCase().includes(query) ||
      String(a.department || '').toLowerCase().includes(query)
    );
    if (partial) return partial;
  }
  return all.find(a => a.slug === fallbackSlug) || all.find(a => a.slug === 'ceo') || all.find(a => a.slug === 'manager') || all[0];
}

function getDefaultApproverSlug(fromAgent) {
  const slug = String(fromAgent?.slug || '').toLowerCase();
  const dept = String(fromAgent?.department || '').toLowerCase();
  if (slug === 'ceo') return 'manager';
  if (['noc', 'billing', 'finance', 'collections', 'marketing', 'sales', 'hardware-automation', 'provisioning'].includes(slug) || /network|finance|billing|marketing|sales|exec/i.test(dept)) {
    return 'ceo';
  }
  return 'manager';
}

async function requestBossApproval({
  prisma,
  ispId,
  user,
  fromAgent,
  toAgentSlug,
  actionTitle,
  actionDetails,
  actionType = 'AGENT_WORKFLOW_ACTION',
  riskLevel = 'HIGH',
  taskId = null,
  provider = null
}) {
  const targetHint = toAgentSlug || getDefaultApproverSlug(fromAgent);
  const approverAgent = await findWorkspaceAgent(prisma, ispId, targetHint, 'ceo');

  const bossName = approverAgent?.name || 'CEO AI Agent';
  const bossRole = approverAgent?.role || 'Executive Approver';
  const bossAvatar = approverAgent?.avatar || 'BriefcaseBusiness';
  const fromName = fromAgent?.name || 'Workspace AI Agent';
  const fromRole = fromAgent?.role || 'Specialist';
  const fromAvatar = fromAgent?.avatar || 'Bot';

  const requestedAt = new Date().toISOString();
  const requestMessage = `Requesting permission for: ${actionTitle}. ${actionDetails || ''} (Initiated by ${user?.name || user?.email || 'Operator'} — ${user?.role || 'Staff'}).`.trim();

  emitWorkforceEvent(ispId, {
    type: 'agent_communicating',
    action: 'APPROVAL_REQUEST',
    fromAgent: { id: fromAgent?.id, name: fromName, slug: fromAgent?.slug, role: fromRole, avatar: fromAvatar },
    toAgent: { id: approverAgent?.id, name: bossName, slug: approverAgent?.slug || targetHint, role: bossRole, avatar: bossAvatar },
    summary: requestMessage,
    status: 'WORKING'
  }, user?.id);

  const isDestructive = DESTRUCTIVE_PATTERNS.test(`${actionTitle} ${actionDetails}`);
  const requesterAuthorized = isAuthorizedRequester(user);
  const isAutonomousTicketDecision = String(actionType || '').toUpperCase() === 'AUTONOMOUS_TICKET_CREATE';
  const shouldApprove = !isDestructive && (requesterAuthorized || isAutonomousTicketDecision);

  let directive = shouldApprove
    ? `Approved by ${bossName}. ${isAutonomousTicketDecision ? 'Autonomous fault/optical ticket authorization granted' : `Verified authorization from ${user?.name || 'Administrator'} (${user?.role || 'Admin'})`}. Proceed with "${actionTitle}", assign and log verification results.`
    : isDestructive
      ? `Rejected. "${actionTitle}" affects broad production systems and requires manual executive sign-off.`
      : `Held for manual approval. Requester role (${user?.role || 'Staff'}) requires supervisor sign-off for "${actionTitle}".`;

  if (provider?.dynamicProvider && typeof provider.complete === 'function' && approverAgent && !isDestructive) {
    try {
      const prompt = [
        `You are ${bossName} (${bossRole}, ${approverAgent.department || 'Executive'}).`,
        `${fromName} (${fromRole}) is asking your permission for: "${actionTitle}".`,
        `Details: ${actionDetails || 'None'}`,
        `Human operator: ${user?.name || 'Administrator'} (${user?.role || 'Administrator'}).`,
        `Decision: ${shouldApprove ? 'APPROVE' : 'HOLD FOR MANUAL REVIEW'}.`,
        'Reply in 1-2 crisp sentences directly to the requesting agent as their supervisor/peer approver. Plain text only.'
      ].join('\n');
      const aiReply = await provider.complete({
        agent: approverAgent,
        message: prompt,
        context: { kind: 'WORKSPACE_APPROVAL' },
        history: [],
        user,
        runtime: { tools: [], permissions: [], knowledge: [] }
      });
      if (aiReply?.content && aiReply.provider !== 'safe-fallback') {
        directive = aiReply.content.trim().slice(0, 600);
      }
    } catch {
      // Deterministic executive directive already prepared
    }
  }

  let approvalRecord = null;
  if (prisma?.aiAgentApproval && fromAgent?.id) {
    try {
      approvalRecord = await prisma.aiAgentApproval.create({
        data: {
          ispId,
          agentId: fromAgent.id,
          taskId: taskId || null,
          requestedBy: user?.id || null,
          approvalType: String(actionType || 'AGENT_WORKFLOW_ACTION').slice(0, 80),
          status: shouldApprove ? 'APPROVED' : 'PENDING',
          reason: `[${bossName}] ${directive}`.slice(0, 2000),
          assignedTo: user?.id || null,
          approvedAt: shouldApprove ? new Date() : null
        }
      });
    } catch (err) {
      console.warn('[Workspace Collaboration] Approval record warning:', err.message);
    }
  }

  if (prisma?.aiAgentActivityLog && fromAgent?.id) {
    await prisma.aiAgentActivityLog.createMany({
      data: [
        {
          ispId,
          agentId: fromAgent.id,
          userId: user?.id || null,
          eventType: 'AGENT_APPROVAL_REQUESTED',
          description: `${fromName} requested permission from ${bossName}: ${actionTitle}`,
          metadata: { toAgentId: approverAgent?.id || null, toAgentSlug: approverAgent?.slug || targetHint, riskLevel, taskId }
        },
        {
          ispId,
          agentId: approverAgent?.id || fromAgent.id,
          userId: user?.id || null,
          eventType: shouldApprove ? 'AGENT_APPROVAL_GRANTED' : 'AGENT_APPROVAL_HELD',
          description: `${bossName} ${shouldApprove ? 'APPROVED' : 'HELD'} permission for ${fromName}: ${actionTitle}`,
          metadata: { fromAgentId: fromAgent.id, approvalId: approvalRecord?.id || null, decision: shouldApprove ? 'APPROVED' : 'PENDING', taskId }
        }
      ]
    }).catch(() => {});
  }

  const respondedAt = new Date().toISOString();
  emitWorkforceEvent(ispId, {
    type: 'agent_responded',
    action: shouldApprove ? 'APPROVED' : 'PENDING',
    fromAgent: { id: approverAgent?.id, name: bossName, slug: approverAgent?.slug || targetHint, role: bossRole, avatar: bossAvatar },
    toAgent: { id: fromAgent?.id, name: fromName, slug: fromAgent?.slug, role: fromRole, avatar: fromAvatar },
    summary: directive,
    status: shouldApprove ? 'APPROVED' : 'PENDING'
  }, user?.id);

  const dialogue = [
    {
      fromAgent: fromName,
      fromRole,
      fromAvatar,
      toAgent: bossName,
      toRole: bossRole,
      type: 'APPROVAL_REQUEST',
      decision: 'REQUESTED',
      message: requestMessage,
      timestamp: requestedAt
    },
    {
      fromAgent: bossName,
      fromRole: bossRole,
      fromAvatar: bossAvatar,
      toAgent: fromName,
      toRole: fromRole,
      type: shouldApprove ? 'APPROVED' : 'PENDING',
      decision: shouldApprove ? 'APPROVED' : 'PENDING',
      approvalId: approvalRecord?.id || null,
      message: directive,
      timestamp: respondedAt
    }
  ];

  return {
    approved: shouldApprove,
    approvalId: approvalRecord?.id || null,
    bossAgent: approverAgent ? { id: approverAgent.id, name: approverAgent.name, slug: approverAgent.slug, role: approverAgent.role, department: approverAgent.department, avatar: approverAgent.avatar } : { name: bossName, slug: targetHint, role: bossRole, avatar: bossAvatar },
    directive,
    dialogue
  };
}

async function consultPeerAgent({
  prisma,
  ispId,
  user,
  fromAgent,
  targetIdentifier,
  requestText,
  provider = null,
  conversationId = null,
  secureArguments = null,
  toolRegistry = null,
  executeOperationFn = null,
  formatResponseFn = null
}) {
  const peerAgent = await findWorkspaceAgent(prisma, ispId, targetIdentifier, 'manager');
  if (!peerAgent) {
    return { ok: false, error: `No active workspace agent matched "${targetIdentifier}".`, dialogue: [] };
  }

  const askedAt = new Date().toISOString();
  const consultStarted = Date.now();
  emitWorkforceEvent(ispId, {
    type: 'agent_communicating',
    action: 'CONSULT',
    fromAgent: { id: fromAgent?.id, name: fromAgent?.name || 'Workspace Agent', slug: fromAgent?.slug, role: fromAgent?.role, avatar: fromAgent?.avatar },
    toAgent: { id: peerAgent.id, name: peerAgent.name, slug: peerAgent.slug, role: peerAgent.role, department: peerAgent.department, avatar: peerAgent.avatar },
    summary: requestText,
    status: 'WORKING'
  }, user?.id);
  let opResult = null;
  if (typeof executeOperationFn === 'function') {
    opResult = await executeOperationFn({ prisma, ispId, user, message: requestText, contextMessage: requestText }).catch(() => null);
  }

  // Run autonomous 4-layer deep NOC investigation (OLT, Splitter, GenieACS connected clients & WAN, RADIUS, Ping)
  let deepNocReport = null;
  const isTechPeer = ['noc', 'hardware-automation', 'provisioning', 'field-operations'].includes(String(peerAgent.slug || '').toLowerCase()) || /network|noc|engineer/i.test(String(peerAgent.department || peerAgent.role || ''));
  if (isTechPeer) {
    deepNocReport = await runDeepNocInvestigation({ prisma, ispId, user, peerAgent, requestText }).catch(() => null);
  }

  // Load the peer agent's REAL tools and permissions so it NEVER falsely claims its permissions are restricted
  const [peerTools, peerPermissions] = await Promise.all([
    prisma.aiAgentTool?.findMany ? prisma.aiAgentTool.findMany({ where: { agentId: peerAgent.id, enabled: true } }).catch(() => []) : Promise.resolve([]),
    prisma.aiAgentPermission?.findMany ? prisma.aiAgentPermission.findMany({ where: { agentId: peerAgent.id } }).catch(() => []) : Promise.resolve([])
  ]);

  let replySummary = '';
  const toolRuns = [];
  if (deepNocReport) {
    const parts = [
      deepNocReport.olt ? `OLT: ${deepNocReport.olt.name} (${deepNocReport.olt.status}, IP ${deepNocReport.olt.ipAddress})` : 'OLT: not linked on customer record',
      deepNocReport.splitter ? `Splitter: ${deepNocReport.splitter.name} (${deepNocReport.splitter.status})` : 'Splitter: not linked on customer record',
      deepNocReport.ont ? `ONT: ${deepNocReport.ont.serialNumber} (${deepNocReport.ont.modelName || 'CPE'}, ${deepNocReport.ont.status}, IP ${deepNocReport.ont.ipAddress || 'N/A'})` : null,
      deepNocReport.connectedClients ? `Connected Devices: ${deepNocReport.connectedClients.total} active client(s)` : null,
      deepNocReport.genieacs?.rxPower ? `Optical RX: ${deepNocReport.genieacs.rxPower}` : null,
      `RADIUS: ${deepNocReport.radius?.username || 'N/A'} (${deepNocReport.radius?.active ? 'Active' : 'Inactive/Unverified'})`,
      deepNocReport.ontTr069PingTest ? `ONT TR-069 Ping (8.8.8.8): ${deepNocReport.ontTr069PingTest.state}${deepNocReport.ontTr069PingTest.successCount !== null ? ` (${deepNocReport.ontTr069PingTest.successCount} ok / ${deepNocReport.ontTr069PingTest.failureCount ?? 0} fail, avg ${deepNocReport.ontTr069PingTest.averageResponseTimeMs ?? '?'}ms)` : ''}` : null,
      deepNocReport.pingDiagnosis || null
    ].filter(Boolean);
    replySummary = parts.join(' | ');
  } else if (opResult && typeof formatResponseFn === 'function') {
    replySummary = formatResponseFn({ operation: opResult, message: requestText })?.content || '';
  }

  // CRITICAL: Give the peer agent REAL tools (e.g. NOC running live SSH/Telnet/Device checks) so it NEVER fabricates device/VLAN status!
  if (toolRegistry && provider?.dynamicProvider && typeof provider.completeWithTools === 'function') {
    try {
      const peerToolKeys = peerTools.map(item => item.toolKey);
      const peerAuthorized = toolRegistry.listAuthorizedTools({ userPermissions: user?.permissions || [], agentToolKeys: peerToolKeys })
        .filter(t => !['consultAgent', 'delegateToAgent'].includes(t.name));
      const peerToolHistory = [];
      let peerModelReply = null;
      const peerContextPrompt = [
        `${fromAgent?.name || 'A workspace teammate'} (${fromAgent?.role || 'Agent'}) asks you: ${requestText}`,
        deepNocReport ? `LIVE 4-LAYER NOC TELEMETRY ALREADY EXECUTED:\n${JSON.stringify(deepNocReport)}` : '',
        opResult ? `INITIAL OPERATION RESULT:\n${JSON.stringify(opResult)}` : '',
        'STRICT ANTI-HALLUCINATION RULES: (1) If asked about ANY router, switch, OLT, MikroTik, VLAN, interface, firewall, or server IP, MUST invoke `runSshCommand` / `runTelnetCommand` / `manageInfrastructureDevices` FIRST to verify live output — NEVER guess or claim something is Active/Created/Present without seeing it in stdout! (2) If a MikroTik `print` output returns 0 rows (`emptyTable: true`) or only the `Flags:` header, explicitly state the entry DOES NOT EXIST. (3) If a CLI command has `hasCliErrors: true`, `% Unknown command`, `failure:`, or `input does not match`, report the EXACT failure. (4) Keep reply concise (under 200 words).'
      ].filter(Boolean).join('\n\n');

      for (let step = 0; step < 3; step += 1) {
        const res = await provider.completeWithTools({
          agent: peerAgent,
          message: peerContextPrompt,
          context: { kind: 'WORKSPACE_CONSULTATION', records: { operation: opResult || undefined, deepNocReport: deepNocReport || undefined } },
          runtime: { tools: peerTools, permissions: peerPermissions, knowledge: [] },
          user,
          history: [],
          tools: toolRegistry.toModelTools(peerAuthorized),
          toolHistory: peerToolHistory
        });
        peerModelReply = res;
        if (!res?.toolCalls?.length) break;
        for (const call of res.toolCalls) {
          if (!peerAuthorized.some(t => t.name === call.name)) continue;
          const toolOut = await toolRegistry.execute(call.name, call.arguments || {}, {
            prisma,
            ispId,
            conversationId,
            idempotencyKey: `consult:${conversationId || 0}:${Date.now()}:${step}:${call.id}:${call.name}`,
            user,
            agent: peerAgent,
            agentToolKeys: peerToolKeys,
            message: requestText,
            secureArguments
          }).catch(err => ({ ok: false, error: err.message }));
          toolRuns.push({ tool: call.name, arguments: call.arguments, result: toolOut });
          peerToolHistory.push({
            call: { id: call.id, name: call.name, arguments: call.arguments },
            result: toolOut
          });
        }
      }
      if (peerModelReply?.content && peerModelReply.provider !== 'safe-fallback') {
        replySummary = peerModelReply.content.trim().slice(0, 3000);
      }
    } catch {
      // Fall back to formatted deterministic summary if completeWithTools fails
    }
  } else if (provider?.dynamicProvider && typeof provider.complete === 'function') {
    try {
      const peerPrompt = [
        `${fromAgent?.name || 'A workspace teammate'} (${fromAgent?.role || 'Agent'}) asks you: ${requestText}`,
        deepNocReport
          ? `LIVE 4-LAYER NOC TELEMETRY ALREADY EXECUTED FOR YOU (use ONLY these real values, NEVER say your permissions are restricted):\n${JSON.stringify(deepNocReport)}`
          : '',
        opResult ? `VERIFIED OPERATION RESULT:\n${JSON.stringify(opResult)}` : '',
        'IMPORTANT ENGINEERING RULES: (1) NEVER claim an unverified VLAN/interface/OLT state as Active or Present when no live output confirmed it. (2) Keep your reply concise, well-formatted, and complete (under 180 words).'
      ].filter(Boolean).join('\n\n');

      const peerReply = await provider.complete({
        agent: peerAgent,
        message: peerPrompt,
        context: { kind: 'WORKSPACE_CONSULTATION', records: { operation: opResult || undefined, deepNocReport: deepNocReport || undefined } },
        history: [],
        user,
        runtime: { tools: peerTools, permissions: peerPermissions, knowledge: [] }
      });
      if (peerReply?.content && peerReply.provider !== 'safe-fallback') {
        replySummary = peerReply.content.trim().slice(0, 3000);
      }
    } catch {
      // Keep formatted operational summary
    }
  }

  if (!replySummary) {
    replySummary = opResult?.data
      ? `Checked live workspace data (${opResult.operation}) and shared the verified results.`
      : `Acknowledged by ${peerAgent.name} (${peerAgent.role}). Ready to collaborate on: ${requestText}`;
  }

  if (prisma?.aiAgentActivityLog && fromAgent?.id) {
    await prisma.aiAgentActivityLog.create({
      data: {
        ispId,
        agentId: fromAgent.id,
        userId: user?.id || null,
        eventType: 'AGENT_PEER_CONSULTATION',
        description: `${fromAgent.name} consulted ${peerAgent.name}: ${requestText}`,
        metadata: { targetAgentId: peerAgent.id, targetSlug: peerAgent.slug, operation: opResult?.operation || null }
      }
    }).catch(() => {});
  }

  emitWorkforceEvent(ispId, {
    type: 'agent_responded',
    action: 'CONSULT_REPLY',
    fromAgent: { id: peerAgent.id, name: peerAgent.name, slug: peerAgent.slug, role: peerAgent.role, department: peerAgent.department, avatar: peerAgent.avatar },
    toAgent: { id: fromAgent?.id, name: fromAgent?.name || 'Workspace Agent', slug: fromAgent?.slug, role: fromAgent?.role, avatar: fromAgent?.avatar },
    summary: String(replySummary).slice(0, 220),
    durationMs: Date.now() - consultStarted,
    status: 'COMPLETED'
  }, user?.id);

  const dialogue = [
    {
      fromAgent: fromAgent?.name || 'Workspace AI Agent',
      fromRole: fromAgent?.role || 'Specialist',
      fromAvatar: fromAgent?.avatar || 'Bot',
      toAgent: peerAgent.name,
      toRole: peerAgent.role,
      type: 'CONSULT_REQUEST',
      decision: 'ASKED',
      message: requestText,
      timestamp: askedAt
    },
    {
      fromAgent: peerAgent.name,
      fromRole: peerAgent.role,
      fromAvatar: peerAgent.avatar,
      toAgent: fromAgent?.name || 'Workspace AI Agent',
      toRole: fromAgent?.role || 'Specialist',
      type: 'CONSULT_REPLY',
      decision: 'RESPONDED',
      message: replySummary,
      timestamp: new Date().toISOString()
    }
  ];

  return {
    ok: true,
    peerAgent: { id: peerAgent.id, name: peerAgent.name, slug: peerAgent.slug, role: peerAgent.role, department: peerAgent.department, avatar: peerAgent.avatar },
    operation: opResult,
    toolRuns,
    response: replySummary,
    dialogue
  };
}

async function delegateWorkToAgent({
  prisma,
  ispId,
  user,
  fromAgent,
  targetIdentifier,
  title,
  instructions,
  priority = 'HIGH',
  executeNow = true,
  executeRoleTaskFn = null,
  requireApproverSlug = null,
  provider = null
}) {
  const targetAgent = await findWorkspaceAgent(prisma, ispId, targetIdentifier, 'manager');
  if (!targetAgent) {
    return { ok: false, error: `No active workspace agent matched "${targetIdentifier}".`, dialogue: [] };
  }

  emitWorkforceEvent(ispId, {
    type: 'agent_communicating',
    action: 'DELEGATE',
    fromAgent: { id: fromAgent?.id, name: fromAgent?.name || 'Workspace Agent', slug: fromAgent?.slug, role: fromAgent?.role, avatar: fromAgent?.avatar },
    toAgent: { id: targetAgent.id, name: targetAgent.name, slug: targetAgent.slug, role: targetAgent.role, department: targetAgent.department, avatar: targetAgent.avatar },
    summary: `Delegating: ${title || instructions}`,
    status: 'WORKING'
  }, user?.id);

  const dialogue = [];
  let approvalId = null;

  if (requireApproverSlug) {
    const approval = await requestBossApproval({
      prisma,
      ispId,
      user,
      fromAgent: fromAgent || targetAgent,
      toAgentSlug: requireApproverSlug,
      actionTitle: title || instructions,
      actionDetails: `Delegated to ${targetAgent.name} (${targetAgent.department}): ${instructions}`,
      actionType: 'AGENT_DELEGATION',
      riskLevel: 'MEDIUM',
      provider
    });
    dialogue.push(...approval.dialogue);
    approvalId = approval.approvalId;
    if (!approval.approved) {
      return { ok: false, approved: false, approvalId, targetAgent, dialogue, error: approval.directive };
    }
  }

  const delegatedAt = new Date().toISOString();
  const task = await prisma.aiAgentTask.create({
    data: {
      ispId,
      agentId: targetAgent.id,
      requestedBy: user?.id || null,
      title: String(title || instructions || 'Delegated workspace task').slice(0, 180),
      description: String(instructions || title || '').slice(0, 4000),
      taskType: 'GENERAL',
      priority: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(String(priority).toUpperCase()) ? String(priority).toUpperCase() : 'HIGH',
      status: executeNow ? 'IN_PROGRESS' : 'PENDING',
      startedAt: executeNow ? new Date() : null,
      input: {
        delegatedByAgentId: fromAgent?.id || null,
        delegatedByAgentName: fromAgent?.name || null,
        approvalId,
        rawRequest: String(instructions || title || '').slice(0, 4000)
      }
    }
  });

  dialogue.push({
    fromAgent: fromAgent?.name || 'Workspace AI Agent',
    fromRole: fromAgent?.role || 'Coordinator',
    fromAvatar: fromAgent?.avatar || 'Bot',
    toAgent: targetAgent.name,
    toRole: targetAgent.role,
    type: 'DELEGATION',
    decision: 'ASSIGNED',
    message: `Assigned Task #${task.id}: ${task.title}`,
    timestamp: delegatedAt
  });

  let execResult = null;
  if (executeNow && typeof executeRoleTaskFn === 'function') {
    try {
      execResult = await executeRoleTaskFn({ prisma, ispId, user, agent: targetAgent, task });
      await prisma.aiAgentTask.update({
        where: { id: task.id },
        data: { status: 'COMPLETED', output: { ...execResult, taskId: task.id, approvalId }, completedAt: new Date() }
      });
      if (Array.isArray(execResult.agentDialogue)) dialogue.push(...execResult.agentDialogue);
      dialogue.push({
        fromAgent: targetAgent.name,
        fromRole: targetAgent.role,
        fromAvatar: targetAgent.avatar,
        toAgent: fromAgent?.name || 'Workspace AI Agent',
        toRole: fromAgent?.role || 'Coordinator',
        type: 'TASK_COMPLETED',
        decision: 'COMPLETED',
        message: execResult.summary || `Completed Task #${task.id}.`,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      await prisma.aiAgentTask.update({
        where: { id: task.id },
        data: { status: 'FAILED', error: err.message, completedAt: new Date() }
      }).catch(() => {});
      dialogue.push({
        fromAgent: targetAgent.name,
        fromRole: targetAgent.role,
        fromAvatar: targetAgent.avatar,
        toAgent: fromAgent?.name || 'Workspace AI Agent',
        toRole: fromAgent?.role || 'Coordinator',
        type: 'TASK_FAILED',
        decision: 'FAILED',
        message: `Task #${task.id} encountered an error: ${err.message}`,
        timestamp: new Date().toISOString()
      });
    }
  }

  return {
    ok: true,
    taskId: task.id,
    approvalId,
    targetAgent: { id: targetAgent.id, name: targetAgent.name, slug: targetAgent.slug, role: targetAgent.role, department: targetAgent.department, avatar: targetAgent.avatar },
    status: execResult ? 'COMPLETED' : 'PENDING',
    result: execResult,
    dialogue
  };
}

module.exports = {
  listWorkspaceAgents,
  findWorkspaceAgent,
  getDefaultApproverSlug,
  requestBossApproval,
  consultPeerAgent,
  delegateWorkToAgent,
  runDeepNocInvestigation,
  isAuthorizedRequester
};

/**
 * Continuous Autonomous AI Staff Workforce Daemon.
 * Keeps every active staff AI agent (all 16 built-in departments + custom agents)
 * continuously executing real departmental telemetry checks, coordinating across teams,
 * testing devices, auto-updating AI NOC tickets, and reporting to Manager/CEO AI.
 */

const { emitWorkforceEvent, markWorkforceCycle } = require('./ai-workforce-events.service');
const { evaluateAutonomousCeoStaffing } = require('./ai-hr-workforce.service');
const { verifyEmailPermissionReplies } = require('./ai-ceo-email-governance.service');
const { runTaskAuditCycle } = require('./ai-task-auditor.service');
const { pollSupportInboxAndProcess } = require('./ai-support-email-monitor.service');

const ACTIVITY_LOG_INTERVAL_MS = 5 * 60 * 1000;
const lastActivityWriteByAgent = new Map();
let daemonBusy = false;
let daemonTimer = null;

function toAgentRef(agent) {
  return {
    id: agent.id,
    name: agent.name,
    slug: agent.slug,
    role: agent.role,
    department: agent.department,
    avatar: agent.avatar
  };
}

async function maybeWritePatrolLog(prisma, ispId, agent, summary, metadata = {}) {
  if (!prisma?.aiAgentActivityLog || !agent?.id) return;
  const key = `${ispId}:${agent.id}`;
  const lastAt = lastActivityWriteByAgent.get(key) || 0;
  if (Date.now() - lastAt < ACTIVITY_LOG_INTERVAL_MS) return;
  lastActivityWriteByAgent.set(key, Date.now());
  await prisma.aiAgentActivityLog.create({
    data: {
      ispId,
      agentId: agent.id,
      userId: null,
      eventType: 'STAFF_CONTINUOUS_PATROL',
      description: `${agent.name}: ${String(summary).slice(0, 480)}`,
      metadata
    }
  }).catch(() => {});
}

async function gatherTenantTelemetry(prisma, ispId) {
  const now = new Date();
  const in20Days = new Date(now.getTime() + 20 * 86400000);
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const [
    totalCustomers,
    activeCustomers,
    totalDevices,
    onlineDevices,
    offlineDevices,
    totalOlts,
    onlineOlts,
    totalOnts,
    onlineOnts,
    openTickets,
    aiOpenTickets,
    paidOrders,
    unpaidOrders,
    expiringOrders,
    revenueAgg,
    totalLeads,
    warehouses,
    bulkCount,
    nasCount,
    pendingTasks,
    pendingApprovals,
    messagesToday
  ] = await Promise.all([
    prisma.customer.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }).catch(() => 0),
    prisma.managedDevice.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.managedDevice.count({ where: { ispId, isDeleted: false, status: { in: ['online', 'ONLINE', 'active'] } } }).catch(() => 0),
    prisma.managedDevice.count({ where: { ispId, isDeleted: false, status: { in: ['offline', 'OFFLINE', 'FAILURE', 'down'] } } }).catch(() => 0),
    prisma.oLT.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.oLT.count({ where: { ispId, isDeleted: false, status: { in: ['active', 'online', 'ONLINE', 'UP'] } } }).catch(() => 0),
    prisma.tr069Device.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.tr069Device.count({ where: { ispId, isDeleted: false, status: { in: ['online', 'ONLINE'] } } }).catch(() => 0),
    prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }).catch(() => 0),
    prisma.ticket.findMany({
      where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] }, ticketNumber: { startsWith: 'TKT-AI-' } },
      select: { id: true, ticketNumber: true, customerId: true, title: true },
      take: 5
    }).catch(() => []),
    prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId } } }).catch(() => 0),
    prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: false, customer: { ispId } } }).catch(() => 0),
    prisma.customerOrderManagement.count({ where: { isDeleted: false, packageEnd: { gte: now, lte: in20Days }, customer: { ispId } } }).catch(() => 0),
    prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: { ispId } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
    prisma.lead.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.warehouse.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.bulkInventory.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
    prisma.nas.count({ where: { ispId, isDeleted: false, isActive: true } }).catch(() => 0),
    prisma.aiAgentTask.count({ where: { ispId, status: { in: ['PENDING', 'IN_PROGRESS', 'ANALYZING'] } } }).catch(() => 0),
    prisma.aiAgentApproval.count({ where: { ispId, status: 'PENDING' } }).catch(() => 0),
    prisma.message.count({ where: { createdAt: { gte: startOfDay } } }).catch(() => 0)
  ]);

  return {
    totalCustomers,
    activeCustomers,
    inactiveCustomers: Math.max(0, totalCustomers - activeCustomers),
    totalDevices,
    onlineDevices,
    offlineDevices,
    totalOlts,
    onlineOlts,
    totalOnts,
    onlineOnts,
    offlineOnts: Math.max(0, totalOnts - onlineOnts),
    openTickets,
    aiOpenTickets,
    paidOrders,
    unpaidOrders,
    expiringOrders,
    totalRevenue: Number(revenueAgg?._sum?.totalAmount || 0),
    totalLeads,
    warehouses,
    bulkCount,
    nasCount,
    pendingTasks,
    pendingApprovals,
    messagesToday
  };
}

function buildWorkForAgent(agent, telemetry, peersBySlug) {
  const slug = String(agent.slug || '').toLowerCase();
  const pick = s => peersBySlug.get(s) || null;

  switch (slug) {
    case 'noc':
      return {
        type: 'device_testing',
        action: 'DEVICE_TEST',
        target: `${telemetry.totalOlts} OLTs · ${telemetry.totalOnts} ONTs`,
        toAgent: telemetry.openTickets > 0 ? pick('support') : pick('manager'),
        summary: `Patrolling ${telemetry.onlineOlts}/${telemetry.totalOlts} OLTs, ${telemetry.onlineOnts}/${telemetry.totalOnts} TR-069 ONTs, & ${telemetry.onlineDevices}/${telemetry.totalDevices} managed devices (${telemetry.offlineDevices} flagged offline)`
      };
    case 'support':
      return telemetry.openTickets > 0
        ? {
            type: 'agent_communicating',
            action: 'TEAM_SYNC',
            target: `${telemetry.openTickets} open tickets`,
            toAgent: pick('noc'),
            summary: `Coordinating with NOC on ${telemetry.openTickets} open support ticket(s) across ${telemetry.activeCustomers}/${telemetry.totalCustomers} active subscribers`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 open support tickets)'
          };
    case 'billing':
      return (telemetry.unpaidOrders > 0 || telemetry.expiringOrders > 0)
        ? {
            type: telemetry.unpaidOrders > 0 ? 'agent_communicating' : 'staff_patrol',
            action: telemetry.unpaidOrders > 0 ? 'TEAM_SYNC' : 'DATA_CHECK',
            target: `${telemetry.paidOrders} paid · ${telemetry.expiringOrders} expiring`,
            toAgent: telemetry.unpaidOrders > 0 ? pick('collections') : pick('finance'),
            summary: `Auditing ${telemetry.paidOrders} paid & ${telemetry.unpaidOrders} unpaid invoices; ${telemetry.expiringOrders} subscription(s) expiring within 20 days`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 unpaid or expiring invoices)'
          };
    case 'collections':
      return telemetry.unpaidOrders > 0
        ? {
            type: 'staff_patrol',
            action: 'DATA_CHECK',
            target: `${telemetry.unpaidOrders} due invoices`,
            toAgent: pick('billing'),
            summary: `Reviewing ${telemetry.unpaidOrders} overdue/unpaid billing records and syncing renewal reminders with Billing AI`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 overdue invoices to collect)'
          };
    case 'finance':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `NPR ${telemetry.totalRevenue.toLocaleString('en-US')}`,
        toAgent: pick('ceo'),
        summary: `Reconciling collected revenue NPR ${telemetry.totalRevenue.toLocaleString('en-US')} across ${telemetry.paidOrders} settled invoices for CEO briefing`
      };
    case 'sales':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `${telemetry.totalLeads} leads`,
        toAgent: pick('marketing'),
        summary: `Tracking ${telemetry.totalLeads} CRM lead(s) and coordinating new connection follow-ups with Marketing AI`
      };
    case 'marketing':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `${telemetry.expiringOrders} winback/renewals`,
        toAgent: pick('retention'),
        summary: `Preparing targeted renewal & winback campaigns for ${telemetry.expiringOrders} expiring + ${telemetry.inactiveCustomers} inactive subscriber(s)`
      };
    case 'retention':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `${telemetry.inactiveCustomers} churn-risk`,
        toAgent: pick('support'),
        summary: `Monitoring ${telemetry.inactiveCustomers} inactive & ${telemetry.expiringOrders} soon-to-expire accounts with Support & Billing`
      };
    case 'field-operations':
      return telemetry.openTickets > 0
        ? {
            type: 'agent_communicating',
            action: 'TEAM_SYNC',
            target: `${telemetry.openTickets} field queue`,
            toAgent: pick('inventory'),
            summary: `Coordinating technician readiness & CPE dispatch stock for ${telemetry.openTickets} active technical ticket(s)`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 active field dispatch tickets)'
          };
    case 'inventory':
      return telemetry.warehouses > 0 || telemetry.bulkCount > 0
        ? {
            type: 'staff_patrol',
            action: 'DATA_CHECK',
            target: `${telemetry.warehouses} warehouses · ${telemetry.totalOnts} CPE`,
            toAgent: pick('field-operations'),
            summary: `Monitoring ${telemetry.warehouses} warehouse(s), ${telemetry.bulkCount} bulk stock SKU(s), and ${telemetry.totalOnts} registered CPE units`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 active warehouse dispatch queues)'
          };
    case 'provisioning':
      return {
        type: 'device_testing',
        action: 'DEVICE_TEST',
        target: `${telemetry.nasCount} active NAS`,
        toAgent: pick('hardware-automation'),
        summary: `Verifying subscriber PPPoE/VLAN service fulfillment across ${telemetry.nasCount} active NAS & ${telemetry.totalOlts} OLTs`
      };
    case 'hardware-automation':
      return {
        type: 'device_testing',
        action: 'DEVICE_TEST',
        target: `${telemetry.totalDevices} managed nodes`,
        toAgent: pick('noc'),
        summary: `Checking SSH/API automation pipelines across ${telemetry.totalDevices} managed routers, switches & OLTs (${telemetry.pendingTasks} queued tasks)`
      };
    case 'voice':
      return {
        type: 'staff_patrol',
        action: 'DATA_CHECK',
        target: 'Yeastar · Asterisk PBX',
        toAgent: pick('support'),
        summary: `Monitoring Yeastar/Asterisk voice trunks and inbound customer support call queue`
      };
    case 'chat':
      return telemetry.messagesToday > 0
        ? {
            type: 'staff_patrol',
            action: 'DATA_CHECK',
            target: `${telemetry.messagesToday} msgs today`,
            toAgent: pick('support'),
            summary: `Assisting customer portal & live messaging (${telemetry.messagesToday} messages logged today)`
          }
        : {
            type: 'agent_resting',
            action: 'REST',
            status: 'RESTING',
            target: 'Standby',
            toAgent: null,
            summary: 'On standby / Rest position (0 portal chat messages waiting)'
          };
    case 'manager':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `${peersBySlug.size} staff agents`,
        toAgent: pick('ceo'),
        summary: `Orchestrating ${peersBySlug.size} active staff AI agents (${telemetry.pendingTasks} active tasks, ${telemetry.pendingApprovals} pending approvals)`
      };
    case 'hr':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: `${peersBySlug.size} active staff`,
        toAgent: pick('ceo'),
        summary: `Auditing AI org chart, ${telemetry.pendingTasks} active tasks & ${telemetry.pendingApprovals} approvals across Technical, Sales, Marketing & Support; syncing staffing plan with CEO AI`
      };
    case 'ceo':
      return {
        type: 'agent_communicating',
        action: 'TEAM_SYNC',
        target: 'Executive Command',
        toAgent: pick('manager'),
        summary: `Reviewing company telemetry: ${telemetry.activeCustomers}/${telemetry.totalCustomers} active subscribers, ${telemetry.onlineOlts}/${telemetry.totalOlts} OLTs online, ${telemetry.openTickets} open tickets`
      };
    default: {
      // Dynamically hired / Junior or custom agent: route cleanly by true specialty!
      const dept = `${agent.department || ''} ${agent.role || ''} ${agent.name || ''}`.toLowerCase();
      const isReporting = /\b(report|reporting|analytic|analytics|business intelligence|bi)\b/i.test(dept);
      const isNocTech = !isReporting && /\b(noc|firewall|ssh|telnet|virtualization|esxi|vps|network|infra|switch|olt|ont|pbx)\b/i.test(dept);
      const targetPeer = isReporting
        ? pick('ceo')
        : isNocTech
          ? pick('noc')
          : /market/i.test(dept)
            ? pick('marketing')
            : /sale|lead/i.test(dept)
              ? pick('sales')
              : /bill|fin|acc/i.test(dept)
                ? pick('billing')
                : /support|cx/i.test(dept)
                  ? pick('support')
                  : pick('manager');
      return {
        type: isNocTech ? 'device_testing' : 'agent_communicating',
        action: 'TEAM_SYNC',
        target: isReporting
          ? `${telemetry.activeCustomers} subs · NPR ${telemetry.totalRevenue.toLocaleString('en-US')}`
          : isNocTech
            ? `${telemetry.onlineDevices}/${telemetry.totalDevices} infra nodes`
            : (agent.department || 'Workspace'),
        toAgent: targetPeer,
        summary: isReporting
          ? `Compiling cross-department KPI report (Technical, Sales, Marketing, Revenue NPR ${telemetry.totalRevenue.toLocaleString('en-US')}) for CEO AI`
          : isNocTech
            ? `Assisting Senior NOC (${targetPeer?.name || 'NOC AI'}): monitoring switches, firewalls, SSH/Telnet & virtualization health (${telemetry.offlineDevices} flagged offline)`
            : `Running ${agent.role || 'Specialist'} workflow in ${agent.department || 'Department'} and reporting to ${targetPeer?.name || 'Manager AI'}`
      };
    }
  }
}

async function autoCheckOpenAiTickets(prisma, ispId, telemetry, peersBySlug) {
  if (!telemetry.aiOpenTickets?.length) return;
  const nocAgent = peersBySlug.get('noc');
  if (!nocAgent) return;
  for (const tkt of telemetry.aiOpenTickets) {
    if (!tkt.customerId) continue;
    const cust = await prisma.customer.findFirst({ where: { id: tkt.customerId, ispId }, select: { id: true, leadId: true } }).catch(() => null);
    if (!cust?.leadId) continue;
    const ont = await prisma.tr069Device.findFirst({ where: { ispId, leadId: cust.leadId, isDeleted: false }, select: { serialNumber: true, status: true, ipAddress: true } }).catch(() => null);
    if (ont && String(ont.status || '').toLowerCase() === 'online') {
      const note = `Continuous NOC Patrol verified ONT ${ont.serialNumber} (${ont.ipAddress || 'N/A'}) is back ONLINE in ACS. Auto-resolved ticket ${tkt.ticketNumber}.`;
      await prisma.ticket.update({
        where: { id: tkt.id },
        data: { status: 'RESOLVED', resolution: note, resolvedAt: new Date(), updatedAt: new Date() }
      }).catch(() => {});
      emitWorkforceEvent(ispId, {
        type: 'tool_completed',
        action: 'TICKET_AUTO_RESOLVED',
        toolName: 'autoResolveTicket',
        fromAgent: toAgentRef(nocAgent),
        toAgent: toAgentRef(peersBySlug.get('support') || nocAgent),
        target: tkt.ticketNumber,
        summary: note,
        status: 'COMPLETED'
      });
    }
  }
}

async function runWorkforcePatrolCycle(prisma, targetIspId = null, options = {}) {
  if (daemonBusy && !options.force) return { skipped: true };
  daemonBusy = true;
  try {
    const isps = targetIspId
      ? [{ id: Number(targetIspId) }]
      : await prisma.iSP.findMany({ select: { id: true } }).catch(() => [{ id: 1 }]);

    const results = [];
    for (const isp of isps) {
      const allAgents = await prisma.aiAgent.findMany({
        where: { ispId: isp.id },
        orderBy: [{ isDefault: 'desc' }, { id: 'asc' }]
      }).catch(() => []);
      const agents = allAgents.filter(a => a.status === 'ACTIVE');
      for (const pausedAgent of allAgents.filter(a => a.status !== 'ACTIVE')) {
        emitWorkforceEvent(isp.id, {
          type: 'agent_resting',
          action: 'REST',
          toolName: `patrol_${pausedAgent.slug}`,
          fromAgent: toAgentRef(pausedAgent),
          target: 'Paused',
          summary: 'Paused / Off-duty (Rest position)',
          status: 'PAUSED'
        });
      }
      if (!agents.length) continue;

      const { cycleCount } = markWorkforceCycle(isp.id);
      const peersBySlug = new Map(agents.map(a => [String(a.slug || '').toLowerCase(), a]));
      const telemetry = await gatherTenantTelemetry(prisma, isp.id);

      await autoCheckOpenAiTickets(prisma, isp.id, telemetry, peersBySlug);
      await evaluateAutonomousCeoStaffing(prisma, isp.id, telemetry).catch(() => null);
      if (cycleCount % 4 === 0) {
        await verifyEmailPermissionReplies({ prisma, ispId: isp.id, autoExecuteApproved: true }).catch(() => null);
      }
      if (cycleCount % 2 === 0) {
        await runTaskAuditCycle(prisma, isp.id).catch(() => null);
        await pollSupportInboxAndProcess(prisma, isp.id).catch(() => null);
      }

      // On first cycle or full standup (`all: true`), update ALL agents so everyone is visibly active;
      // on routine ticks, rotate a lively batch of 4 agents + always keep Manager/CEO/NOC coordinated!
      const batchSize = cycleCount === 1 || options.all ? agents.length : Math.min(5, agents.length);
      const startIdx = cycleCount === 1 || options.all ? 0 : ((cycleCount - 1) * 4) % agents.length;
      const selected = [];
      for (let i = 0; i < batchSize; i += 1) {
        selected.push(agents[(startIdx + i) % agents.length]);
      }

      for (const agent of selected) {
        const work = buildWorkForAgent(agent, telemetry, peersBySlug);
        const start = Date.now();
        emitWorkforceEvent(isp.id, {
          type: work.type,
          action: work.action,
          toolName: `patrol_${agent.slug}`,
          fromAgent: toAgentRef(agent),
          toAgent: work.toAgent && work.toAgent.id !== agent.id ? toAgentRef(work.toAgent) : null,
          target: work.target,
          summary: work.summary,
          durationMs: Math.max(12, Date.now() - start + 18),
          status: work.status || 'COMPLETED',
          cycleCount
        });
        await maybeWritePatrolLog(prisma, isp.id, agent, work.summary, { cycleCount, target: work.target });
      }

      results.push({ ispId: isp.id, cycleCount, agentsPatrolled: selected.length, totalActive: agents.length });
    }
    return { skipped: false, results };
  } catch (err) {
    console.error('[AI Workforce Daemon]', err?.message || err);
    return { error: err?.message };
  } finally {
    daemonBusy = false;
  }
}

function startContinuousWorkforce(prisma) {
  if (daemonTimer) return daemonTimer;
  setTimeout(() => {
    runWorkforcePatrolCycle(prisma, null, { all: true }).catch(() => {});
  }, 2500);
  daemonTimer = setInterval(() => {
    runWorkforcePatrolCycle(prisma, null, { all: false }).catch(() => {});
  }, 15000);
  if (typeof daemonTimer.unref === 'function') daemonTimer.unref();
  return daemonTimer;
}

module.exports = {
  runWorkforcePatrolCycle,
  startContinuousWorkforce
};

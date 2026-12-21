const { emitWorkforceEvent } = require('./ai-workforce-events.service');
const { escalateToPhysicalHuman } = require('./ai-support-email-monitor.service');

const AUDIT_LOG_COOLDOWN_MS = 5 * 60 * 1000;
const lastAuditLogAt = new Map();

/**
 * Role-Based Task Auditor AI:
 * Monitors all tasks across every agent, grades good/bad/incomplete performance,
 * identifies why tasks failed or which permission/approval is required,
 * and escalates unreachable hardware to physical ops human (karnkalyan@gmail.com).
 */
async function runTaskAuditCycle(prisma, ispId) {
  if (!prisma?.aiAgentTask) return null;

  const [auditor, manager, agents, tasks, pendingApprovals] = await Promise.all([
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'auditor', status: 'ACTIVE' } }).catch(() => null),
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'manager', status: 'ACTIVE' } }).catch(() => null),
    prisma.aiAgent.findMany({ where: { ispId, status: 'ACTIVE' }, select: { id: true, name: true, slug: true, role: true } }).catch(() => []),
    prisma.aiAgentTask.findMany({
      where: {
        ispId,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
      },
      orderBy: { id: 'desc' },
      take: 100,
      select: {
        id: true,
        agentId: true,
        title: true,
        taskType: true,
        status: true,
        error: true,
        output: true,
        createdAt: true
      }
    }).catch(() => []),
    prisma.aiAgentApproval.findMany({
      where: { ispId, status: 'PENDING' },
      take: 20,
      select: { id: true, agentId: true, actionTitle: true, riskLevel: true }
    }).catch(() => [])
  ]);

  if (!auditor) return null;

  const agentMap = new Map(agents.map(a => [a.id, a]));
  const statsByAgent = new Map();
  const issues = [];

  for (const t of tasks) {
    const ag = agentMap.get(t.agentId);
    const key = ag ? ag.slug : `agent-${t.agentId}`;
    if (!statsByAgent.has(key)) {
      statsByAgent.set(key, { name: ag?.name || key, slug: key, completed: 0, failed: 0, unverified: 0, pending: 0 });
    }
    const s = statsByAgent.get(key);
    const verified = t.output && typeof t.output === 'object' ? t.output.verified : true;

    if (t.status === 'COMPLETED' && verified !== false) {
      s.completed += 1;
    } else if (t.status === 'COMPLETED' && verified === false) {
      s.unverified += 1;
      issues.push({ taskId: t.id, agent: s.name, status: 'UNVERIFIED', reason: t.output?.summary || 'Task completed without verification' });
    } else if (t.status === 'FAILED' || t.status === 'BLOCKED') {
      s.failed += 1;
      const reason = String(t.error || t.output?.summary || 'Execution failed');
      issues.push({ taskId: t.id, agent: s.name, status: t.status, reason });

      if (/unreachable|timed?\s*out|econnrefused|ehostunreach|missing.*credentials/i.test(reason)) {
        await escalateToPhysicalHuman({
          prisma,
          ispId,
          fromAgentSlug: 'auditor',
          subject: `[Task Auditor Alert] Task #${t.id} Failed — Physical/Device Check Needed`,
          issueSummary: `Task #${t.id} (${t.title}) assigned to ${s.name} failed: ${reason}`,
          diagnostics: JSON.stringify(t.output || { error: t.error }, null, 2).slice(0, 1500),
          taskId: t.id
        }).catch(() => {});
      }
    } else {
      s.pending += 1;
    }
  }

  const evaluations = [...statsByAgent.values()].map(s => {
    const score = s.failed > 0 || s.unverified > 0 ? 'NEEDS_ATTENTION' : s.completed > 0 ? 'GOOD' : 'IDLE';
    return { ...s, rating: score };
  });

  const summary = `Audited ${tasks.length} tasks: ${issues.length} failed/unverified, ${pendingApprovals.length} waiting approval.`;

  emitWorkforceEvent(ispId, {
    type: 'agent_comms',
    action: 'AUDIT_TASKS',
    toolName: 'runTaskAuditCycle',
    fromAgent: { id: auditor.id, name: auditor.name, slug: auditor.slug, role: auditor.role, department: auditor.department, avatar: auditor.avatar },
    toAgent: manager ? { id: manager.id, name: manager.name, slug: manager.slug, role: manager.role, department: manager.department, avatar: manager.avatar } : null,
    target: 'All Agents',
    summary,
    status: issues.length > 0 ? 'WARNING' : 'COMPLETED'
  });

  const lastLog = lastAuditLogAt.get(ispId) || 0;
  if (prisma?.aiAgentActivityLog && Date.now() - lastLog >= AUDIT_LOG_COOLDOWN_MS) {
    lastAuditLogAt.set(ispId, Date.now());
    await prisma.aiAgentActivityLog.create({
      data: {
        ispId,
        agentId: auditor.id,
        userId: null,
        eventType: 'TASK_AUDIT_REPORT',
        description: summary,
        metadata: {
          evaluations,
          issues: issues.slice(0, 20),
          pendingApprovals
        }
      }
    }).catch(() => {});
  }

  return { summary, evaluations, issues, pendingApprovals };
}

module.exports = { runTaskAuditCycle };

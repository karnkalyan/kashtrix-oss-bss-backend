/**
 * AI Call Governance
 * ------------------
 * When an agent-initiated outbound call is not answered (or the customer does not respond),
 * the user is NOT asked "should I call again?". Instead the decision is taken inside the
 * AI workforce hierarchy, based on each agent's role:
 *
 *   Voice AI Agent  --(requests retry permission)-->  Manager AI
 *   Manager AI      approves retries within the ISP call policy (attempt limit, spacing, calling hours)
 *   Manager AI      --(escalates when the limit is reached)-->  CEO AI
 *   CEO AI          authorizes one final attempt for priority cases, otherwise stops auto-calls
 *                   and hands the customer to the human support team for follow-up.
 *
 * Every decision is recorded as an AiAgentApproval row and emitted as a live workforce event.
 */

const { emitWorkforceEvent } = require('./ai-workforce-events.service');

const DEFAULT_POLICY = {
  maxAttempts: 3,              // Manager AI may approve up to this many total attempts
  delaysMin: [5, 15, 45],      // spacing before attempt #2, #3, #4...
  callingHourStart: 8,         // local hour (inclusive)
  callingHourEnd: 20,          // local hour (exclusive)
  ceoExtraAttempts: 1          // extra attempts CEO AI may authorize for priority cases
};

async function loadPolicy(prisma, ispId) {
  const policy = { ...DEFAULT_POLICY };
  try {
    const rows = await prisma.iSPSettings.findMany({
      where: {
        ispId: Number(ispId),
        key: { in: ['aiCallRetryMaxAttempts', 'aiCallRetryDelaysMin', 'aiCallHoursStart', 'aiCallHoursEnd', 'aiCallCeoExtraAttempts'] }
      }
    });
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    if (map.aiCallRetryMaxAttempts) policy.maxAttempts = Math.max(1, Math.min(10, Number(map.aiCallRetryMaxAttempts) || policy.maxAttempts));
    if (map.aiCallRetryDelaysMin) {
      const parsed = String(map.aiCallRetryDelaysMin).split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (parsed.length) policy.delaysMin = parsed;
    }
    if (map.aiCallHoursStart !== undefined) policy.callingHourStart = Math.max(0, Math.min(23, Number(map.aiCallHoursStart)));
    if (map.aiCallHoursEnd !== undefined) policy.callingHourEnd = Math.max(1, Math.min(24, Number(map.aiCallHoursEnd)));
    if (map.aiCallCeoExtraAttempts !== undefined) policy.ceoExtraAttempts = Math.max(0, Math.min(3, Number(map.aiCallCeoExtraAttempts) || 0));
  } catch (_) {}
  return policy;
}

async function findAgent(prisma, ispId, slug) {
  try {
    return await prisma.aiAgent.findFirst({
      where: { ispId: Number(ispId), slug },
      select: { id: true, name: true, slug: true, role: true, department: true, status: true }
    });
  } catch (_) {
    return null;
  }
}

/** Move a proposed time into the allowed calling window. */
function fitCallingWindow(date, policy) {
  const d = new Date(date);
  const hour = d.getHours();
  if (hour < policy.callingHourStart) {
    d.setHours(policy.callingHourStart, 0, 0, 0);
  } else if (hour >= policy.callingHourEnd) {
    d.setDate(d.getDate() + 1);
    d.setHours(policy.callingHourStart, 0, 0, 0);
  }
  return d;
}

/** Priority signals the CEO considers for a final extra attempt. */
async function hasPrioritySignal(prisma, ispId, ai) {
  const text = `${ai.context || ''} ${ai.objective || ''}`.toLowerCase();
  if (/\b(offline|down|outage|los|weak signal|no internet|high[- ]priority|urgent|critical|complaint)\b/.test(text)) return true;
  try {
    if (ai.customerId && prisma.ticket?.count) {
      const open = await prisma.ticket.count({
        where: { ispId: Number(ispId), customerId: Number(ai.customerId), status: { in: ['OPEN', 'IN_PROGRESS'] }, priority: { in: ['HIGH', 'URGENT', 'CRITICAL'] } }
      });
      return open > 0;
    }
  } catch (_) {}
  return false;
}

async function recordApproval(prisma, { ispId, requester, approver, requestedByUserId, status, reason }) {
  if (!prisma?.aiAgentApproval?.create || !requester?.id) return null;
  try {
    return await prisma.aiAgentApproval.create({
      data: {
        ispId: Number(ispId),
        agentId: requester.id,
        requestedBy: Number(requestedByUserId) || 1,
        assignedTo: approver?.id || null,
        approvalType: 'OUTBOUND_CALL_RETRY',
        status,
        reason: String(reason || '').slice(0, 1000),
        approvedAt: status === 'APPROVED' ? new Date() : null,
        rejectedAt: status === 'REJECTED' ? new Date() : null
      }
    });
  } catch (_) {
    return null;
  }
}

function agentRef(agent, fallbackSlug, fallbackName) {
  return {
    slug: agent?.slug || fallbackSlug,
    name: agent?.name || fallbackName,
    role: agent?.role || fallbackName,
    department: agent?.department || 'AI Operations'
  };
}

/**
 * Decide what happens after an unanswered / unresponsive AI call.
 * @returns {Promise<{retry:boolean, retryAt:Date|null, delayMs:number, attempt:number, nextAttempt:number,
 *   decidedBy:string, dialogue:Array<{from:string,to:string,text:string}>, finalAction:string|null}>}
 */
async function decideUnansweredCall({ prisma, ispId, ai = {}, summary = {} }) {
  const policy = await loadPolicy(prisma, ispId);
  const attempt = Math.max(1, Number(ai.attempt || 1));
  const nextAttempt = attempt + 1;
  const reasonText = summary.answered
    ? 'the customer picked up but did not respond to the AI agent'
    : summary.disposition === 'BUSY'
      ? 'the line was busy / call rejected'
      : summary.disposition === 'NO_ANSWER'
        ? 'nobody picked up before the ring timeout'
        : `the call did not connect (${summary.disposition || 'FAILED'})`;

  const [voice, manager, ceo] = await Promise.all([
    findAgent(prisma, ispId, 'voice'),
    findAgent(prisma, ispId, 'manager'),
    findAgent(prisma, ispId, 'ceo')
  ]);
  const requester = voice || (ai.agentId ? { id: Number(ai.agentId), name: 'Requesting Agent', slug: 'agent' } : null);
  const voiceRef = agentRef(voice, 'voice', 'Voice AI Agent');
  const managerRef = agentRef(manager, 'manager', 'Manager AI');
  const ceoRef = agentRef(ceo, 'ceo', 'CEO AI Agent');
  const target = ai.customerName ? `${ai.customerName} (${summary.remoteNumber})` : summary.remoteNumber;
  const dialogue = [];
  const say = (fromRef, toRef, text, extra = {}) => {
    dialogue.push({ from: fromRef.name, to: toRef?.name || null, text });
    emitWorkforceEvent(ispId, {
      type: 'agent_communicating',
      action: 'COLLABORATION',
      fromAgent: fromRef,
      toAgent: toRef || undefined,
      summary: text,
      target,
      status: 'COMPLETED',
      ...extra
    });
  };

  say(voiceRef, managerRef, `Attempt ${attempt} to ${target} failed: ${reasonText}. Requesting permission to retry.`);

  const managerLimit = policy.maxAttempts;
  if (attempt < managerLimit) {
    const delayMin = policy.delaysMin[Math.min(attempt - 1, policy.delaysMin.length - 1)];
    const retryAt = fitCallingWindow(Date.now() + delayMin * 60000, policy);
    const when = retryAt.toLocaleString('en-GB', { hour12: false });
    say(managerRef, voiceRef, `Approved within call policy (${attempt}/${managerLimit} attempts used). Retry attempt ${nextAttempt} scheduled for ${when}.`);
    await recordApproval(prisma, { ispId, requester, approver: manager, requestedByUserId: ai.requestedByUserId, status: 'APPROVED', reason: `Manager AI approved retry #${nextAttempt} to ${target}: ${reasonText}` });
    return { retry: true, retryAt, delayMs: Math.max(0, retryAt.getTime() - Date.now()), attempt, nextAttempt, decidedBy: managerRef.name, dialogue, finalAction: null, policy };
  }

  // Manager's limit reached -> escalate to CEO AI
  say(managerRef, ceoRef, `${target} was not reachable after ${attempt} attempts (policy limit ${managerLimit}). Escalating for an executive decision.`);
  const ceoLimit = managerLimit + policy.ceoExtraAttempts;
  const priority = await hasPrioritySignal(prisma, ispId, ai);
  if (attempt < ceoLimit && priority) {
    const delayMin = Math.max(30, policy.delaysMin[policy.delaysMin.length - 1]);
    const retryAt = fitCallingWindow(Date.now() + delayMin * 60000, policy);
    const when = retryAt.toLocaleString('en-GB', { hour12: false });
    say(ceoRef, managerRef, `Priority case (open service issue). Authorizing one final attempt #${nextAttempt} at ${when}. After that, stop auto-calls and hand over to human support.`);
    await recordApproval(prisma, { ispId, requester, approver: ceo, requestedByUserId: ai.requestedByUserId, status: 'APPROVED', reason: `CEO AI authorized final retry #${nextAttempt} to ${target} (priority case)` });
    return { retry: true, retryAt, delayMs: Math.max(0, retryAt.getTime() - Date.now()), attempt, nextAttempt, decidedBy: ceoRef.name, dialogue, finalAction: null, policy };
  }

  const finalAction = 'Auto-calling stopped. Customer handed over to the human support team for follow-up (callback / SMS / WhatsApp).';
  say(ceoRef, managerRef, `No further automatic calls to ${target}${priority ? ' (final attempt already used)' : ' (not a priority case)'}. ${finalAction}`);
  await recordApproval(prisma, { ispId, requester, approver: ceo, requestedByUserId: ai.requestedByUserId, status: 'REJECTED', reason: `CEO AI stopped auto-retries to ${target} after ${attempt} attempts; human follow-up assigned` });
  return { retry: false, retryAt: null, delayMs: 0, attempt, nextAttempt, decidedBy: ceoRef.name, dialogue, finalAction, policy };
}

module.exports = { decideUnansweredCall, loadPolicy, DEFAULT_POLICY };

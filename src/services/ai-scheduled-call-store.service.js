/**
 * Persistent DB-backed Scheduled AI Call & Retry Queue
 * ----------------------------------------------------
 * Stores scheduled outbound AI calls and Manager/CEO-approved retries in `ISPSettings`
 * (key = `AI_SCHEDULED_CALLS_QUEUE`) so they SURVIVE nodemon / server restarts.
 * A lightweight 10-second poller triggers due calls once the tenant's SIP softphone is registered.
 */

const QUEUE_KEY = 'AI_SCHEDULED_CALLS_QUEUE';

let pollerTimer = null;
let pollerRunning = false;

async function readQueue(prisma, ispId) {
  try {
    const row = await prisma.iSPSettings.findFirst({
      where: { ispId: Number(ispId), key: QUEUE_KEY }
    });
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeQueue(prisma, ispId, items) {
  const value = JSON.stringify(items.slice(-50));
  const existing = await prisma.iSPSettings.findFirst({
    where: { ispId: Number(ispId), key: QUEUE_KEY },
    select: { id: true }
  });
  if (existing) {
    await prisma.iSPSettings.update({
      where: { id: existing.id },
      data: { value }
    });
  } else {
    await prisma.iSPSettings.create({
      data: {
        ispId: Number(ispId),
        key: QUEUE_KEY,
        value,
        description: 'Persistent queue for scheduled AI voice calls and Manager/CEO-approved retries'
      }
    });
  }
}

async function enqueueScheduledCall(prisma, entry) {
  const ispId = Number(entry.ispId || 1);
  const items = await readQueue(prisma, ispId);
  // Deduplicate pending retry/schedule for same conversationId + destination if replaceExisting
  const cleanDest = String(entry.destination || '').replace(/\D/g, '');
  const filtered = entry.dedupeKey
    ? items.filter((it) => !(it.status === 'SCHEDULED' && it.dedupeKey === entry.dedupeKey))
    : items.filter((it) => !(it.status === 'SCHEDULED' && it.scheduleId === entry.scheduleId));

  const record = {
    scheduleId: entry.scheduleId || `sched-${ispId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    dedupeKey: entry.dedupeKey || `${ispId}:${entry.conversationId || 'none'}:${cleanDest}`,
    ispId,
    kind: entry.kind || 'SCHEDULED', // 'SCHEDULED' | 'RETRY'
    destination: entry.destination,
    customerName: entry.customerName || null,
    customerId: entry.customerId || null,
    fromExtension: entry.fromExtension || null,
    mode: entry.mode || 'auto',
    talkMode: entry.talkMode || 'ai',
    objective: entry.objective || '',
    context: entry.context || '',
    language: entry.language || '',
    emailReportTo: Array.isArray(entry.emailReportTo) ? entry.emailReportTo : [],
    conversationId: entry.conversationId ? Number(entry.conversationId) : null,
    agentId: entry.agentId ? Number(entry.agentId) : null,
    requestedByUserId: entry.requestedByUserId ? Number(entry.requestedByUserId) : 1,
    requestedBy: entry.requestedBy || 'User',
    attempt: Math.max(1, Number(entry.attempt || 1)),
    approvedBy: entry.approvedBy || null,
    scheduledFor: entry.scheduledFor,
    scheduledForLocal: entry.scheduledForLocal || new Date(entry.scheduledFor).toLocaleString('en-GB', { hour12: false }),
    status: 'SCHEDULED',
    deferrals: 0,
    createdAt: new Date().toISOString()
  };

  filtered.push(record);
  await writeQueue(prisma, ispId, filtered);
  return record;
}

async function listPendingScheduledCalls(prisma, ispId, search = '') {
  const items = await readQueue(prisma, ispId);
  const q = String(search || '').trim().toLowerCase();
  const digits = q.replace(/\D/g, '');
  return items
    .filter((it) => it.status === 'SCHEDULED')
    .filter((it) => {
      if (!q) return true;
      const hay = `${it.destination} ${it.customerName || ''} ${it.objective || ''}`.toLowerCase();
      return hay.includes(q) || (digits && String(it.destination || '').replace(/\D/g, '').includes(digits));
    })
    .sort((a, b) => new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime());
}

async function processDueScheduledCalls(prisma) {
  if (pollerRunning || !prisma?.iSPSettings?.findMany) return;
  pollerRunning = true;
  try {
    const rows = await prisma.iSPSettings.findMany({
      where: { key: QUEUE_KEY }
    });
    const nowMs = Date.now();

    for (const row of rows) {
      const ispId = Number(row.ispId || 1);
      let items = [];
      try {
        items = JSON.parse(row.value || '[]');
        if (!Array.isArray(items)) items = [];
      } catch {
        continue;
      }

      let changed = false;
      for (const item of items) {
        if (item.status !== 'SCHEDULED') continue;
        const dueMs = new Date(item.scheduledFor).getTime();
        if (!Number.isFinite(dueMs)) {
          item.status = 'FAILED';
          item.error = 'Invalid scheduledFor timestamp';
          changed = true;
          continue;
        }
        // Ignore stale items older than 6 hours (don't unexpectedly call customers hours later)
        if (nowMs - dueMs > 6 * 3600_000) {
          item.status = 'EXPIRED';
          item.error = 'Scheduled window expired (>6h old)';
          changed = true;
          continue;
        }
        if (dueMs > nowMs) continue;

        // Due now! Check SIP client readiness
        const { getSipClientManager } = require('./sip-client.service');
        const mgr = getSipClientManager();
        mgr.prisma = prisma;
        const sipClient = mgr.getClient(ispId);
        sipClient.prisma = prisma;

        if (!sipClient.registered) {
          item.deferrals = (item.deferrals || 0) + 1;
          if (item.deferrals > 30) {
            item.status = 'FAILED';
            item.error = 'SIP softphone remained unregistered';
            changed = true;
          }
          continue;
        }
        if (sipClient.currentCall) {
          // Wait for current call to finish (up to ~15 min)
          item.deferrals = (item.deferrals || 0) + 1;
          if (item.deferrals > 90) {
            item.status = 'FAILED';
            item.error = 'SIP line stayed busy with another call';
            changed = true;
          }
          continue;
        }

        // Claim & fire immediately
        item.status = 'TRIGGERED';
        item.triggeredAt = new Date().toISOString();
        changed = true;
        await writeQueue(prisma, ispId, items);

        const label = item.customerName ? `${item.customerName} (${item.destination})` : item.destination;
        console.log(`⏰ [AI Call Poller] Firing ${item.kind} #${item.attempt} (${item.scheduleId}) -> ${label}`);
        try {
          const { placeVoipCall } = require('./ai-voip-call.service');
          const res = await placeVoipCall({
            prisma,
            ispId,
            user: { id: item.requestedByUserId || 1, name: item.requestedBy || 'Admin' },
            destination: item.destination,
            mode: item.mode || 'auto',
            callerExtension: item.fromExtension || null,
            talkMode: item.talkMode || 'ai',
            objective: item.objective || '',
            customerName: item.customerName || '',
            context: item.context || '',
            language: item.language || '',
            conversationId: item.conversationId || null,
            agentId: item.agentId || null,
            scheduledTime: '',
            emailReportTo: item.emailReportTo || [],
            attempt: item.attempt || 1
          });
          item.status = res.dialed ? 'DIALING' : 'FAILED';
          item.callId = res.callId || null;
          item.error = res.dialed ? null : (res.error || 'Failed to dial');
          const msgText = res.dialed
            ? (item.kind === 'RETRY'
              ? `🔁 **Retry attempt ${item.attempt}** to **${label}** is ringing now (approved by ${item.approvedBy || 'Manager AI'}). The AI voice agent will talk when they answer.`
              : `⏰ **Scheduled call started (${item.scheduledForLocal}):** Calling **${label}** from extension **${res.fromExtension}**. AI voice agent is on the line${item.emailReportTo?.length ? ` and will email feedback to **${item.emailReportTo.join(', ')}**` : ''}.`)
            : `⚠️ **${item.kind === 'RETRY' ? `Retry #${item.attempt}` : 'Scheduled call'} to ${label} failed to dial:** ${item.error}`;
          await sipClient.postAiConversationMessage(
            { conversationId: item.conversationId, agentId: item.agentId, requestedByUserId: item.requestedByUserId },
            msgText,
            { summary: 'Scheduled AI call triggered', scheduleId: item.scheduleId, destination: item.destination, dialed: res.dialed, callId: res.callId || null },
            res.dialed ? `Calling ${item.destination} now` : `Call to ${item.destination} failed`
          ).catch(() => {});
        } catch (err) {
          item.status = 'FAILED';
          item.error = err?.message || String(err);
          console.error(`❌ [AI Call Poller] Failed firing ${item.scheduleId}:`, item.error);
        }
        await writeQueue(prisma, ispId, items);
        break; // Process at most 1 call per ISP per tick so calls don't collide on single SIP line
      }

      if (changed) {
        await writeQueue(prisma, ispId, items);
      }
    }
  } catch (err) {
    console.error('[AI Call Poller] Tick error:', err?.message || err);
  } finally {
    pollerRunning = false;
  }
}

function startScheduledCallPoller(prisma) {
  if (pollerTimer) return;
  pollerTimer = setInterval(() => {
    processDueScheduledCalls(prisma).catch(() => {});
  }, 10_000);
  if (typeof pollerTimer.unref === 'function') pollerTimer.unref();
  // Also run once shortly after boot once SIP registers (~6s)
  const bootTimer = setTimeout(() => {
    processDueScheduledCalls(prisma).catch(() => {});
  }, 6000);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();
  console.log('⏰ [AI Call Poller] Persistent scheduled call & retry poller started (10s interval)');
}

module.exports = {
  enqueueScheduledCall,
  listPendingScheduledCalls,
  processDueScheduledCalls,
  startScheduledCallPoller
};

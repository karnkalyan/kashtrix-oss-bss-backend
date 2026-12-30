const AsteriskService = require('./asterisk.service');
const { getSipClientManager } = require('./sip-client.service');
const { enqueueScheduledCall, listPendingScheduledCalls, startScheduledCallPoller } = require('./ai-scheduled-call-store.service');

function extractEmails(input) {
  const raw = Array.isArray(input) ? input.join(',') : String(input || '');
  const matches = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  return [...new Set(matches.map((e) => e.trim().toLowerCase()))];
}

/**
 * Parse local system time expressions such as:
 * "4:25", "4:25 PM", "16:25", "in 10 minutes", "5 min", or ISO timestamp.
 * Returns { targetDate: Date, delayMs: number, immediate: boolean } or null.
 */
function parseScheduledTime(input, now = new Date()) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  // 1. Relative delay: "in 10 minutes", "5 min", "1 hour"
  const relMatch = raw.match(/\b(?:in\s+)?(\d{1,3})\s*(min(?:ute)?s?|hr?s?|hours?|sec(?:ond)?s?)\b/i);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const mult = unit.startsWith('h') ? 3600_000 : unit.startsWith('s') ? 1000 : 60_000;
    const targetDate = new Date(now.getTime() + qty * mult);
    const delayMs = targetDate.getTime() - now.getTime();
    return { targetDate, delayMs, immediate: delayMs <= 5_000 };
  }

  // 2. Clock time: "4:25", "4:25 PM", "16:25", "04:25 am"
  const clockMatch = raw.match(/\b(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i);
  if (clockMatch) {
    let hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]);
    const meridiem = clockMatch[3] ? clockMatch[3].toLowerCase() : null;
    if (hour <= 23 && minute <= 59) {
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;

      const candidate = new Date(now.getTime());
      candidate.setHours(hour, minute, 0, 0);

      // If AM/PM omitted and hour is 1..11, prefer PM today when AM already passed
      if (!meridiem && hour >= 1 && hour <= 11 && candidate.getTime() < now.getTime() - 120_000) {
        const pmCandidate = new Date(now.getTime());
        pmCandidate.setHours(hour + 12, minute, 0, 0);
        if (pmCandidate.getTime() >= now.getTime() - 120_000) {
          const delayMs = Math.max(0, pmCandidate.getTime() - now.getTime());
          return { targetDate: pmCandidate, delayMs, immediate: delayMs <= 15_000 };
        }
      }

      if (candidate.getTime() < now.getTime() - 120_000) {
        candidate.setDate(candidate.getDate() + 1);
      }
      const delayMs = Math.max(0, candidate.getTime() - now.getTime());
      return { targetDate: candidate, delayMs, immediate: delayMs <= 15_000 };
    }
  }

  // 3. ISO / parseable date string
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const delayMs = Math.max(0, parsed.getTime() - now.getTime());
    return { targetDate: parsed, delayMs, immediate: delayMs <= 15_000 };
  }

  return null;
}

async function resolvePhoneByCustomerName(prisma, ispId, nameHint) {
  const clean = String(nameHint || '').trim();
  if (!clean || !prisma?.lead?.findFirst) return null;
  const parts = clean.split(/\s+/).filter(Boolean);
  try {
    const lead = await prisma.lead.findFirst({
      where: {
        ispId: Number(ispId),
        isDeleted: false,
        OR: [
          ...(parts.length >= 2
            ? [{ AND: [{ firstName: { contains: parts[0], mode: 'insensitive' } }, { lastName: { contains: parts[parts.length - 1], mode: 'insensitive' } }] }]
            : []),
          { firstName: { contains: clean, mode: 'insensitive' } },
          { lastName: { contains: clean, mode: 'insensitive' } }
        ]
      },
      select: { id: true, firstName: true, middleName: true, lastName: true, phoneNumber: true, secondaryContactNumber: true }
    });
    if (!lead) return null;
    const phone = lead.phoneNumber || lead.secondaryContactNumber || null;
    const fullName = [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ').trim();
    return phone ? { phone, fullName, customerId: null } : null;
  } catch {
    return null;
  }
}

async function listScheduledVoipCalls(prisma, ispId, search = '') {
  return await listPendingScheduledCalls(prisma, ispId, search);
}

async function resolveDefaultVoipProvider(prisma, ispId) {
  const [asteriskSvc, yeastarSvc, asteriskCfg] = await Promise.all([
    prisma.iSPService.findFirst({
      where: { ispId, isDeleted: false, service: { code: 'ASTERISK' } },
      select: { id: true, baseUrl: true, isEnabled: true, isActive: true }
    }).catch(() => null),
    prisma.iSPService.findFirst({
      where: { ispId, isDeleted: false, service: { code: 'YEASTAR' } },
      select: { id: true, baseUrl: true, isEnabled: true, isActive: true }
    }).catch(() => null),
    prisma.asteriskProvisioningConfig.findFirst({
      where: { ispId },
      select: { enabled: true, pbxHost: true, sipPort: true, ariEnabled: true, amiEnabled: true }
    }).catch(() => null)
  ]);

  const asteriskActive = Boolean((asteriskSvc?.isEnabled && asteriskSvc?.isActive) || asteriskCfg?.enabled);
  const yeastarActive = Boolean(yeastarSvc?.isEnabled && yeastarSvc?.isActive);

  // Asterisk is the system default VoIP PBX whenever configured/enabled
  const defaultProvider = asteriskActive ? 'ASTERISK' : yeastarActive ? 'YEASTAR' : 'NONE';
  return {
    defaultProvider,
    asterisk: { configured: Boolean(asteriskSvc || asteriskCfg), active: asteriskActive, baseUrl: asteriskSvc?.baseUrl || null, pbxHost: asteriskCfg?.pbxHost || null, sipPort: asteriskCfg?.sipPort || 5060 },
    yeastar: { configured: Boolean(yeastarSvc), active: yeastarActive, baseUrl: yeastarSvc?.baseUrl || null }
  };
}

async function resolveUserExtension(prisma, ispId, user) {
  const userRow = user?.id
    ? await prisma.user.findFirst({
        where: { id: Number(user.id), ispId, isDeleted: false },
        select: { id: true, name: true, email: true, yeastarExt: true }
      }).catch(() => null)
    : null;
  return {
    userId: userRow?.id || user?.id || null,
    userName: userRow?.name || user?.name || 'User',
    extension: String(userRow?.yeastarExt || user?.yeastarExt || '1002').trim()
  };
}

async function placeVoipCall({ prisma, ispId, user, destination, mode = 'auto', callerExtension = null, talkMode = 'ai', objective = '', customerName = '', context = '', language = '', conversationId = null, agentId = null, scheduledTime = '', emailReportTo = [], attempt = 1 }) {
  let cleanDest = String(destination || '').replace(/[^\d*#+a-zA-Z_-]/g, '').trim();
  let resolvedName = String(customerName || '').trim();
  let resolvedCustomerId = null;

  // If destination is empty or looks like a name instead of digits, look up the customer's phone number
  if (!cleanDest || !/\d{3,}/.test(cleanDest)) {
    const lookup = await resolvePhoneByCustomerName(prisma, ispId, resolvedName || destination);
    if (lookup?.phone) {
      cleanDest = String(lookup.phone).replace(/[^\d*#+]/g, '').trim();
      if (!resolvedName && lookup.fullName) resolvedName = lookup.fullName;
      resolvedCustomerId = lookup.customerId;
    }
  }
  if (!cleanDest) {
    return { dialed: false, error: 'Destination extension or phone number is required.' };
  }

  const emails = extractEmails(emailReportTo);
  const parsedSchedule = parseScheduledTime(scheduledTime);

  // If scheduled for a future local time, persist in DB so it survives server/nodemon restarts
  if (parsedSchedule && !parsedSchedule.immediate) {
    const caller = await resolveUserExtension(prisma, ispId, user);
    const fromExt = String(callerExtension || caller.extension || '1002').trim();
    const scheduledForLocal = parsedSchedule.targetDate.toLocaleString('en-GB', { hour12: false });
    const cleanObjective = String(objective || '').trim() || "Check whether the customer's internet and services are working properly and collect their feedback.";

    startScheduledCallPoller(prisma);
    const saved = await enqueueScheduledCall(prisma, {
      ispId: Number(ispId),
      kind: 'SCHEDULED',
      destination: cleanDest,
      customerName: resolvedName || null,
      customerId: resolvedCustomerId || null,
      fromExtension: fromExt,
      mode,
      talkMode: String(talkMode || 'ai').toLowerCase() === 'human' ? 'human' : 'ai',
      objective: cleanObjective,
      context,
      language,
      emailReportTo: emails,
      conversationId,
      agentId,
      requestedByUserId: caller.userId || 1,
      requestedBy: caller.userName || 'User',
      attempt: Math.max(1, Number(attempt || 1)),
      scheduledFor: parsedSchedule.targetDate.toISOString(),
      scheduledForLocal
    });

    return {
      dialed: false,
      scheduled: true,
      scheduleId: saved.scheduleId,
      provider: 'ASTERISK',
      dialMethod: 'SCHEDULED_AI_SIP_CALL',
      fromExtension: fromExt,
      destination: cleanDest,
      customerName: resolvedName || null,
      scheduledFor: saved.scheduledFor,
      scheduledForLocal,
      delayMinutes: Math.round(parsedSchedule.delayMs / 60000),
      talkMode: saved.talkMode,
      aiObjective: cleanObjective,
      emailReportTo: emails,
      callState: 'SCHEDULED',
      message: `Scheduled real persistent AI voice call to ${resolvedName ? `${resolvedName} (${cleanDest})` : cleanDest} for **${scheduledForLocal}** (local server time). Stored in database so it survives restarts; when the time arrives, the AI agent will call automatically${emails.length ? ` and email the feedback report to ${emails.join(', ')}` : ''}.`
    };
  }

  const voip = await resolveDefaultVoipProvider(prisma, ispId);
  const caller = await resolveUserExtension(prisma, ispId, user);
  const fromExt = String(callerExtension || caller.extension || '1002').trim();

  if (voip.defaultProvider === 'NONE') {
    return { dialed: false, provider: 'NONE', error: 'Neither Asterisk nor Yeastar VoIP is enabled for this ISP.' };
  }

  if (voip.defaultProvider === 'ASTERISK') {
    const useAmiOnly = String(mode || 'auto').toLowerCase() === 'ami' || String(mode || 'auto').toLowerCase() === 'pbx';

    // Primary path: Logged-in user's built-in Asterisk SIP Softphone dialer
    if (!useAmiOnly) {
      try {
        const mgr = getSipClientManager();
        mgr.prisma = prisma;
        const client = mgr.getClient(ispId);

        // Register or switch softphone to the logged-in user's assigned extension
        if (!client.registered || String(client.extension || '') !== fromExt) {
          const cfg = await AsteriskService.getConfig(ispId, prisma).catch(() => null);
          const asteriskSvc = await prisma.iSPService.findFirst({
            where: { ispId, service: { code: 'ASTERISK' } },
            include: { credentials: { where: { isActive: true, isDeleted: false } } }
          }).catch(() => null);
          const sipSecret = asteriskSvc?.credentials?.find(c => c.key === `sip_ext_${fromExt}_secret`)?.value;
          if (cfg?.pbxHost && sipSecret) {
            await client.start({
              pbxHost: cfg.pbxHost,
              sipPort: Number(cfg.sipPort || 5060),
              extension: fromExt,
              secret: sipSecret,
              displayName: caller.userName || `Ext ${fromExt}`
            });
            await new Promise(r => setTimeout(r, 350));
          }
        }

        if (client.registered) {
          // Agent-initiated calls: the AI agent talks to the customer and reports back.
          // talkMode 'human' = just ring from the user's softphone so the staff member talks.
          const humanTalk = String(talkMode || 'ai').toLowerCase() === 'human';
          const aiOpts = humanTalk ? null : {
            objective: String(objective || '').trim() || 'Check whether the customer\'s internet and services are working properly and collect their feedback.',
            customerName: resolvedName || null,
            customerId: resolvedCustomerId || null,
            context: String(context || '').trim() || null,
            language: String(language || '').trim() || null,
            emailReportTo: emails,
            requestedBy: caller.userName,
            requestedByUserId: caller.userId,
            attempt: Math.max(1, Number(attempt || 1)),
            conversationId: conversationId ? Number(conversationId) : null,
            agentId: agentId ? Number(agentId) : null
          };
          const sipState = await client.makeCall(cleanDest, aiOpts ? { ai: aiOpts } : {});
          return {
            dialed: true,
            provider: 'ASTERISK',
            dialMethod: 'SIP_SOFTPHONE',
            talkMode: humanTalk ? 'human' : 'ai',
            aiObjective: aiOpts?.objective || null,
            emailReportTo: emails,
            resultDelivery: aiOpts?.conversationId ? 'auto-posted to this chat when the call ends' : 'ask for an update with getVoipCallLogs',
            fromExtension: client.extension || fromExt,
            destination: cleanDest,
            customerName: resolvedName || null,
            callerUser: caller.userName,
            pbxHost: sipState.pbxHost,
            callId: sipState.activeCall?.callId || null,
            callState: sipState.activeCall?.state || 'CALLING',
            softphoneRegistered: Boolean(sipState.registered),
            message: humanTalk
              ? `Dialing ${cleanDest} from your extension ${client.extension || fromExt}. You will talk to the customer on the softphone.`
              : `Dialing ${cleanDest} from extension ${client.extension || fromExt}. When the customer answers, the AI agent will talk to them about: "${aiOpts.objective}" and report the real outcome back here${emails.length ? ` and email ${emails.join(', ')}` : ''} when the call ends. Do NOT claim any outcome yet.`
          };
        }
      } catch (sipErr) {
        // Fallback cleanly to Asterisk AMI Originate if softphone has active call or cannot register
        const svc = await AsteriskService.create(ispId, prisma).catch(() => null);
        if (svc) {
          const amiRes = await svc.makeCall(fromExt, cleanDest).catch(e => ({ success: false, error: e.message }));
          if (amiRes?.success) {
            return {
              dialed: true,
              provider: 'ASTERISK',
              dialMethod: 'AMI_ORIGINATE_FALLBACK',
              softphoneNote: sipErr.message,
              fromExtension: fromExt,
              destination: cleanDest,
              callerUser: caller.userName,
              pbxHost: voip.asterisk.pbxHost,
              callId: amiRes.data?.actionId || amiRes.data?.id || null,
              callState: 'ORIGINATING',
              message: `Softphone fallback (${sipErr.message}); originated Asterisk call from Ext ${fromExt} to ${cleanDest} via PBX AMI.`
            };
          }
        }
        return {
          dialed: false,
          provider: 'ASTERISK',
          dialMethod: 'SIP_SOFTPHONE',
          fromExtension: fromExt,
          destination: cleanDest,
          error: sipErr.message || 'SIP Softphone call failed'
        };
      }
    }

    // Explicit PBX AMI Originate path
    const svc = await AsteriskService.create(ispId, prisma).catch(() => null);
    if (!svc) {
      return { dialed: false, provider: 'ASTERISK', error: 'Asterisk service client could not initialize.' };
    }
    const amiRes = await svc.makeCall(fromExt, cleanDest).catch(e => ({ success: false, error: e.message }));
    return {
      dialed: Boolean(amiRes?.success),
      provider: 'ASTERISK',
      dialMethod: 'AMI_ORIGINATE',
      fromExtension: fromExt,
      destination: cleanDest,
      callerUser: caller.userName,
      pbxHost: voip.asterisk.pbxHost,
      callId: amiRes?.data?.actionId || amiRes?.data?.id || null,
      callState: amiRes?.success ? 'ORIGINATING' : 'FAILED',
      error: amiRes?.success ? null : (amiRes?.error || 'Asterisk originate failed'),
      message: amiRes?.success
        ? `Originated call from Ext ${fromExt} to ${cleanDest} on default Asterisk PBX (${voip.asterisk.pbxHost}).`
        : (amiRes?.error || 'Asterisk call originate failed')
    };
  }

  return {
    dialed: false,
    provider: voip.defaultProvider,
    fromExtension: fromExt,
    destination: cleanDest,
    error: `Default VoIP provider ${voip.defaultProvider} softphone dialing is not active; enable Asterisk VoIP or initiate via Yeastar panel.`
  };
}

async function listVoipExtensionsStatus({ prisma, ispId, user }) {
  const [voip, caller, dbExts] = await Promise.all([
    resolveDefaultVoipProvider(prisma, ispId),
    resolveUserExtension(prisma, ispId, user),
    prisma.asteriskExtension.findMany({
      where: { ispId, isActive: true, isDeleted: false },
      select: { id: true, extensionNumber: true, displayName: true, status: true, registered: true, context: true },
      orderBy: { extensionNumber: 'asc' }
    }).catch(() => [])
  ]);

  let liveExtensions = [];
  if (voip.defaultProvider === 'ASTERISK') {
    try {
      const svc = await AsteriskService.create(ispId, prisma);
      const res = await svc.listExtensions();
      if (Array.isArray(res?.data)) liveExtensions = res.data;
    } catch (_) {}
  }

  const mgr = getSipClientManager();
  const sipStatus = mgr.getClient(ispId)?.getPublicState?.() || null;

  return {
    defaultProvider: voip.defaultProvider,
    loggedInUserExtension: caller.extension,
    loggedInUser: caller.userName,
    softphone: sipStatus
      ? {
          extension: sipStatus.extension,
          registered: sipStatus.registered,
          registerState: sipStatus.registerState,
          pbxHost: sipStatus.pbxHost,
          activeCall: sipStatus.activeCall
        }
      : null,
    extensions: liveExtensions.length ? liveExtensions : dbExts,
    dbExtensions: dbExts
  };
}

async function listVoipCallLogs({ prisma, ispId, limit = 15, search = '' }) {
  const voip = await resolveDefaultVoipProvider(prisma, ispId);
  const cleanSearch = String(search || '').trim();
  const digits = cleanSearch.replace(/\D/g, '');
  const matchPhone = (val) => {
    if (!cleanSearch) return true;
    const s = String(val || '').toLowerCase();
    if (s.includes(cleanSearch.toLowerCase())) return true;
    if (digits && s.replace(/\D/g, '').includes(digits)) return true;
    return false;
  };

  const mgr = getSipClientManager();
  const sipClient = mgr.getClient(ispId);
  const sipState = sipClient?.getPublicState?.() || null;
  const activeCall = sipState?.activeCall && matchPhone(sipState.activeCall.remoteNumber)
    ? {
        ...sipState.activeCall,
        transcript: Array.isArray(sipClient?.currentCall?.transcript) ? sipClient.currentCall.transcript : [],
      }
    : null;
  const recentSoftphoneCalls = (Array.isArray(sipClient?.recentCalls) ? sipClient.recentCalls : [])
    .filter((c) => matchPhone(c.remoteNumber) || matchPhone(c.callId))
    .slice(0, Math.min(20, Math.max(5, Number(limit || 15))));

  const logs = await prisma.asteriskCallLog.findMany({
    where: {
      ispId,
      ...(cleanSearch ? { OR: [{ caller: { contains: cleanSearch } }, { called: { contains: cleanSearch } }] } : {})
    },
    orderBy: { startTime: 'desc' },
    take: Math.min(50, Math.max(5, Number(limit || 15) || 15))
  }).catch(() => []);

  const latestCall = recentSoftphoneCalls[0] || (logs[0]
    ? {
        callId: logs[0].callid,
        direction: logs[0].direction,
        remoteNumber: logs[0].direction === 'inbound' ? logs[0].caller : logs[0].called,
        disposition: logs[0].status,
        answered: String(logs[0].status || '').toUpperCase() === 'ANSWERED' && Number(logs[0].duration || 0) > 0,
        durationSec: Number(logs[0].duration || 0),
        transcript: [],
        startedAt: logs[0].startTime,
        endedAt: logs[0].endTime,
      }
    : null);

  const scheduledCalls = await listScheduledVoipCalls(prisma, ispId, cleanSearch);

  let agentGuidance = 'No recent call record found for this query.';
  if (activeCall) {
    agentGuidance = activeCall.aiHandled
      ? `Call to ${activeCall.remoteNumber} is LIVE and the AI voice agent is talking to the customer right now (state ${activeCall.state}). Tell the user the conversation is in progress and the result will be posted when it ends. Do not invent feedback.`
      : `Call to ${activeCall.remoteNumber} is currently ${activeCall.state} (live in progress, ${activeCall.state === 'ESTABLISHED' ? 'answered' : 'not answered yet'}). Report the live status to the user. Do not invent feedback.`;
  } else if (scheduledCalls.length > 0) {
    const s = scheduledCalls[0];
    agentGuidance = `A scheduled AI call to ${s.customerName ? `${s.customerName} (${s.destination})` : s.destination} is PENDING for ${s.scheduledForLocal} (Status: ${s.status}). Inform the user it has not dialed yet and is scheduled for ${s.scheduledForLocal}. Do NOT confuse this with any other customer's call.`;
  } else if (latestCall) {
    if (!latestCall.answered || Number(latestCall.durationSec || 0) <= 0) {
      agentGuidance = `Customer (${latestCall.remoteNumber}) did NOT pick up / answer the call (Status: ${latestCall.disposition || 'NO_ANSWER'}, Duration: 0s). Clearly inform the user that the customer did not receive the call. Do NOT ask the user whether to call again: the retry decision is taken automatically by Manager AI (within call policy) and CEO AI (after the limit) and is posted in the chat. Report that decision if available.`;
    } else if (latestCall.aiOutcome?.summary) {
      const o = latestCall.aiOutcome;
      agentGuidance = `Customer (${latestCall.remoteNumber}) ANSWERED (${latestCall.durationSec}s) and spoke with the AI voice agent. Recorded outcome: internetWorking=${o.internetWorking || 'unknown'}; customer said: "${o.customerFeedback || ''}"; summary: ${o.summary}${o.followUpNeeded ? `; follow-up needed: ${o.followUpNote || 'yes'}` : ''}. Report exactly this to the user; do not substitute system/NOC data for what the customer said.`;
    } else if (Array.isArray(latestCall.transcript) && latestCall.transcript.length > 0) {
      agentGuidance = `Customer (${latestCall.remoteNumber}) ANSWERED the call (${latestCall.durationSec}s). Report the exact conversation feedback from the transcript to the user.`;
    } else {
      agentGuidance = `Customer (${latestCall.remoteNumber}) ANSWERED the call (${latestCall.durationSec}s), and the call has ended, but no conversation was captured. Say so honestly; the retry decision is handled automatically by Manager AI / CEO AI and posted in the chat (do not ask the user).`;
    }
  }

  return {
    defaultProvider: voip.defaultProvider,
    activeCall,
    scheduledCalls,
    latestMatchingCall: latestCall,
    agentGuidance,
    recentSoftphoneCalls,
    totalReturned: logs.length,
    logs
  };
}

module.exports = {
  resolveDefaultVoipProvider,
  resolveUserExtension,
  placeVoipCall,
  listVoipExtensionsStatus,
  listVoipCallLogs,
  listScheduledVoipCalls,
  parseScheduledTime,
  extractEmails
};

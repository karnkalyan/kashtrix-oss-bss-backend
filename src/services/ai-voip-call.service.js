const AsteriskService = require('./asterisk.service');
const { getSipClientManager } = require('./sip-client.service');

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

async function placeVoipCall({ prisma, ispId, user, destination, mode = 'auto', callerExtension = null }) {
  const cleanDest = String(destination || '').replace(/[^\d*#+a-zA-Z_-]/g, '').trim();
  if (!cleanDest) {
    return { dialed: false, error: 'Destination extension or phone number is required.' };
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
          const sipState = await client.makeCall(cleanDest);
          return {
            dialed: true,
            provider: 'ASTERISK',
            dialMethod: 'SIP_SOFTPHONE',
            fromExtension: client.extension || fromExt,
            destination: cleanDest,
            callerUser: caller.userName,
            pbxHost: sipState.pbxHost,
            callId: sipState.activeCall?.callId || null,
            callState: sipState.activeCall?.state || 'CALLING',
            softphoneRegistered: Boolean(sipState.registered),
            message: `Dialing ${cleanDest} from logged-in user extension ${client.extension || fromExt} via Asterisk SIP Softphone (${sipState.pbxHost}).`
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

  let agentGuidance = 'No recent call record found for this query.';
  if (activeCall) {
    agentGuidance = `Call to ${activeCall.remoteNumber} is currently ${activeCall.state} (live in progress). Report the live status to the user.`;
  } else if (latestCall) {
    if (!latestCall.answered || Number(latestCall.durationSec || 0) <= 0) {
      agentGuidance = `Customer (${latestCall.remoteNumber}) did NOT pick up / answer the call (Status: ${latestCall.disposition || 'NO_ANSWER'}, Duration: 0s). Clearly inform the user that the customer did not receive the call, and explicitly ask if the user wants you to call them again.`;
    } else if (Array.isArray(latestCall.transcript) && latestCall.transcript.length > 0) {
      agentGuidance = `Customer (${latestCall.remoteNumber}) ANSWERED the call (${latestCall.durationSec}s). Report the exact conversation feedback from the transcript to the user.`;
    } else {
      agentGuidance = `Customer (${latestCall.remoteNumber}) ANSWERED the call (${latestCall.durationSec}s), and the call has ended. Report the answered status and duration accurately.`;
    }
  }

  return {
    defaultProvider: voip.defaultProvider,
    activeCall,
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
  listVoipCallLogs
};

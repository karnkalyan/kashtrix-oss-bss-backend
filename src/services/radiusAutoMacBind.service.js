const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const MAC_REGEX = /([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}|[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}|[0-9a-f]{12})/i;

function normalizeMac(raw) {
  if (!raw) return null;
  const match = String(raw).trim().match(MAC_REGEX);
  if (!match) return null;
  const hex = match[1].replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return null;
  return hex.match(/.{2}/g).join(':');
}

function getSessionStartMs(s) {
  const raw = s?.acctstarttime || s?.acctStartTime || s?.startTime || s?.createdAt;
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const ms = new Date(raw).getTime();
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms;
}

// Per-ISP cache of already-verified users so we don't spam radcheck every 20s.
// Refreshed every 10 minutes so manual MAC Reset/Unbind takes effect cleanly.
const verifiedCache = new Map(); // key: `${ispId}:${username}` -> { boundMac, hasSimUse, ts }
const CACHE_TTL_MS = 10 * 60 * 1000;
let isRunning = false;

async function syncAutoMacBindForIsp(ispId, prisma) {
  const client = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, Number(ispId)).catch(() => null);
  if (!client || typeof client.getActiveSessions !== 'function') return;

  const rawSessions = await client.getActiveSessions(100000).catch(() => []);
  const sessions = Array.isArray(rawSessions)
    ? rawSessions
    : (Array.isArray(rawSessions?.sessions) ? rawSessions.sessions : (Array.isArray(rawSessions?.data) ? rawSessions.data : []));
  if (!sessions.length) return;

  // Group active sessions by username, sorted oldest-first (true first connection first)
  const byUser = new Map();
  for (const s of sessions) {
    const uname = String(s?.username || s?.userName || '').trim();
    if (!uname) continue;
    if (!byUser.has(uname)) byUser.set(uname, []);
    byUser.get(uname).push(s);
  }

  const now = Date.now();
  let checksThisTick = 0;
  const MAX_CHECKS_PER_TICK = 40; // Keep each 20s tick lightweight

  for (const [username, userSessions] of byUser.entries()) {
    // Sort oldest-first
    userSessions.sort((a, b) => {
      const diff = getSessionStartMs(a) - getSessionStartMs(b);
      if (diff !== 0) return diff;
      return (Number(a?.radacctid ?? a?.id ?? 0) || 0) - (Number(b?.radacctid ?? b?.id ?? 0) || 0);
    });

    const cacheKey = `${ispId}:${username.toLowerCase()}`;
    const cached = verifiedCache.get(cacheKey);
    const hasDuplicateSessions = userSessions.length > 1;

    if (cached && !hasDuplicateSessions && (now - cached.ts) < CACHE_TTL_MS) {
      continue;
    }

    if (checksThisTick >= MAX_CHECKS_PER_TICK && !hasDuplicateSessions) {
      continue;
    }
    checksThisTick++;

    try {
      const rawChecks = await client.getRadcheckByUsername(username).catch(() => []);
      const checks = Array.isArray(rawChecks) ? rawChecks : (Array.isArray(rawChecks?.data) ? rawChecks.data : []);

      const existingMacEntry = checks.find(c => String(c?.attribute || '').trim().toLowerCase() === 'calling-station-id');
      const existingSimEntry = checks.find(c => String(c?.attribute || '').trim().toLowerCase() === 'simultaneous-use');

      let boundMac = normalizeMac(existingMacEntry?.value);

      // 1. Ensure Simultaneous-Use := 1 exists
      if (!existingSimEntry) {
        await client.createRadcheck({
          username,
          attribute: 'Simultaneous-Use',
          op: ':=',
          value: '1'
        }).catch(() => {});
      }

      // 2. Auto-bind TRUE FIRST (oldest) PPPoE MAC if not bound yet
      if (!boundMac) {
        const firstMac = userSessions
          .map(s => normalizeMac(s?.callingstationid || s?.callingStationId))
          .find(Boolean);

        if (firstMac) {
          await client.createRadcheck({
            username,
            attribute: 'Calling-Station-Id',
            op: '==',
            value: firstMac
          });
          boundMac = firstMac;
          console.log(`[RADIUS AUTO-MAC] Locked first MAC ${firstMac} for ${username} (ISP #${ispId})`);
        }
      }

      // 3. If user somehow has >1 simultaneous active session, disconnect the extra/mismatched one(s)
      if (hasDuplicateSessions && boundMac && typeof client.disconnectBySessionId === 'function') {
        let keptOne = false;
        for (const s of userSessions) {
          const sMac = normalizeMac(s?.callingstationid || s?.callingStationId);
          const sid = s?.acctsessionid || s?.acctSessionId || s?.sessionId;
          if (!sid) continue;
          if (sMac === boundMac && !keptOne) {
            keptOne = true;
            continue;
          }
          // Disconnect mismatched or duplicate session
          await client.disconnectBySessionId(sid).catch(() => {});
          console.log(`[RADIUS AUTO-MAC] Disconnected duplicate/mismatched session ${sid} (MAC ${sMac || 'unknown'}) for ${username} (bound=${boundMac})`);
        }
      }

      verifiedCache.set(cacheKey, { boundMac, hasSimUse: true, ts: now });
    } catch (err) {
      // Non-fatal; retry on next tick
    }
  }
}

function startAutoRadiusMacBindPoller(prisma, intervalMs = 20000) {
  const run = async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const isps = await prisma.iSP.findMany({ select: { id: true } });
      for (const isp of isps) {
        await syncAutoMacBindForIsp(isp.id, prisma);
      }
    } catch (err) {
      console.warn('[RADIUS AUTO-MAC] Poller error:', err?.message || err);
    } finally {
      isRunning = false;
    }
  };

  // Start after short 15s delay so server boot is unaffected
  const initialTimer = setTimeout(run, 15000);
  if (initialTimer.unref) initialTimer.unref();

  const timer = setInterval(run, intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  syncAutoMacBindForIsp,
  startAutoRadiusMacBindPoller
};

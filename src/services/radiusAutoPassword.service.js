const bcrypt = require('bcrypt');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const AUTO_UPDATE_SETTING_KEYS = ['auto_update_radius_password', 'autoUpdateRadiusPassword'];

/**
 * Check if the auto update radius password setting is enabled in Master Settings (ISPSettings)
 */
async function isAutoRadiusPasswordEnabled(ispId, prisma) {
  try {
    const setting = await prisma.iSPSettings.findFirst({
      where: {
        ispId: Number(ispId) || 1,
        key: { in: AUTO_UPDATE_SETTING_KEYS }
      }
    });

    if (!setting) return false;
    const val = String(setting.value || '').trim().toLowerCase();
    return val === 'true' || val === '1' || val === 'enable' || val === 'enabled';
  } catch (error) {
    console.error(`[RADIUS AUTO-PWD] Failed to check master setting for ISP ${ispId}:`, error.message);
    return false;
  }
}

/**
 * Sync & update customer passwords from recent rejected dial-in attempts in FreeRADIUS (radpostauth)
 */
async function syncRejectedDialInPasswords(ispId, prisma, options = {}) {
  const targetIspId = Number(ispId) || 1;
  const { forceResync = false, limit = 5000, disconnectSession = true } = options || {};
  const enabled = await isAutoRadiusPasswordEnabled(targetIspId, prisma);

  if (!enabled && !forceResync) {
    return {
      success: true,
      enabled: false,
      message: 'Auto-update RADIUS password option is disabled in Master Settings.',
      updatedUsersCount: 0,
      updatedUsers: []
    };
  }

  try {
    const radiusClient = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, targetIspId).catch(() => null);
    if (!radiusClient) {
      return {
        success: false,
        enabled,
        message: `Radius service is not configured or reachable for ISP #${targetIspId}`,
        updatedUsersCount: 0,
        updatedUsers: []
      };
    }

    // Fetch radpostauth records with offset pagination (handles RADIUS API 1000-row caps and large/all limits)
    const maxRows = (limit === 'all' || Number(limit) === 0) ? Infinity : Math.max(1, Number(limit) || 5000);
    const postAuthLogs = [];
    const seenFirstIds = new Set();
    let offset = 0;
    const pageSize = Math.min(1000, maxRows);
    while (postAuthLogs.length < maxRows) {
      const page = await radiusClient.getRadpostauthlimit(pageSize, offset).catch(() => []);
      if (!Array.isArray(page) || page.length === 0) break;
      const firstId = page[0]?.id;
      if (firstId !== undefined && seenFirstIds.has(firstId)) break;
      if (firstId !== undefined) seenFirstIds.add(firstId);
      postAuthLogs.push(...page);
      offset += page.length;
    }
    if (postAuthLogs.length === 0 && forceResync) {
      const fallback = await radiusClient.getRadpostauth().catch(() => []);
      if (Array.isArray(fallback)) postAuthLogs.push(...fallback);
    }
    if (!Array.isArray(postAuthLogs) || postAuthLogs.length === 0) {
      return {
        success: true,
        enabled,
        message: 'No postauth records found to reconcile.',
        updatedUsersCount: 0,
        updatedUsers: []
      };
    }

    // Filter logs that contain a dialed password and username
    const candidateLogs = postAuthLogs.filter(log => {
      const reply = String(log.reply || '').toLowerCase();
      const pass = String(log.pass || log.password || '').trim();
      const user = String(log.username || '').trim();
      if (!pass || !user) return false;
      if (forceResync) return true;
      return reply.includes('reject') || reply === 'access-reject';
    });

    if (candidateLogs.length === 0) {
      return {
        success: true,
        enabled,
        message: 'No authentication records with dialed passwords found.',
        updatedUsersCount: 0,
        updatedUsers: []
      };
    }

    // Group by username and take the newest attempt (latest authdate or highest numeric ID)
    const latestAttemptByUser = new Map();
    for (const log of candidateLogs) {
      const username = String(log.username).trim();
      const existing = latestAttemptByUser.get(username);
      if (!existing) {
        latestAttemptByUser.set(username, log);
        continue;
      }
      const logTime = log.authdate ? new Date(log.authdate).getTime() : 0;
      const existingTime = existing.authdate ? new Date(existing.authdate).getTime() : 0;
      const logId = Number(log.id || 0);
      const existingId = Number(existing.id || 0);
      if (logTime > existingTime || (logTime === existingTime && logId > existingId)) {
        latestAttemptByUser.set(username, log);
      }
    }

    // Batch-load all matching ConnectionUsers in 1 DB query
    const candidateUsernames = Array.from(latestAttemptByUser.keys());
    const connectionUsers = await prisma.ConnectionUser.findMany({
      where: {
        username: { in: candidateUsernames },
        ...(targetIspId ? { ispId: targetIspId } : {}),
        isDeleted: false
      },
      include: { customer: true }
    });
    const cuByUsername = new Map(connectionUsers.map(cu => [cu.username, cu]));

    const usersToUpdate = [];
    for (const [username, log] of latestAttemptByUser.entries()) {
      const dialedPassword = String(log.pass || log.password || '').trim();
      if (!dialedPassword) continue;
      const connectionUser = cuByUsername.get(username);
      if (!connectionUser || connectionUser.password === dialedPassword) continue;
      usersToUpdate.push({ username, dialedPassword, connectionUser });
    }

    if (usersToUpdate.length === 0) {
      return {
        success: true,
        enabled,
        totalRejectionsScanned: candidateLogs.length,
        updatedUsersCount: 0,
        updatedUsers: []
      };
    }

    // Pre-fetch radcheck once in bulk when updating multiple users (avoids N * 80k radcheck scans)
    const radcheckByUser = new Map();
    if (usersToUpdate.length > 5) {
      let rcOffset = 0;
      const rcSeen = new Set();
      while (true) {
        const page = await radiusClient.getRadcheck(1000, rcOffset).catch(() => []);
        if (!Array.isArray(page) || page.length === 0) break;
        const firstId = page[0]?.id;
        if (firstId !== undefined && rcSeen.has(firstId)) break;
        if (firstId !== undefined) rcSeen.add(firstId);
        for (const entry of page) {
          if (!entry?.username) continue;
          if (!radcheckByUser.has(entry.username)) radcheckByUser.set(entry.username, []);
          radcheckByUser.get(entry.username).push(entry);
        }
        rcOffset += page.length;
      }
    }

    // Pre-fetch portal users in 1 DB query
    const customerIds = Array.from(new Set(usersToUpdate.map(u => u.connectionUser.customerId).filter(Boolean)));
    const portalUsers = customerIds.length > 0
      ? await prisma.User.findMany({ where: { customerId: { in: customerIds } } }).catch(() => [])
      : [];
    const portalUserByCustomerId = new Map(portalUsers.map(u => [u.customerId, u]));

    const updatedUsers = [];
    const BATCH_SIZE = 15;
    const totalToUpdate = usersToUpdate.length;
    const startedAt = Date.now();
    const formatDuration = (ms) => {
      const totalSec = Math.max(0, Math.round(ms / 1000));
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
    };

    console.log(`[RADIUS AUTO-PWD] Found ${totalToUpdate} user(s) to update. Starting batch updates...`);

    for (let i = 0; i < totalToUpdate; i += BATCH_SIZE) {
      const batch = usersToUpdate.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async ({ username, dialedPassword, connectionUser }) => {
          console.log(`[RADIUS AUTO-PWD] Capturing new password for user '${username}' (Old: '${connectionUser.password}' -> Dialed: '${dialedPassword}')`);

          // 1. Update ConnectionUser in DB
          await prisma.ConnectionUser.update({
            where: { id: connectionUser.id },
            data: {
              password: dialedPassword,
              updatedAt: new Date()
            }
          });

          // 2. Update FreeRADIUS radcheck password using pre-fetched map (or direct lookup for small batches)
          try {
            const entries = usersToUpdate.length > 5
              ? (radcheckByUser.get(username) || [])
              : await radiusClient.getRadcheckByUsername(username).catch(() => []);
            const passwordEntries = entries.filter(
              e => ['cleartext-password', 'user-password', 'md5-password', 'password'].includes(String(e.attribute || '').toLowerCase())
            );
            if (passwordEntries.length > 0) {
              const [primary, ...duplicates] = passwordEntries;
              await radiusClient.updateRadcheck(primary.id, {
                username,
                attribute: 'Cleartext-Password',
                op: ':=',
                value: dialedPassword
              });
              for (const dup of duplicates) {
                if (dup?.id) await radiusClient.deleteRadcheck(dup.id).catch(() => {});
              }
            } else {
              await radiusClient.createRadcheck({
                username,
                attribute: 'Cleartext-Password',
                op: ':=',
                value: dialedPassword
              });
            }
          } catch (err) {
            console.warn(`[RADIUS AUTO-PWD] Note: radcheck update for '${username}':`, err.message);
          }

          // 2b. Disconnect active/stale session so NAS/PPP reconnects with the new password and gets Access-Accept
          let disconnected = false;
          if (disconnectSession) {
            try {
              if (typeof radiusClient.disconnectUserSession === 'function') {
                await radiusClient.disconnectUserSession(username);
              } else {
                await radiusClient.sendCoA(username, { action: 'disconnect' });
              }
              disconnected = true;
            } catch (discErr) {
              console.warn(`[RADIUS AUTO-PWD] Note: disconnect session for '${username}':`, discErr.message);
            }
          }

          // 3. Update Portal User password hash if exists
          try {
            const portalUser = connectionUser.customerId ? portalUserByCustomerId.get(connectionUser.customerId) : null;
            if (portalUser) {
              const passwordHash = await bcrypt.hash(dialedPassword, 10);
              await prisma.User.update({
                where: { id: portalUser.id },
                data: {
                  passwordHash,
                  updatedAt: new Date()
                }
              });
            }
          } catch (usrErr) {
            console.warn(`[RADIUS AUTO-PWD] Portal password update note for '${username}':`, usrErr.message);
          }

          updatedUsers.push({
            username,
            customerId: connectionUser.customerId,
            customerUniqueId: connectionUser.customer?.customerUniqueId || null,
            dialedPassword,
            disconnected,
            updatedAt: new Date().toISOString()
          });
        })
      );

      const done = Math.min(i + batch.length, totalToUpdate);
      const elapsedMs = Date.now() - startedAt;
      const pct = ((done / totalToUpdate) * 100).toFixed(1);
      const etaMs = done > 0 ? (elapsedMs / done) * (totalToUpdate - done) : 0;
      console.log(
        `[RADIUS AUTO-PWD] Progress: ${done}/${totalToUpdate} (${pct}%) | Elapsed: ${formatDuration(elapsedMs)} | ETA: ${formatDuration(etaMs)}`
      );
    }

    return {
      success: true,
      enabled,
      totalRejectionsScanned: candidateLogs.length,
      updatedUsersCount: updatedUsers.length,
      updatedUsers
    };
  } catch (error) {
    console.error('[RADIUS AUTO-PWD] Error during auto reconciliation:', error);
    return {
      success: false,
      enabled,
      error: error.message
    };
  }
}

/**
 * Handle live real-time FreeRADIUS REST webhook (rlm_rest authorize / post-auth)
 */
async function handleLiveRadiusAuthHook(payload, prisma) {
  const {
    username,
    password,
    pass,
    reply,
    callingStationId,
    nasIp,
    ispId = 1
  } = payload || {};

  const dialedPassword = String(password || pass || '').trim();
  const rawUsername = String(username || '').trim();

  if (!rawUsername || !dialedPassword) {
    return {
      success: false,
      status: 'error',
      message: 'Username and dialed password are required'
    };
  }

  const enabled = await isAutoRadiusPasswordEnabled(ispId, prisma);
  if (!enabled) {
    return {
      success: true,
      enabled: false,
      status: 'ignored',
      message: 'Auto-update RADIUS password option is disabled in Master Settings.'
    };
  }

  const connectionUser = await prisma.ConnectionUser.findFirst({
    where: {
      username: rawUsername,
      isDeleted: false
    },
    include: {
      customer: {
        include: {
          subscribedPkg: {
            include: { packagePlanDetails: true }
          }
        }
      }
    }
  });

  if (!connectionUser) {
    return {
      success: false,
      status: 'not_found',
      message: `Connection user '${rawUsername}' not found in database.`
    };
  }

  // Update password in DB & RADIUS
  if (connectionUser.password !== dialedPassword) {
    await prisma.ConnectionUser.update({
      where: { id: connectionUser.id },
      data: {
        password: dialedPassword,
        updatedAt: new Date()
      }
    });

    const radiusClient = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, connectionUser.ispId || ispId).catch(() => null);
    if (radiusClient) {
      await radiusClient.updateUserPassword(rawUsername, dialedPassword).catch(() => {});
      if (typeof radiusClient.disconnectUserSession === 'function') {
        await radiusClient.disconnectUserSession(rawUsername).catch(() => {});
      } else {
        await radiusClient.sendCoA(rawUsername, { action: 'disconnect' }).catch(() => {});
      }
    }

    try {
      if (connectionUser.customerId) {
        const portalUser = await prisma.User.findFirst({
          where: { customerId: connectionUser.customerId }
        });
        if (portalUser) {
          const passwordHash = await bcrypt.hash(dialedPassword, 10);
          await prisma.User.update({
            where: { id: portalUser.id },
            data: {
              passwordHash,
              updatedAt: new Date()
            }
          });
        }
      }
    } catch (_) {}

    console.log(`[RADIUS AUTO-PWD HOOK] Real-time updated password for '${rawUsername}' to '${dialedPassword}'`);
  }

  // Return FreeRADIUS rlm_rest response allowing immediate connection
  const planCode = connectionUser.customer?.subscribedPkg?.packagePlanDetails?.planCode || 'DEFAULT';
  return {
    success: true,
    status: 'accepted',
    control: {
      'Auth-Type': 'Accept'
    },
    reply: {
      'Mikrotik-Group': planCode,
      'Filter-Id': planCode
    },
    message: `User '${rawUsername}' password synchronized and authenticated.`
  };
}

/**
 * Start periodic background sync worker
 */
let pollerIntervalId = null;

function startAutoRadiusPasswordPoller(prisma, intervalMs = 15000) {
  if (pollerIntervalId) {
    clearInterval(pollerIntervalId);
  }

  pollerIntervalId = setInterval(async () => {
    try {
      const isps = await prisma.iSP.findMany({
        where: { isActive: true, isDeleted: false },
        select: { id: true }
      }).catch(() => [{ id: 1 }]);

      for (const isp of isps) {
        const enabled = await isAutoRadiusPasswordEnabled(isp.id, prisma);
        if (enabled) {
          await syncRejectedDialInPasswords(isp.id, prisma).catch(() => {});
        }
      }
    } catch (err) {
      // Quiet poll error
    }
  }, intervalMs);

  pollerIntervalId.unref();
  console.log(`[RADIUS AUTO-PWD] Background auto-update sync service initialized (interval: ${intervalMs}ms)`);
}

module.exports = {
  isAutoRadiusPasswordEnabled,
  syncRejectedDialInPasswords,
  handleLiveRadiusAuthHook,
  startAutoRadiusPasswordPoller
};

const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const INVALID_VALUES = new Set(['', 'null', 'undefined', 'n/a', '******', '********']);

function readGenieValue(node) {
  if (node == null) return '';
  if (typeof node === 'object' && '_value' in node) {
    return String(node._value ?? '').trim();
  }
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return String(node).trim();
  }
  return '';
}

function extractPppoeCredentialsFromGenieDevice(device) {
  const creds = [];
  if (!device || typeof device !== 'object') return creds;

  const wanDevices = device?.InternetGatewayDevice?.WANDevice || {};
  for (const wanKey of Object.keys(wanDevices)) {
    if (wanKey.startsWith('_')) continue;
    const connDevices = wanDevices[wanKey]?.WANConnectionDevice || {};
    for (const wcdKey of Object.keys(connDevices)) {
      if (wcdKey.startsWith('_')) continue;
      const pppConns = connDevices[wcdKey]?.WANPPPConnection || {};
      for (const pppKey of Object.keys(pppConns)) {
        if (pppKey.startsWith('_')) continue;
        const ppp = pppConns[pppKey];
        const username = readGenieValue(ppp?.Username);
        const password = readGenieValue(ppp?.Password);
        if (username && password && !INVALID_VALUES.has(password.toLowerCase())) {
          creds.push({ username, password });
        }
      }
    }
  }

  // TR-181 fallback: Device.PPP.Interface.*
  const pppIfaces = device?.Device?.PPP?.Interface || {};
  for (const ifaceKey of Object.keys(pppIfaces)) {
    if (ifaceKey.startsWith('_')) continue;
    const iface = pppIfaces[ifaceKey];
    const username = readGenieValue(iface?.Username);
    const password = readGenieValue(iface?.Password);
    if (username && password && !INVALID_VALUES.has(password.toLowerCase())) {
      creds.push({ username, password });
    }
  }

  return creds;
}

/**
 * Fetch all ONT PPPoE passwords from GenieACS and sync to local DB (ConnectionUser) + FreeRADIUS (radcheck).
 */
async function syncOntPasswordsToRadiusAndDb(ispId, prisma, options = {}) {
  const targetIspId = Number(ispId) || 1;
  const { disconnectSession = false, serialNumber = null, limit = 0 } = options || {};

  const [genieClient, radiusClient] = await Promise.all([
    ServiceFactory.getClient(SERVICE_CODES.GENIEACS, targetIspId).catch(() => null),
    ServiceFactory.getClient(SERVICE_CODES.RADIUS, targetIspId).catch(() => null),
  ]);

  if (!genieClient) {
    return { success: false, error: `GenieACS service not configured for ISP #${targetIspId}` };
  }
  if (!radiusClient) {
    return { success: false, error: `RADIUS service not configured for ISP #${targetIspId}` };
  }

  const deviceWhere = {
    serialNumber: serialNumber ? String(serialNumber).trim() : { not: null },
    customer: { ispId: targetIspId, isDeleted: false },
  };

  const devices = await prisma.customerDevice.findMany({
    where: deviceWhere,
    ...(limit > 0 ? { take: Number(limit) } : {}),
    include: {
      customer: {
        include: {
          connectionUsers: { where: { isDeleted: false } },
        },
      },
    },
  });

  const validDevices = devices.filter((d) => {
    const s = String(d.serialNumber || '').trim();
    return s && !INVALID_VALUES.has(s.toLowerCase());
  });

  let scanned = 0;
  let updatedCount = 0;
  let skippedNoCreds = 0;
  let failedCount = 0;
  const updatedUsers = [];

  const projection = '_id,_deviceId,InternetGatewayDevice.WANDevice,Device.PPP';
  const totalDevices = validDevices.length;
  const startedAt = Date.now();
  const formatDuration = (ms) => {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };
  console.log(`[ONT PWD SYNC] Scanning ${totalDevices} ONT device(s)...`);

  for (let i = 0; i < totalDevices; i += 10) {
    const batch = validDevices.slice(i, i + 10);
    await Promise.all(
      batch.map(async (dev) => {
        scanned++;
        const serial = String(dev.serialNumber).trim();
        try {
          const genieDevice = await genieClient.getDeviceBySerial(serial, { projection }).catch(() => null);
          if (!genieDevice) {
            skippedNoCreds++;
            return;
          }

          const creds = extractPppoeCredentialsFromGenieDevice(genieDevice);
          if (creds.length === 0) {
            skippedNoCreds++;
            return;
          }

          const customerUsers = dev.customer?.connectionUsers || [];
          for (const cred of creds) {
            let targetUser = customerUsers.find(
              (cu) => String(cu.username || '').trim().toLowerCase() === cred.username.toLowerCase()
            );
            if (!targetUser) {
              targetUser = await prisma.connectionUser.findFirst({
                where: {
                  username: cred.username,
                  ispId: targetIspId,
                  isDeleted: false,
                },
              });
            }
            if (!targetUser && customerUsers.length === 1) {
              targetUser = customerUsers[0];
            }
            if (!targetUser) continue;

            const dbChanged = targetUser.password !== cred.password;
            if (dbChanged) {
              await prisma.connectionUser.update({
                where: { id: targetUser.id },
                data: { password: cred.password, updatedAt: new Date() },
              });
            }

            await radiusClient.updateUserPassword(targetUser.username, cred.password);

            if (disconnectSession && dbChanged) {
              await radiusClient.sendCoA(targetUser.username, { action: 'disconnect' }).catch(() => {});
            }

            updatedCount++;
            updatedUsers.push({
              username: targetUser.username,
              serialNumber: serial,
              customerId: targetUser.customerId,
              dbUpdated: dbChanged,
            });
          }
        } catch (err) {
          failedCount++;
          console.warn(`[ONT PWD SYNC] Failed for serial ${serial}: ${err.message}`);
        }
      })
    );
    const elapsedMs = Date.now() - startedAt;
    const pct = totalDevices > 0 ? ((scanned / totalDevices) * 100).toFixed(1) : '100.0';
    const etaMs = scanned > 0 ? (elapsedMs / scanned) * (totalDevices - scanned) : 0;
    console.log(
      `[ONT PWD SYNC] Progress: ${scanned}/${totalDevices} (${pct}%) | Updated: ${updatedCount} | Elapsed: ${formatDuration(elapsedMs)} | ETA: ${formatDuration(etaMs)}`
    );
  }

  return {
    success: true,
    ispId: targetIspId,
    scannedDevices: scanned,
    updatedCount,
    skippedNoCreds,
    failedCount,
    updatedUsers,
  };
}

/**
 * Deduplicate radcheck, radusergroup, and radgroupreply in FreeRADIUS, keeping the latest row (highest id).
 */
async function deduplicateRadiusEntriesForIsp(ispId, options = {}) {
  const targetIspId = Number(ispId) || 1;
  const dryRun = options?.dryRun === true;
  const client = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, targetIspId);
  if (!client) {
    throw new Error(`RADIUS service not configured for ISP #${targetIspId}`);
  }

  const fetchAllPages = async (fetchPage) => {
    const rows = [];
    const seenFirstIds = new Set();
    let offset = 0;
    const limit = 1000;
    while (true) {
      const page = await fetchPage(limit, offset);
      if (!Array.isArray(page) || page.length === 0) break;
      const firstId = page[0]?.id;
      if (firstId !== undefined && seenFirstIds.has(firstId)) break;
      if (firstId !== undefined) seenFirstIds.add(firstId);
      rows.push(...page);
      offset += page.length;
    }
    return rows;
  };

  const findDuplicatesToDelete = (rows, keyFn) => {
    const groups = new Map();
    for (const row of rows) {
      if (!row || row.id == null) continue;
      const key = keyFn(row);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const toDelete = [];
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => Number(b.id) - Number(a.id));
      toDelete.push(...list.slice(1));
    }
    return toDelete;
  };

  const deleteInBatches = async (rows, deleteFn) => {
    if (dryRun || rows.length === 0) return 0;
    let deleted = 0;
    for (let i = 0; i < rows.length; i += 20) {
      const chunk = rows.slice(i, i + 20);
      const results = await Promise.all(
        chunk.map((row) => deleteFn(row.id).then(() => 1).catch(() => 0))
      );
      deleted += results.reduce((sum, v) => sum + v, 0);
    }
    return deleted;
  };

  const [radcheckRows, radusergroupRows, radgroupreplyRows] = await Promise.all([
    fetchAllPages((limit, offset) => client.getRadcheck(limit, offset)),
    fetchAllPages((limit, offset) => client.getRadusergroup(limit, offset)),
    fetchAllPages((limit, offset) => client.getRadgroupreply(limit, offset)),
  ]);

  const radcheckDupes = findDuplicatesToDelete(radcheckRows, (r) => {
    const u = String(r.username || '').trim().toLowerCase();
    const a = String(r.attribute || '').trim().toLowerCase();
    return u && a ? `${u}::${a}` : null;
  });

  const radusergroupDupes = findDuplicatesToDelete(
    radusergroupRows,
    (r) => String(r.username || '').trim().toLowerCase() || null
  );

  const radgroupreplyDupes = findDuplicatesToDelete(radgroupreplyRows, (r) => {
    const g = String(r.groupname || '').trim().toLowerCase();
    const a = String(r.attribute || '').trim().toLowerCase();
    if (!g || !a) return null;
    if (String(r.op || '').trim() === '+=') {
      const subKey = String(r.value || '').split('=')[0].trim().toLowerCase();
      return `${g}::${a}::+=::${subKey}`;
    }
    return `${g}::${a}`;
  });

  const [radcheckDeleted, radusergroupDeleted, radgroupreplyDeleted] = await Promise.all([
    deleteInBatches(radcheckDupes, (id) => client.deleteRadcheck(id)),
    deleteInBatches(radusergroupDupes, (id) => client.deleteRadusergroup(id)),
    deleteInBatches(radgroupreplyDupes, (id) => client.deleteRadgroupreply(id)),
  ]);

  return {
    success: true,
    dryRun,
    radcheck: {
      total: radcheckRows.length,
      duplicatesFound: radcheckDupes.length,
      deleted: radcheckDeleted,
    },
    radusergroup: {
      total: radusergroupRows.length,
      duplicatesFound: radusergroupDupes.length,
      deleted: radusergroupDeleted,
    },
    radgroupreply: {
      total: radgroupreplyRows.length,
      duplicatesFound: radgroupreplyDupes.length,
      deleted: radgroupreplyDeleted,
    },
    totalDuplicatesFound: radcheckDupes.length + radusergroupDupes.length + radgroupreplyDupes.length,
    totalDeleted: radcheckDeleted + radusergroupDeleted + radgroupreplyDeleted,
  };
}

/**
 * Send CoA disconnect to all active RADIUS sessions.
 */
async function disconnectAllActiveRadiusSessions(ispId) {
  const targetIspId = Number(ispId) || 1;
  const client = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, targetIspId);
  if (!client) {
    throw new Error(`RADIUS service not configured for ISP #${targetIspId}`);
  }

  const sessions = await client.getActiveSessions();
  const sessionsList = Array.isArray(sessions) ? sessions : [];
  const sessionByUser = new Map();
  for (const s of sessionsList) {
    const username = String(s?.username || s?.UserName || '').trim();
    if (!username || sessionByUser.has(username)) continue;
    sessionByUser.set(username, s?.acctsessionid || s?.acctSessionId || null);
  }
  const targets = Array.from(sessionByUser.entries()).map(([username, sessionId]) => ({ username, sessionId }));

  let disconnected = 0;
  let failed = 0;
  let done = 0;
  const total = targets.length;
  const startedAt = Date.now();
  const formatDuration = (ms) => {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  };
  console.log(`[DISCONNECT ALL] Found ${sessionsList.length} active sessions (${total} unique users). Sending CoA disconnect (concurrency=25, timeout=2.5s)...`);

  let cursor = 0;
  const CONCURRENCY = 25;
  const isTTY = Boolean(process.stdout.isTTY);
  const renderProgress = (final = false) => {
    const elapsedMs = Date.now() - startedAt;
    const pct = total > 0 ? ((done / total) * 100).toFixed(1) : '100.0';
    const etaMs = done > 0 ? (elapsedMs / done) * (total - done) : 0;
    const line = `[DISCONNECT ALL] Progress: ${done}/${total} (${pct}%) | Disconnected: ${disconnected} | Timeout/Failed: ${failed} | Elapsed: ${formatDuration(elapsedMs)} | ETA: ${formatDuration(etaMs)}`;
    if (isTTY) {
      process.stdout.write(`\r${line}   ${final ? '\n' : ''}`);
    } else if (final || done % 100 === 0) {
      console.log(line);
    }
  };

  const worker = async () => {
    while (cursor < total) {
      const idx = cursor++;
      const { username, sessionId } = targets[idx];
      const ok = await client
        .sendCoA(username, {
          action: 'disconnect',
          ...(sessionId ? { sessionId } : {}),
          timeout: 2500,
          silent: true,
        })
        .then(() => true)
        .catch(() => false);

      if (ok) disconnected++;
      else failed++;
      done++;

      if (done % 10 === 0 || done === total) {
        renderProgress(done === total);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, total)) }, () => worker()));

  return {
    success: true,
    ispId: targetIspId,
    activeSessionsFound: sessionsList.length,
    uniqueUsers: total,
    disconnected,
    failed,
  };
}

module.exports = {
  syncOntPasswordsToRadiusAndDb,
  deduplicateRadiusEntriesForIsp,
  disconnectAllActiveRadiusSessions,
};

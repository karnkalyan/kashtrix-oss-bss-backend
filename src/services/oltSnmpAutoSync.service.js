const { fetchOntsViaSnmp } = require('./snmpService');

const lastRunByIsp = new Map();
const runningIsps = new Set();

async function getOltSnmpAutoSyncConfig(prisma, ispId) {
  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: { in: ['oltSnmpAutoSyncEnabled', 'oltSnmpAutoSyncIntervalMinutes'] }
    }
  }).catch(() => []);

  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const enabled = map.oltSnmpAutoSyncEnabled !== undefined
    ? String(map.oltSnmpAutoSyncEnabled).toLowerCase() !== 'false'
    : true;
  const parsedInterval = Number(map.oltSnmpAutoSyncIntervalMinutes);
  const intervalMinutes = Number.isFinite(parsedInterval) && parsedInterval >= 0
    ? parsedInterval
    : 60; // Default: 1 hour

  return { enabled, intervalMinutes };
}

async function syncOltOntsViaSnmp(prisma, olt) {
  const onts = await prisma.oNT.findMany({
    where: { oltId: olt.id, isDeleted: false },
    select: {
      id: true,
      ontId: true,
      serialNumber: true,
      distance: true,
      rxPower: true,
      txPower: true,
      temperature: true,
      macAddress: true,
      vendor: true,
      description: true,
      status: true,
      serviceState: true,
      lastOnline: true
    }
  });

  if (!onts.length) return { synced: 0, total: 0 };

  const discovered = await fetchOntsViaSnmp(olt);
  if (!Array.isArray(discovered) || discovered.length === 0) {
    return { synced: 0, total: onts.length };
  }

  const bySerial = new Map(discovered.map((d) => [String(d.serialNumber || '').trim().toUpperCase(), d]));
  const byOntId = new Map(discovered.map((d) => [String(d.ontId || '').trim(), d]));
  const now = new Date();
  let synced = 0;

  for (const ont of onts) {
    const snmpInfo =
      bySerial.get(String(ont.serialNumber || '').trim().toUpperCase()) ||
      byOntId.get(String(ont.ontId || '').trim()) ||
      null;
    if (!snmpInfo) continue;

    await prisma.oNT.update({
      where: { id: ont.id },
      data: {
        distance: snmpInfo.distance ?? ont.distance,
        rxPower: snmpInfo.rxPower ?? ont.rxPower,
        txPower: snmpInfo.txPower ?? ont.txPower,
        temperature: snmpInfo.temperature ?? ont.temperature,
        macAddress: snmpInfo.macAddress || ont.macAddress,
        vendor: snmpInfo.vendor || ont.vendor,
        description: snmpInfo.description || ont.description,
        status: snmpInfo.status || ont.status,
        serviceState: snmpInfo.controlFlag || ont.serviceState,
        lastOnline: snmpInfo.status === 'online' ? now : ont.lastOnline,
        lastSync: now
      }
    }).catch(() => {});
    synced++;
  }

  return { synced, total: onts.length };
}

async function runOltSnmpAutoSync(prisma) {
  if (process.uptime() < 120) return;

  const isps = await prisma.iSP.findMany({ select: { id: true } }).catch(() => []);
  const nowMs = Date.now();

  for (const isp of isps) {
    const ispId = Number(isp.id);
    if (runningIsps.has(ispId)) continue;

    try {
      const { enabled, intervalMinutes } = await getOltSnmpAutoSyncConfig(prisma, ispId);
      if (!enabled || intervalMinutes <= 0) continue;

      const lastRun = lastRunByIsp.get(ispId) || 0;
      if (nowMs - lastRun < intervalMinutes * 60 * 1000) continue;

      runningIsps.add(ispId);
      lastRunByIsp.set(ispId, nowMs);

      const olts = await prisma.olt.findMany({
        where: {
          ispId,
          isDeleted: false,
          status: 'active'
        }
      }).catch(() => []);

      for (const olt of olts) {
        if (!olt.ipAddress || (!olt.snmpCommunity && !olt.snmpReadCommunity && String(olt.defaultTransport || '').toLowerCase() !== 'snmp')) {
          continue;
        }
        try {
          const res = await syncOltOntsViaSnmp(prisma, olt);
          if (res.synced > 0) {
            console.log(`[OLT SNMP AUTO-SYNC] ISP ${ispId} OLT ${olt.name || olt.id}: synced ${res.synced}/${res.total} ONTs`);
          }
        } catch (oltErr) {
          console.warn(`[OLT SNMP AUTO-SYNC] OLT ${olt.name || olt.id} failed:`, oltErr?.message || oltErr);
        }
      }
    } finally {
      runningIsps.delete(ispId);
    }
  }
}

module.exports = {
  runOltSnmpAutoSync,
  getOltSnmpAutoSyncConfig
};

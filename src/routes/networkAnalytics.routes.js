const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

function classifySignalBucket(rx) {
  if (rx === null || rx === undefined || !Number.isFinite(Number(rx))) return 'unknown';
  const v = Number(rx);
  if (v > -15) return 'gt_-15';
  if (v > -18) return '-15_to_-18';
  if (v > -21) return '-18_to_-21';
  if (v > -24) return '-21_to_-24';
  if (v > -27) return '-24_to_-27';
  return 'lt_-27';
}

function classifySignalHealth(rx) {
  if (rx === null || rx === undefined || !Number.isFinite(Number(rx))) return 'unknown';
  const v = Number(rx);
  if (v >= -24 && v <= -8) return 'good';
  if (v >= -27 && v < -24) return 'borderline';
  return 'bad';
}

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canRead = checkAnyPermission(['olt_read', 'devices_view', 'dashboard_view', 'services_read']);

  // Reference: analytics-ont-level-strength
  router.get('/ont-signal-strength', auth, canRead, async (req, res, next) => {
    try {
      const oltIdFilter = req.query.oltId && req.query.oltId !== 'ALL' ? Number(req.query.oltId) : null;
      const [onts, tr069Devices, olts] = await Promise.all([
        prisma.oNT.findMany({
          where: {
            ispId: req.ispId,
            isDeleted: false,
            ...(oltIdFilter ? { oltId: oltIdFilter } : {})
          },
          include: {
            olt: { select: { id: true, name: true, vendor: true, ipAddress: true } },
            ontDetails: { select: { fsp: true, runState: true, description: true, lastDownCause: true } }
          }
        }),
        prisma.tr069Device.findMany({
          where: { ispId: req.ispId, isDeleted: false },
          select: { id: true, serialNumber: true, rxPower: true, status: true, ipAddress: true, manufacturer: true, modelName: true }
        }),
        prisma.oLT.findMany({
          where: { ispId: req.ispId, isDeleted: false },
          select: { id: true, name: true, vendor: true }
        })
      ]);

      const expandSerial = (rawVal) => {
        const raw = String(rawVal || '').trim().toUpperCase();
        if (!raw) return { keys: [], ascii: null };
        const compact = raw.replace(/[:\-.\s]/g, '');
        const keys = new Set([raw, compact]);
        let ascii = null;
        if (/^[0-9A-F]{16}$/.test(compact)) {
          try {
            const p = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
            if (/^[A-Z0-9]{4}$/.test(p)) {
              ascii = p + compact.slice(8);
              keys.add(ascii);
            }
          } catch {}
        } else if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact)) {
          ascii = compact;
          const hex = Buffer.from(compact.slice(0, 4), 'ascii').toString('hex').toUpperCase() + compact.slice(4);
          keys.add(hex);
        }
        return { keys: Array.from(keys), ascii };
      };

      const allSerialKeys = Array.from(new Set(onts.flatMap((o) => expandSerial(o.serialNumber).keys)));
      const custDevs = allSerialKeys.length && prisma.customerDevice
        ? await prisma.customerDevice.findMany({
            where: {
              OR: [
                { serialNumber: { in: allSerialKeys } },
                { ponSerial: { in: allSerialKeys } }
              ],
              customer: { ispId: req.ispId, isDeleted: false }
            },
            select: {
              serialNumber: true,
              ponSerial: true,
              customer: {
                select: {
                  id: true,
                  customerUniqueId: true,
                  status: true,
                  lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
                  connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } }
                }
              }
            }
          })
        : [];
      const custBySn = new Map();
      for (const cd of custDevs) {
        const ks = [...expandSerial(cd.serialNumber).keys, ...expandSerial(cd.ponSerial).keys];
        for (const k of ks) {
          if (!custBySn.has(k)) custBySn.set(k, cd.customer);
        }
      }

      const trMap = new Map();
      for (const d of tr069Devices) {
        for (const k of expandSerial(d.serialNumber).keys) {
          if (!trMap.has(k)) trMap.set(k, d);
        }
      }
      const buckets = {
        'gt_-15': { key: 'gt_-15', label: 'Better than -15 dBm', count: 0, health: 'good' },
        '-15_to_-18': { key: '-15_to_-18', label: '-15 to -18 dBm', count: 0, health: 'good' },
        '-18_to_-21': { key: '-18_to_-21', label: '-18 to -21 dBm', count: 0, health: 'good' },
        '-21_to_-24': { key: '-21_to_-24', label: '-21 to -24 dBm', count: 0, health: 'good' },
        '-24_to_-27': { key: '-24_to_-27', label: '-24 to -27 dBm', count: 0, health: 'borderline' },
        'lt_-27': { key: 'lt_-27', label: 'Below -27 dBm', count: 0, health: 'bad' }
      };

      const rows = [];
      let good = 0, borderline = 0, bad = 0, noReading = 0;

      for (const ont of onts) {
        const { keys, ascii } = expandSerial(ont.serialNumber);
        const tr = keys.map((k) => trMap.get(k)).find(Boolean) || null;
        const cust = keys.map((k) => custBySn.get(k)).find(Boolean) || null;
        const customerName = cust?.lead
          ? [cust.lead.firstName, cust.lead.middleName, cust.lead.lastName].filter(Boolean).join(' ').trim()
          : null;
        const rx = ont.rxPower ?? tr?.rxPower ?? null;
        const bucket = classifySignalBucket(rx);
        const health = classifySignalHealth(rx);

        if (buckets[bucket]) buckets[bucket].count += 1;
        if (health === 'good') good += 1;
        else if (health === 'borderline') borderline += 1;
        else if (health === 'bad') bad += 1;
        else noReading += 1;

        rows.push({
          id: ont.id,
          serialNumber: ont.serialNumber,
          asciiSerial: ascii || ont.serialNumber,
          description: ont.description || ont.ontDetails?.description || '—',
          oltId: ont.oltId,
          oltName: ont.olt?.name || `OLT #${ont.oltId}`,
          oltIp: ont.olt?.ipAddress || null,
          ponPort: ont.ontDetails?.fsp || ont.servicePort || '—',
          ontId: ont.ontId,
          status: ont.status || ont.ontDetails?.runState || 'unknown',
          rxPower: rx,
          txPower: ont.txPower ?? null,
          oltRxPower: ont.oltRxPower ?? null,
          temperature: ont.temperature ?? null,
          distance: ont.distance ?? null,
          ipAddress: ont.ipAddress || tr?.ipAddress || null,
          macAddress: ont.macAddress || null,
          lastSync: ont.lastSync || ont.updatedAt || null,
          lastDownCause: ont.ontDetails?.lastDownCause || null,
          customerId: cust?.id || null,
          customerUniqueId: cust?.customerUniqueId || null,
          customerName,
          phoneNumber: cust?.lead?.phoneNumber || null,
          username: cust?.connectionUsers?.[0]?.username || null,
          bucket,
          health
        });
      }

      // Weakest first (most negative dBm first, null last)
      rows.sort((a, b) => {
        if (a.rxPower === null && b.rxPower === null) return 0;
        if (a.rxPower === null) return 1;
        if (b.rxPower === null) return -1;
        return a.rxPower - b.rxPower;
      });

      res.json({
        success: true,
        summary: { total: rows.length, good, borderline, bad, noReading },
        buckets: Object.values(buckets),
        olts,
        data: rows
      });
    } catch (err) {
      next(err);
    }
  });

  // Reference: analytics-duplicated-onts
  router.get('/duplicated-onts', auth, canRead, async (req, res, next) => {
    try {
      const onts = await prisma.oNT.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        include: {
          olt: { select: { id: true, name: true } },
          ontDetails: { select: { fsp: true, description: true } }
        }
      });

      const bySerial = new Map();
      for (const ont of onts) {
        const key = String(ont.serialNumber || '').trim().toUpperCase();
        if (!key) continue;
        if (!bySerial.has(key)) bySerial.set(key, []);
        bySerial.get(key).push({
          id: ont.id,
          oltId: ont.oltId,
          oltName: ont.olt?.name || `OLT #${ont.oltId}`,
          ponPort: ont.ontDetails?.fsp || ont.servicePort || '—',
          ontId: ont.ontId,
          status: ont.status,
          description: ont.description || ont.ontDetails?.description || '—',
          createdAt: ont.createdAt,
          updatedAt: ont.updatedAt
        });
      }

      const duplicates = [];
      const involvedOlts = new Set();
      let maxPlaces = 0;

      for (const [serialNumber, places] of bySerial.entries()) {
        if (places.length > 1) {
          maxPlaces = Math.max(maxPlaces, places.length);
          places.forEach((p) => involvedOlts.add(p.oltName));
          duplicates.push({
            serialNumber,
            placeCount: places.length,
            places,
            firstSeen: places.reduce((min, p) => (p.createdAt < min ? p.createdAt : min), places[0].createdAt),
            lastSeen: places.reduce((max, p) => (p.updatedAt > max ? p.updatedAt : max), places[0].updatedAt)
          });
        }
      }

      res.json({
        success: true,
        summary: {
          duplicateCount: duplicates.length,
          maxPlaces,
          devicesInvolved: involvedOlts.size
        },
        data: duplicates
      });
    } catch (err) {
      next(err);
    }
  });

  // Reference: fiber-planning + fiber-checks
  router.get('/pon-planning', auth, canRead, async (req, res, next) => {
    try {
      const [olts, onts, splitters, gisRoutes, gisNodes] = await Promise.all([
        prisma.oLT.findMany({ where: { ispId: req.ispId, isDeleted: false }, select: { id: true, name: true, vendor: true, status: true } }),
        prisma.oNT.findMany({
          where: { ispId: req.ispId, isDeleted: false },
          include: { olt: { select: { id: true, name: true } }, ontDetails: { select: { fsp: true } } }
        }),
        prisma.splitter.findMany({ where: { ispId: req.ispId, isDeleted: false } }).catch(() => []),
        prisma.fiberGisRoute.findMany({ where: { ispId: req.ispId } }).catch(() => []),
        prisma.fiberGisNode.findMany({ where: { ispId: req.ispId } }).catch(() => [])
      ]);

      const ponMap = new Map();
      for (const ont of onts) {
        const port = ont.ontDetails?.fsp || ont.servicePort || 'Unassigned';
        const key = `${ont.oltId}:${port}`;
        if (!ponMap.has(key)) {
          ponMap.set(key, {
            key,
            oltId: ont.oltId,
            oltName: ont.olt?.name || `OLT #${ont.oltId}`,
            ponPort: port,
            ontCount: 0,
            onlineCount: 0,
            weakCount: 0,
            capacity: 64,
            maxCapacity: 128
          });
        }
        const entry = ponMap.get(key);
        entry.ontCount += 1;
        if (String(ont.status || '').toLowerCase() === 'online') entry.onlineCount += 1;
        if (ont.rxPower !== null && ont.rxPower !== undefined && Number(ont.rxPower) < -25) entry.weakCount += 1;
      }

      const ponPorts = Array.from(ponMap.values()).map((p) => ({
        ...p,
        roomTo64: Math.max(0, 64 - p.ontCount),
        state: p.ontCount > 64 ? 'OVER_64' : p.ontCount >= 52 ? 'BUSY' : 'ROOM'
      })).sort((a, b) => b.ontCount - a.ontCount);

      const freeSplitterPorts = splitters.reduce((sum, s) => sum + Math.max(0, Number(s.portCount || 8) - Number(s.usedPorts || 0)), 0);
      const totalCableMeters = gisRoutes.reduce((sum, r) => sum + Number(r.lengthMeters || 0), 0);
      const freeCores = gisRoutes.reduce((sum, r) => sum + Math.max(0, Number(r.coreCount || 0) - Number(r.usedCores || 0)), 0);
      const unmappedOnts = onts.filter((o) => !o.ipAddress).length;

      res.json({
        success: true,
        summary: {
          ponOver64: ponPorts.filter((p) => p.state === 'OVER_64').length,
          ponBusy: ponPorts.filter((p) => p.state === 'BUSY').length,
          totalPonPorts: ponPorts.length,
          freeSplitterPorts,
          totalSplitters: splitters.length,
          totalCableKm: Number((totalCableMeters / 1000).toFixed(2)),
          freeCores,
          gisNodesCount: gisNodes.length,
          unmappedOnts
        },
        ponPorts,
        checks: [
          { key: 'over64', label: 'PON ports over 64 ONTs', count: ponPorts.filter((p) => p.ontCount > 64).length, severity: 'warning' },
          { key: 'weak', label: 'ONTs with weak optical signal (< -25 dBm)', count: onts.filter((o) => o.rxPower !== null && Number(o.rxPower) < -25).length, severity: 'warning' },
          { key: 'offlineOlts', label: 'Offline OLTs', count: olts.filter((o) => String(o.status || '').toLowerCase() !== 'online').length, severity: 'critical' },
          { key: 'fullSplitters', label: 'Splitters with 0 free ports', count: splitters.filter((s) => Number(s.portCount || 8) <= Number(s.usedPorts || 0)).length, severity: 'info' }
        ]
      });
    } catch (err) {
      next(err);
    }
  });

  // Reference: noc-outages & logs-events summary
  router.get('/outages-summary', auth, canRead, async (req, res, next) => {
    try {
      const [olts, onts, managedDevices] = await Promise.all([
        prisma.oLT.findMany({ where: { ispId: req.ispId, isDeleted: false }, select: { id: true, name: true, ipAddress: true, status: true, lastSeen: true } }),
        prisma.oNT.findMany({
          where: { ispId: req.ispId, isDeleted: false },
          include: { olt: { select: { name: true } }, ontDetails: { select: { fsp: true, lastDownCause: true } } }
        }),
        prisma.managedDevice.findMany({ where: { ispId: req.ispId }, select: { id: true, name: true, host: true, status: true, deviceType: true } })
      ]);

      const outages = [];
      for (const olt of olts) {
        if (String(olt.status || '').toLowerCase() !== 'online') {
          outages.push({
            id: `olt-${olt.id}`,
            severity: 'CRITICAL',
            title: `OLT unreachable: ${olt.name}`,
            device: `${olt.name} (${olt.ipAddress})`,
            affectedCustomers: onts.filter((o) => o.oltId === olt.id).length,
            category: 'DEVICE_DOWN',
            timestamp: olt.lastSeen || new Date()
          });
        }
      }

      // Group offline ONTs by PON port (>= 3 offline on same port = probable fiber cut)
      const offlineByPort = new Map();
      for (const ont of onts) {
        if (String(ont.status || '').toLowerCase() !== 'online') {
          const port = ont.ontDetails?.fsp || ont.servicePort || 'Unknown';
          const key = `${ont.olt?.name || ont.oltId} · ${port}`;
          offlineByPort.set(key, (offlineByPort.get(key) || 0) + 1);
        }
      }
      for (const [label, count] of offlineByPort.entries()) {
        if (count >= 3) {
          outages.push({
            id: `pon-${label}`,
            severity: count >= 8 ? 'CRITICAL' : 'WARNING',
            title: `Possible fiber cut / LOS on ${label}`,
            device: label,
            affectedCustomers: count,
            category: 'FIBER_CUT',
            timestamp: new Date()
          });
        }
      }

      for (const dev of managedDevices) {
        if (String(dev.status || '').toLowerCase() !== 'online') {
          outages.push({
            id: `dev-${dev.id}`,
            severity: 'WARNING',
            title: `Managed device offline: ${dev.name}`,
            device: `${dev.name} (${dev.host})`,
            affectedCustomers: 0,
            category: 'DEVICE_DOWN',
            timestamp: new Date()
          });
        }
      }

      res.json({
        success: true,
        summary: {
          openOutages: outages.length,
          criticalCount: outages.filter((o) => o.severity === 'CRITICAL').length,
          customersAffected: outages.reduce((s, o) => s + Number(o.affectedCustomers || 0), 0),
          offlineOnts: onts.filter((o) => String(o.status || '').toLowerCase() !== 'online').length,
          totalOnts: onts.length
        },
        data: outages
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

const { getBranchFilter } = require('../utils/branchHelper');

const ONLINE = new Set(['online', 'up', 'ready', 'connected', 'active']);
const ACTIVE_TASKS = ['PENDING', 'ACCEPTED', 'IN_PROGRESS', 'ON_HOLD', 'OVERDUE'];

function normalizedStatus(value) {
  const status = String(value || 'unknown').trim().toLowerCase();
  return ONLINE.has(status) ? 'online' : status === 'maintenance' ? 'maintenance' : 'offline';
}

function customerName(customer) {
  const lead = customer?.lead || {};
  return [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ') || customer?.customerUniqueId || null;
}

async function getScope(req) {
  const branch = await getBranchFilter(req);
  return { ispId: req.ispId, ...(branch || {}) };
}

async function getDashboardSnapshot(req) {
  const scope = await getScope(req);
  const deviceWhere = { ...scope, isDeleted: false, enabled: true };
  const oltWhere = { ...scope, isDeleted: false, isActive: true };
  const ontWhere = { ...scope, isDeleted: false };
  const ticketWhere = { ...scope, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } };
  const taskWhere = { ...scope, status: { in: ACTIVE_TASKS } };

  const [devices, olts, ontGroups, openTickets, criticalTickets, activeTasks, recentStatus, recentTickets] = await Promise.all([
    req.prisma.managedDevice.findMany({
      where: deviceWhere,
      select: { id: true, name: true, deviceType: true, vendor: true, model: true, host: true, status: true, statusMessage: true, lastSeenAt: true, lastCheckedAt: true, consecutiveFailureCount: true },
      orderBy: [{ status: 'asc' }, { name: 'asc' }]
    }),
    req.prisma.oLT.findMany({
      where: oltWhere,
      select: { id: true, name: true, model: true, vendor: true, ipAddress: true, status: true, lastSeen: true, totalPorts: true, usedPorts: true, totalSubscribers: true, activeSubscribers: true },
      orderBy: { name: 'asc' }
    }),
    req.prisma.oNT.groupBy({ where: ontWhere, by: ['status'], _count: { _all: true } }),
    req.prisma.ticket.count({ where: ticketWhere }),
    req.prisma.ticket.count({ where: { ...ticketWhere, priority: 'CRITICAL' } }),
    req.prisma.task.count({ where: taskWhere }),
    req.prisma.managedDeviceStatusHistory.findMany({
      where: { ManagedDevice: deviceWhere },
      select: { id: true, deviceId: true, status: true, message: true, latencyMs: true, checkedAt: true, ManagedDevice: { select: { name: true, deviceType: true } } },
      orderBy: { checkedAt: 'desc' }, take: 30
    }).then((rows) => rows.map((row) => ({ ...row, device: row.ManagedDevice || null }))),
    req.prisma.ticket.findMany({
      where: ticketWhere,
      select: { id: true, ticketNumber: true, title: true, priority: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' }, take: 10
    })
  ]);

  const rawNodes = [
    ...devices.map(device => ({ ...device, source: 'managed-device', status: normalizedStatus(device.status), address: device.host })),
    ...olts.map(olt => ({ ...olt, source: 'olt', deviceType: 'olt', status: normalizedStatus(olt.status), address: olt.ipAddress, lastSeenAt: olt.lastSeen }))
  ];
  const nodeMap = new Map();
  rawNodes.forEach(node => {
    const key = String(node.address || `${node.source}:${node.id}`).trim().toLowerCase();
    const existing = nodeMap.get(key);
    if (!existing || node.source === 'managed-device') nodeMap.set(key, node);
  });
  const allNodes = [...nodeMap.values()];
  const statusCounts = allNodes.reduce((counts, node) => {
    counts[node.status] = (counts[node.status] || 0) + 1;
    return counts;
  }, { online: 0, offline: 0, maintenance: 0 });
  const onts = ontGroups.reduce((counts, row) => {
    const key = normalizedStatus(row.status);
    counts.total += row._count._all;
    counts[key] = (counts[key] || 0) + row._count._all;
    return counts;
  }, { total: 0, online: 0, offline: 0, maintenance: 0 });
  const oltMap = new Map();
  devices.filter(device => /olt/i.test(String(device.deviceType || ''))).forEach(device => oltMap.set(String(device.host).toLowerCase(), {
    id: device.id, source: 'managed-device', name: device.name, vendor: device.vendor, model: device.model,
    address: device.host, status: normalizedStatus(device.status), lastSeenAt: device.lastSeenAt,
    totalPorts: 0, usedPorts: 0, totalSubscribers: 0, activeSubscribers: 0
  }));
  olts.forEach(olt => oltMap.set(String(olt.ipAddress).toLowerCase(), {
    id: olt.id, source: 'fiber-olt', name: olt.name, vendor: olt.vendor, model: olt.model,
    address: olt.ipAddress, status: normalizedStatus(olt.status), lastSeenAt: olt.lastSeen,
    totalPorts: Number(olt.totalPorts || 0), usedPorts: Number(olt.usedPorts || 0),
    totalSubscribers: Number(olt.totalSubscribers || 0), activeSubscribers: Number(olt.activeSubscribers || 0)
  }));
  const oltInventory = [...oltMap.values()];
  const oltStatus = oltInventory.reduce((counts, olt) => {
    counts[olt.status] = (counts[olt.status] || 0) + 1;
    return counts;
  }, { online: 0, offline: 0, maintenance: 0 });

  return {
    generatedAt: new Date().toISOString(),
    source: 'database',
    summary: { nodes: allNodes.length, ...statusCounts, openTickets, criticalTickets, activeTasks, onts, olts: { total: oltInventory.length, ...oltStatus } },
    nodes: allNodes,
    olts: oltInventory,
    recentStatus,
    recentTickets,
    telemetry: { available: false, reason: 'No normalized historical interface telemetry is stored for this tenant.' }
  };
}

function expandOntSerialVariants(val) {
  const raw = String(val || '').trim();
  if (!raw || ['null', 'undefined', 'n/a'].includes(raw.toLowerCase())) return [];
  const upper = raw.toUpperCase();
  const compact = upper.replace(/[:\-.\s]/g, '');
  const out = new Set([raw, upper, raw.toLowerCase(), compact, compact.toLowerCase()]);
  if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact)) {
    const hex16 = Buffer.from(compact.slice(0, 4), 'ascii').toString('hex').toUpperCase() + compact.slice(4);
    out.add(hex16);
    out.add(hex16.toLowerCase());
  }
  if (/^[0-9A-F]{16}$/.test(compact)) {
    try {
      const ascii = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
      if (/^[A-Z0-9]{4}$/.test(ascii)) {
        out.add(ascii + compact.slice(8));
        out.add((ascii + compact.slice(8)).toLowerCase());
      }
    } catch {}
  }
  return Array.from(out);
}

function toAsciiOntSerial(val) {
  const compact = String(val || '').trim().toUpperCase().replace(/[:\-.\s]/g, '');
  if (/^[0-9A-F]{16}$/.test(compact)) {
    try {
      const ascii = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
      if (/^[A-Z0-9]{4}$/.test(ascii)) return ascii + compact.slice(8);
    } catch {}
  }
  return String(val || '').trim() || null;
}

function parseOpticalValue(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = String(v).match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

async function listOnts(req) {
  const scope = await getScope(req);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const searchVariants = search ? expandOntSerialVariants(search) : [];
  const where = {
    ...scope,
    isDeleted: false,
    ...(req.query.oltId && req.query.oltId !== 'all' ? { oltId: Number(req.query.oltId) } : {}),
    ...(status && status !== 'all' ? { status } : {}),
    ...(search ? { OR: [
      { serialNumber: { contains: search, mode: 'insensitive' } },
      ...(searchVariants.length ? [{ serialNumber: { in: searchVariants } }] : []),
      { ontId: { contains: search, mode: 'insensitive' } },
      { macAddress: { contains: search, mode: 'insensitive' } },
      { ipAddress: { contains: search, mode: 'insensitive' } },
      { servicePort: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } }
    ] } : {})
  };
  const [total, records, groups, olts] = await Promise.all([
    req.prisma.oNT.count({ where }),
    req.prisma.oNT.findMany({
      where,
      include: { olt: { select: { id: true, name: true, ipAddress: true, vendor: true, model: true } }, ontDetails: true },
      orderBy: [{ status: 'desc' }, { updatedAt: 'desc' }], skip: (page - 1) * limit, take: limit
    }),
    req.prisma.oNT.groupBy({ where: { ...scope, isDeleted: false }, by: ['status'], _count: { _all: true } }),
    req.prisma.oLT.findMany({
      where: { ...scope, isDeleted: false },
      select: { id: true, name: true, ipAddress: true, vendor: true, model: true, status: true },
      orderBy: { name: 'asc' }
    })
  ]);

  const expandedSerials = [...new Set(records.flatMap(record => [
    ...expandOntSerialVariants(record.serialNumber),
    ...expandOntSerialVariants(record.macAddress)
  ]))];
  const customerDevices = expandedSerials.length ? await req.prisma.customerDevice.findMany({
    where: {
      OR: [
        { ponSerial: { in: expandedSerials } },
        { serialNumber: { in: expandedSerials } },
        { macAddress: { in: expandedSerials } }
      ],
      customer: { ispId: req.ispId, isDeleted: false }
    },
    select: {
      ponSerial: true,
      serialNumber: true,
      macAddress: true,
      brand: true,
      model: true,
      customer: {
        select: {
          id: true,
          customerUniqueId: true,
          status: true,
          lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, address: true, street: true, district: true } },
          subscribedPkg: { select: { packageName: true } },
          connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } },
          serviceDetails: {
            take: 1,
            select: {
              oltPort: true,
              splitterPort: true,
              vlanId: true,
              splitter: { select: { id: true, name: true, splitterId: true } }
            }
          }
        }
      }
    }
  }) : [];

  const assignments = new Map();
  customerDevices.forEach((item) => {
    const keys = [
      ...expandOntSerialVariants(item.ponSerial),
      ...expandOntSerialVariants(item.serialNumber),
      ...expandOntSerialVariants(item.macAddress)
    ];
    keys.forEach((k) => {
      const lower = k.toLowerCase();
      if (!assignments.has(lower)) assignments.set(lower, item.customer);
    });
  });

  let assignedCount = 0;
  let weakSignalCount = 0;
  const data = records.map(record => {
    const candidateKeys = [
      ...expandOntSerialVariants(record.serialNumber),
      ...expandOntSerialVariants(record.macAddress)
    ];
    const customer = candidateKeys.map(k => assignments.get(k.toLowerCase())).find(Boolean) || null;
    if (customer) assignedCount += 1;

    const diag = record.ontDetails?.opticalDiagnostics && typeof record.ontDetails.opticalDiagnostics === 'object'
      ? record.ontDetails.opticalDiagnostics
      : null;
    const rxPower = parseOpticalValue(record.rxPower) ?? parseOpticalValue(diag?.rx_power);
    const txPower = parseOpticalValue(record.txPower) ?? parseOpticalValue(diag?.tx_power);
    const oltRxPower = parseOpticalValue(diag?.olt_rx_power);
    const temperature = parseOpticalValue(record.temperature) ?? parseOpticalValue(diag?.temperature);
    const distance = parseOpticalValue(record.distance) ?? parseOpticalValue(record.ontDetails?.distance) ?? parseOpticalValue(diag?.distance);
    if (rxPower !== null && rxPower < -26) weakSignalCount += 1;

    const sd = customer?.serviceDetails?.[0] || null;
    return {
      ...record,
      asciiSerial: toAsciiOntSerial(record.serialNumber),
      rxPower,
      txPower,
      oltRxPower,
      temperature,
      distance,
      voltage: diag?.voltage || null,
      biasCurrent: diag?.current || null,
      fsp: record.ontDetails?.fsp || record.servicePort || null,
      customer: customer ? {
        id: customer.id,
        customerUniqueId: customer.customerUniqueId,
        status: customer.status,
        name: customerName(customer),
        phoneNumber: customer.lead?.phoneNumber || null,
        address: customer.lead?.address || [customer.lead?.street, customer.lead?.district].filter(Boolean).join(', ') || null,
        username: customer.connectionUsers?.[0]?.username || null,
        planName: customer.subscribedPkg?.packageName || null,
        splitterName: sd?.splitter?.name || sd?.splitter?.splitterId || null,
        splitterPort: sd?.splitterPort || null,
        vlanId: sd?.vlanId || null,
        lead: customer.lead
      } : null
    };
  });

  return {
    data,
    olts,
    assignedCount,
    weakSignalCount,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    summary: groups.map(row => ({ status: row.status, count: row._count._all }))
  };
}

const crypto = require('crypto');

async function readJsonSetting(prisma, ispId, key, fallback) {
  const row = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key } }).catch(() => null);
  if (!row?.value) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

async function writeJsonSetting(prisma, ispId, key, value) {
  const serialized = JSON.stringify(value);
  const existing = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key } });
  if (existing) {
    await prisma.iSPSettings.update({ where: { id: existing.id }, data: { value: serialized } });
  } else {
    await prisma.iSPSettings.create({
      data: { ispId: Number(ispId), key, value: serialized, description: `NOC topology ${key}` }
    });
  }
}

async function getTopologyData(req) {
  const scope = await getScope(req);
  const [devices, olts, links, positions] = await Promise.all([
    req.prisma.managedDevice.findMany({
      where: { ...scope, isDeleted: false, enabled: true },
      select: {
        id: true, name: true, deviceType: true, vendor: true, model: true,
        host: true, status: true, statusMessage: true, lastSeenAt: true
      },
      orderBy: { name: 'asc' }
    }),
    req.prisma.oLT.findMany({
      where: { ...scope, isDeleted: false, isActive: true },
      select: {
        id: true, name: true, vendor: true, model: true, ipAddress: true,
        status: true, lastSeen: true, totalPorts: true, usedPorts: true,
        totalSubscribers: true, activeSubscribers: true,
        serviceBoards: {
          select: { slotNumber: true, boardType: true, portCount: true, usedPorts: true }
        }
      },
      orderBy: { name: 'asc' }
    }).catch(() => req.prisma.oLT.findMany({
      where: { ...scope, isDeleted: false, isActive: true },
      select: {
        id: true, name: true, vendor: true, model: true, ipAddress: true,
        status: true, lastSeen: true, totalPorts: true, usedPorts: true,
        totalSubscribers: true, activeSubscribers: true
      },
      orderBy: { name: 'asc' }
    })),
    readJsonSetting(req.prisma, req.ispId, 'noc_topology_links', []),
    readJsonSetting(req.prisma, req.ispId, 'noc_topology_positions', {})
  ]);

  const catalog = [
    ...devices.map((d) => ({
      key: `md:${d.id}`,
      id: d.id,
      source: 'managed-device',
      name: d.name,
      host: d.host,
      deviceType: d.deviceType || 'router',
      vendor: d.vendor || '',
      model: d.model || '',
      status: normalizedStatus(d.status),
      lastSeenAt: d.lastSeenAt,
      defaultPorts: []
    })),
    ...olts.map((o) => {
      const ponPorts = [];
      if (Array.isArray(o.serviceBoards) && o.serviceBoards.length > 0) {
        for (const b of o.serviceBoards) {
          const count = Math.min(16, Number(b.portCount || 8));
          for (let p = 0; p < count; p += 1) {
            ponPorts.push(`0/${b.slotNumber}/${p}`);
          }
        }
      } else {
        for (let p = 0; p < Math.min(16, Number(o.totalPorts || 8)); p += 1) {
          ponPorts.push(`0/0/${p}`);
        }
      }
      return {
        key: `olt:${o.id}`,
        id: o.id,
        source: 'olt',
        name: o.name,
        host: o.ipAddress,
        deviceType: 'olt',
        vendor: o.vendor || 'OLT',
        model: o.model || '',
        status: normalizedStatus(o.status),
        lastSeenAt: o.lastSeen,
        totalPorts: Number(o.totalPorts || 0),
        usedPorts: Number(o.usedPorts || 0),
        totalSubscribers: Number(o.totalSubscribers || 0),
        activeSubscribers: Number(o.activeSubscribers || 0),
        defaultPorts: ['Uplink-10G-0/1', 'Uplink-10G-0/2', 'MGMT-ETH0', ...ponPorts]
      };
    })
  ];

  return {
    devices: catalog,
    links: Array.isArray(links) ? links : [],
    positions: positions && typeof positions === 'object' ? positions : {}
  };
}

async function createTopologyLink(req) {
  const {
    fromDeviceKey,
    fromPort = '',
    toDeviceKey,
    toPort = '',
    label = '',
    linkType = 'FIBER_UPLINK',
    capacityMbps = 1000
  } = req.body || {};

  if (!fromDeviceKey || !toDeviceKey) {
    const err = new Error('fromDeviceKey and toDeviceKey are required.');
    err.status = 400;
    throw err;
  }
  if (fromDeviceKey === toDeviceKey && String(fromPort) === String(toPort)) {
    const err = new Error('Cannot connect the exact same device and port to itself.');
    err.status = 400;
    throw err;
  }

  const current = await readJsonSetting(req.prisma, req.ispId, 'noc_topology_links', []);
  const list = Array.isArray(current) ? current : [];
  const nextLink = {
    id: crypto.randomUUID(),
    fromDeviceKey: String(fromDeviceKey).trim(),
    fromPort: String(fromPort || '').trim(),
    toDeviceKey: String(toDeviceKey).trim(),
    toPort: String(toPort || '').trim(),
    label: String(label || '').trim(),
    linkType: String(linkType || 'FIBER_UPLINK').toUpperCase(),
    capacityMbps: Math.max(10, Number(capacityMbps) || 1000),
    createdAt: new Date().toISOString()
  };

  list.push(nextLink);
  await writeJsonSetting(req.prisma, req.ispId, 'noc_topology_links', list);
  return nextLink;
}

async function deleteTopologyLink(req) {
  const linkId = String(req.params.linkId || '').trim();
  const current = await readJsonSetting(req.prisma, req.ispId, 'noc_topology_links', []);
  const list = Array.isArray(current) ? current : [];
  const filtered = list.filter((l) => String(l.id) !== linkId);
  await writeJsonSetting(req.prisma, req.ispId, 'noc_topology_links', filtered);
  return { deleted: list.length - filtered.length > 0 };
}

async function saveTopologyPositions(req) {
  const positions = req.body?.positions;
  if (!positions || typeof positions !== 'object') {
    const err = new Error('positions object is required.');
    err.status = 400;
    throw err;
  }
  await writeJsonSetting(req.prisma, req.ispId, 'noc_topology_positions', positions);
  return positions;
}

module.exports = {
  getDashboardSnapshot,
  listOnts,
  getTopologyData,
  createTopologyLink,
  deleteTopologyLink,
  saveTopologyPositions
};

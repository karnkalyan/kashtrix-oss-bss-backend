const net = require('net');
const { getOntProxyConfig } = require('../config/ontProxy.config');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { normalizeIpv4, validateTargetIpAllowed } = require('./ont-proxy-security.service');

// Brief target lookup cache (keyed by ispScope:nodeId:ontId)
const TARGET_CACHE = new Map();
const MAX_CACHE_ENTRIES = 1000;

function cacheKey(ispId, isSuperAdmin, nodeId, ontId) {
  return `${isSuperAdmin ? 'all' : ispId}:${String(nodeId).toLowerCase()}:${String(ontId)}`;
}

function invalidateTargetCache(nodeId, ontId, ispId = null) {
  if (!nodeId && !ontId) {
    TARGET_CACHE.clear();
    return;
  }
  const suffix = `:${String(nodeId).toLowerCase()}:${String(ontId)}`;
  for (const key of TARGET_CACHE.keys()) {
    if (key.endsWith(suffix) && (ispId === null || key.startsWith(`${ispId}:`) || key.startsWith('all:'))) {
      TARGET_CACHE.delete(key);
    }
  }
}

function pruneCache() {
  const now = Date.now();
  for (const [k, entry] of TARGET_CACHE.entries()) {
    if (!entry || now >= entry.expiresAt) TARGET_CACHE.delete(k);
  }
  if (TARGET_CACHE.size > MAX_CACHE_ENTRIES) {
    const excess = TARGET_CACHE.size - MAX_CACHE_ENTRIES;
    let removed = 0;
    for (const k of TARGET_CACHE.keys()) {
      TARGET_CACHE.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

function buildOrigin(protocol, host, port) {
  const defaultPort = protocol === 'https' ? 443 : 80;
  return `${protocol}://${host}${Number(port) !== defaultPort ? `:${port}` : ''}`;
}

const PORT_LABELS = {
  80: 'HTTP',
  8080: 'HTTP Alt',
  443: 'HTTPS',
  8443: 'HTTPS Alt',
  7547: 'CWMP (TR-069)'
};

function withTimeout(promise, ms, fallback = null) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]);
}

function checkTcpPortDetailed(host, port, timeoutMs = 1500) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (state, errorCode = null) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve({
        port,
        label: PORT_LABELS[port] || `TCP ${port}`,
        protocol: port === 443 || port === 8443 ? 'https' : 'http',
        state,
        latencyMs: Date.now() - startedAt,
        errorCode
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish('OPEN'));
    socket.once('timeout', () => finish('TIMEOUT', 'ETIMEDOUT'));
    socket.once('error', (err) => finish(err?.code === 'ECONNREFUSED' ? 'REFUSED' : 'ERROR', err?.code || err?.message || 'ERROR'));
    try {
      socket.connect(port, host);
    } catch (err) {
      finish('ERROR', err?.code || err?.message || 'CONNECT_ERROR');
    }
  });
}

function checkTcpPortOpen(host, port, timeoutMs = 1200) {
  return checkTcpPortDetailed(host, port, timeoutMs).then((r) => r.state === 'OPEN');
}

/**
 * Probes standard ONT Web UI ports (80, 8080, 443, 8443) + CWMP (7547) in parallel.
 * Strictly guarded by SSRF CIDR check before opening any socket.
 */
async function probeWebEndpointsDetailed(host, preferredPort = null, preferredProtocol = null, timeoutMs = 1400) {
  const ssrf = validateTargetIpAllowed(host);
  if (!ssrf.allowed) {
    return { openWebEndpoint: null, cwmpOpen: false, probes: [], blocked: true, reason: ssrf.reason };
  }

  const webCandidates = [];
  const seen = new Set();
  const pushCandidate = (protocol, port) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return;
    if (seen.has(p)) return;
    seen.add(p);
    webCandidates.push({ protocol, port: p });
  };

  if (preferredPort) {
    pushCandidate(preferredProtocol || (Number(preferredPort) === 443 || Number(preferredPort) === 8443 ? 'https' : 'http'), preferredPort);
  }
  pushCandidate('http', 80);
  pushCandidate('http', 8080);
  pushCandidate('https', 443);
  pushCandidate('https', 8443);

  const probePorts = [...webCandidates.map((c) => c.port), ...(seen.has(7547) ? [] : [7547])];
  const probes = await Promise.all(probePorts.map((p) => checkTcpPortDetailed(ssrf.ip, p, timeoutMs)));

  const webProbeMap = new Map(probes.map((r) => [r.port, r]));
  let openWebEndpoint = null;
  for (const cand of webCandidates) {
    const res = webProbeMap.get(cand.port);
    if (res && res.state === 'OPEN') {
      openWebEndpoint = { protocol: cand.protocol, port: cand.port, latencyMs: res.latencyMs };
      break;
    }
  }
  const cwmpProbe = webProbeMap.get(7547);
  return {
    openWebEndpoint,
    cwmpOpen: Boolean(cwmpProbe && cwmpProbe.state === 'OPEN'),
    probes,
    blocked: false
  };
}

async function probeOpenWebEndpoint(host, preferredPort = null, preferredProtocol = null) {
  const result = await probeWebEndpointsDetailed(host, preferredPort, preferredProtocol, 1200);
  return result.openWebEndpoint;
}

/**
 * Converts hex-encoded GPON serial prefixes (e.g. "414C434CB2C85F37") to ASCII ("ALCLB2C85F37") and vice versa.
 */
function buildSerialCandidates(serial) {
  const raw = String(serial || '').trim();
  if (!raw) return [];
  const candidates = new Set([raw, raw.toUpperCase(), raw.toLowerCase()]);

  // Hex 8 chars + 8 hex tail (16 hex chars) -> 4 ASCII + 8 hex tail
  if (/^[0-9A-Fa-f]{16}$/.test(raw)) {
    const prefix = Buffer.from(raw.slice(0, 8), 'hex').toString('ascii');
    if (/^[A-Za-z]{4}$/.test(prefix)) {
      candidates.add(`${prefix.toUpperCase()}${raw.slice(8).toUpperCase()}`);
    }
  }

  // 4 ASCII + 8 hex tail -> 16 hex chars
  if (/^[A-Za-z]{4}[0-9A-Fa-f]{8}$/.test(raw)) {
    const hexPrefix = Buffer.from(raw.slice(0, 4).toUpperCase(), 'ascii').toString('hex').toUpperCase();
    candidates.add(`${hexPrefix}${raw.slice(4).toUpperCase()}`);
  }

  return Array.from(candidates);
}

function extractValue(obj, pathStr) {
  if (!obj || !pathStr) return null;
  let cur = obj;
  for (const part of pathStr.split('.')) {
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return null;
    }
  }
  if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, '_value')) {
    return cur._value;
  }
  return cur;
}

function extractFirstWanIp(genieDevice) {
  const wanRoot = genieDevice?.InternetGatewayDevice?.WANDevice;
  if (wanRoot && typeof wanRoot === 'object') {
    for (const [wdKey, wd] of Object.entries(wanRoot)) {
      if (wdKey.startsWith('_') || !wd || typeof wd !== 'object') continue;
      const connDevices = wd.WANConnectionDevice;
      if (!connDevices || typeof connDevices !== 'object') continue;
      for (const [cdKey, cd] of Object.entries(connDevices)) {
        if (cdKey.startsWith('_') || !cd || typeof cd !== 'object') continue;
        for (const branch of ['WANIPConnection', 'WANPPPConnection']) {
          const conns = cd[branch];
          if (!conns || typeof conns !== 'object') continue;
          for (const [cKey, conn] of Object.entries(conns)) {
            if (cKey.startsWith('_') || !conn || typeof conn !== 'object') continue;
            const ip = extractValue(conn, 'ExternalIPAddress');
            const normalized = normalizeIpv4(ip);
            if (normalized && normalized !== '0.0.0.0') {
              return normalized;
            }
          }
        }
      }
    }
  }

  // TR-181 fallback
  const ipRoot = genieDevice?.Device?.IP?.Interface;
  if (ipRoot && typeof ipRoot === 'object') {
    for (const [iKey, iface] of Object.entries(ipRoot)) {
      if (iKey.startsWith('_') || !iface || typeof iface !== 'object') continue;
      const addrs = iface.IPv4Address;
      if (!addrs || typeof addrs !== 'object') continue;
      for (const [aKey, addr] of Object.entries(addrs)) {
        if (aKey.startsWith('_') || !addr || typeof addr !== 'object') continue;
        const ip = extractValue(addr, 'IPAddress');
        const normalized = normalizeIpv4(ip);
        if (normalized && normalized !== '0.0.0.0') {
          return normalized;
        }
      }
    }
  }
  return null;
}

function extractHttpPortAndProtocol(genieDevice) {
  const candidates = [
    extractValue(genieDevice, 'InternetGatewayDevice.X_HW_Security.AclServices.HTTPWanPort'),
    extractValue(genieDevice, 'InternetGatewayDevice.X_HW_Security.AclServices.HttpAccessPort'),
    extractValue(genieDevice, 'InternetGatewayDevice.X_ALU-COM_WanAccessCfg.HttpPort'),
    extractValue(genieDevice, 'InternetGatewayDevice.UserInterface.RemoteAccess.Port'),
    extractValue(genieDevice, 'Device.UserInterface.RemoteAccess.Port'),
    extractValue(genieDevice, 'InternetGatewayDevice.X_CT-COM_HttpPort')
  ];
  for (const val of candidates) {
    const port = Number.parseInt(val, 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return {
        port,
        protocol: port === 443 || port === 8443 ? 'https' : 'http'
      };
    }
  }

  const httpsEnabledCandidates = [
    extractValue(genieDevice, 'InternetGatewayDevice.X_HW_Security.AclServices.HTTPSWanEnable'),
    extractValue(genieDevice, 'InternetGatewayDevice.UserInterface.RemoteAccess.EnableHTTPS')
  ];
  for (const val of httpsEnabledCandidates) {
    if (val === true || val === 1 || String(val).toLowerCase() === 'true') {
      return { port: 443, protocol: 'https' };
    }
  }

  return { port: 80, protocol: 'http' };
}

function extractManagementIpFromConnectionRequest(genieDevice) {
  const crUrl =
    extractValue(genieDevice, 'InternetGatewayDevice.ManagementServer.ConnectionRequestURL') ||
    extractValue(genieDevice, 'Device.ManagementServer.ConnectionRequestURL');
  if (!crUrl || typeof crUrl !== 'string') return null;
  try {
    const parsed = new URL(crUrl);
    const ip = normalizeIpv4(parsed.hostname);
    if (ip && ip !== '0.0.0.0') return ip;
  } catch {
    // ignore malformed URL
  }
  return null;
}

async function resolveFromGenieAcs(ispId, serialNumber) {
  if (!serialNumber) return null;
  let client;
  try {
    client = await withTimeout(ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId), 2000, null);
  } catch {
    return null;
  }
  if (!client) return null;

  for (const candidate of buildSerialCandidates(serialNumber)) {
    try {
      const device = await withTimeout(client.getDeviceBySerial(candidate), 2500, null);
      if (!device) continue;
      const ip = extractManagementIpFromConnectionRequest(device) || extractFirstWanIp(device);
      const { port, protocol } = extractHttpPortAndProtocol(device);
      const lastInformRaw = device._lastInform || device._timestamp || null;
      const lastInformDate = lastInformRaw ? new Date(lastInformRaw) : null;
      const isFreshInform = lastInformDate && !Number.isNaN(lastInformDate.getTime())
        ? Date.now() - lastInformDate.getTime() <= 15 * 60 * 1000
        : null;
      if (ip) {
        return {
          host: ip,
          port,
          protocol,
          serialNumber: device._deviceId?._SerialNumber || candidate,
          vendor: device._deviceId?._Manufacturer || null,
          model: device._deviceId?._ModelName || device._deviceId?._ProductClass || null,
          lastContact: lastInformDate && !Number.isNaN(lastInformDate.getTime()) ? lastInformDate.toISOString() : null,
          status: isFreshInform === true ? 'online' : isFreshInform === false ? 'offline' : null,
          source: 'genieacs'
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function extractWanSnapshotIp(wanSnapshot) {
  if (!wanSnapshot) return null;
  const list = Array.isArray(wanSnapshot)
    ? wanSnapshot
    : Array.isArray(wanSnapshot.connections)
      ? wanSnapshot.connections
      : [];
  for (const conn of list) {
    const raw = conn?.externalIPAddress || conn?.ipAddress || conn?.ExternalIPAddress;
    const ip = normalizeIpv4(raw);
    if (ip && ip !== '0.0.0.0') return ip;
  }
  return null;
}

/**
 * Resolves a target ONT (protocol://host:port) strictly from DB or TR-069 ACS.
 * Never accepts IP/host/port from request query or body.
 */
async function resolveOntTarget(prisma, { nodeId, ontId, ispId, isPlatformSuperAdmin = false, skipCache = false }) {
  const cleanNode = String(nodeId || '').trim();
  const cleanOnt = String(ontId || '').trim();
  if (!cleanNode || !cleanOnt) {
    return { found: false, reason: 'Missing nodeId or ontId.' };
  }

  const key = cacheKey(ispId, isPlatformSuperAdmin, cleanNode, cleanOnt);
  const cfg = getOntProxyConfig();
  if (!skipCache) {
    pruneCache();
    const cached = TARGET_CACHE.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }

  const ispFilter = isPlatformSuperAdmin ? {} : { ispId: Number(ispId) };
  let resolved = null;

  // Case 1: TR-069 / ACS namespace -> /router-proxy/tr069/:serialOrId/
  if (cleanNode.toLowerCase() === 'tr069' || cleanNode.toLowerCase() === 'acs') {
    const numericId = /^\d+$/.test(cleanOnt) ? Number.parseInt(cleanOnt, 10) : null;
    const serialCandidates = buildSerialCandidates(cleanOnt);

    const dbDevice = await prisma.tr069Device.findFirst({
      where: {
        ...ispFilter,
        isDeleted: false,
        OR: [
          ...(numericId ? [{ id: numericId }] : []),
          { serialNumber: { in: serialCandidates } }
        ]
      },
      select: {
        id: true,
        ispId: true,
        serialNumber: true,
        ipAddress: true,
        macAddress: true,
        firmwareVersion: true,
        rxPower: true,
        manufacturer: true,
        modelName: true,
        productClass: true,
        status: true,
        lastContact: true,
        wanSnapshot: true
      }
    });

    if (dbDevice) {
      const dbIp = normalizeIpv4(dbDevice.ipAddress) || extractWanSnapshotIp(dbDevice.wanSnapshot);
      const acsLive = await resolveFromGenieAcs(dbDevice.ispId, dbDevice.serialNumber);

      const host = acsLive?.host || dbIp;
      let protocol = acsLive?.protocol || 'http';
      let port = acsLive?.port || (protocol === 'https' ? 443 : 80);

      if (!host) {
        return {
          found: false,
          ispId: dbDevice.ispId,
          serialNumber: dbDevice.serialNumber,
          status: acsLive?.status || dbDevice.status || null,
          lastContact: acsLive?.lastContact || dbDevice.lastContact || null,
          reason: `TR-069 device ${dbDevice.serialNumber} has no reachable management IP in DB or ACS.`
        };
      }

      // Live TCP port diagnostics (80 / 8080 / 443 / 8443 / 7547)
      const probeResult = await probeWebEndpointsDetailed(host, port, protocol, 1400);
      const probed = probeResult.openWebEndpoint;
      if (probed) {
        protocol = probed.protocol;
        port = probed.port;
      }

      resolved = {
        found: true,
        protocol,
        host,
        port,
        origin: buildOrigin(protocol, host, port),
        serialNumber: dbDevice.serialNumber,
        vendor: dbDevice.manufacturer || acsLive?.vendor || null,
        model: dbDevice.modelName || dbDevice.productClass || acsLive?.model || null,
        firmwareVersion: dbDevice.firmwareVersion || null,
        macAddress: dbDevice.macAddress || null,
        rxPower: dbDevice.rxPower != null ? Number(dbDevice.rxPower) : null,
        status: acsLive?.status || dbDevice.status || null,
        lastContact: acsLive?.lastContact || (dbDevice.lastContact ? new Date(dbDevice.lastContact).toISOString() : null),
        reachable: Boolean(probed),
        cwmpOpen: probeResult.cwmpOpen,
        portProbes: probeResult.probes,
        source: acsLive?.host ? 'tr069+acs' : 'tr069_db',
        ispId: dbDevice.ispId,
        tr069DeviceId: dbDevice.id,
        oltId: null,
        ontDbId: null
      };
    } else if (ispId) {
      // Fallback: device may exist in GenieACS before local sync
      const acsOnly = await resolveFromGenieAcs(Number(ispId), cleanOnt);
      if (acsOnly) {
        resolved = {
          found: true,
          protocol: acsOnly.protocol,
          host: acsOnly.host,
          port: acsOnly.port,
          origin: buildOrigin(acsOnly.protocol, acsOnly.host, acsOnly.port),
          serialNumber: acsOnly.serialNumber,
          vendor: acsOnly.vendor,
          model: acsOnly.model,
          status: 'online',
          source: 'genieacs_live',
          ispId: Number(ispId),
          tr069DeviceId: null,
          oltId: null,
          ontDbId: null
        };
      }
    }
  } else {
    // Case 2: OLT nodeId (numeric) or generic 'ont' -> /router-proxy/:oltId/:ontId/
    const numericNodeId = /^\d+$/.test(cleanNode) ? Number.parseInt(cleanNode, 10) : null;
    const isGenericOntNode = cleanNode.toLowerCase() === 'ont';

    if (numericNodeId || isGenericOntNode) {
      const numericOntId = /^\d+$/.test(cleanOnt) ? Number.parseInt(cleanOnt, 10) : null;
      const serialCandidates = buildSerialCandidates(cleanOnt);

      const ontRecord = await prisma.oNT.findFirst({
        where: {
          ...ispFilter,
          isDeleted: false,
          ...(numericNodeId ? { oltId: numericNodeId } : {}),
          OR: [
            { ontId: cleanOnt },
            ...(numericOntId ? [{ id: numericOntId }] : []),
            { serialNumber: { in: serialCandidates } }
          ]
        },
        select: {
          id: true,
          ispId: true,
          oltId: true,
          ontId: true,
          serialNumber: true,
          ipAddress: true,
          vendor: true,
          model: true,
          status: true,
          rawData: true
        }
      });

      if (ontRecord) {
        let host = normalizeIpv4(ontRecord.ipAddress);
        let protocol = 'http';
        let port = 80;
        let source = 'ont_db';
        let tr069DeviceId = null;

        // Check rawData for explicit web port if stored
        if (ontRecord.rawData && typeof ontRecord.rawData === 'object') {
          const rawPort = Number.parseInt(ontRecord.rawData.webPort || ontRecord.rawData.httpPort, 10);
          if (Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
            port = rawPort;
            protocol = rawPort === 443 || rawPort === 8443 ? 'https' : 'http';
          }
        }

        // Cross-reference Tr069Device / GenieACS when ONT table has no IP
        const serials = buildSerialCandidates(ontRecord.serialNumber);
        if (!host && serials.length > 0) {
          const linkedTr = await prisma.tr069Device.findFirst({
            where: {
              ispId: ontRecord.ispId,
              isDeleted: false,
              serialNumber: { in: serials }
            },
            select: { id: true, ipAddress: true, serialNumber: true, wanSnapshot: true }
          });

          if (linkedTr) {
            tr069DeviceId = linkedTr.id;
            host = normalizeIpv4(linkedTr.ipAddress) || extractWanSnapshotIp(linkedTr.wanSnapshot);
            source = 'ont->tr069_db';
          }

          if (!host) {
            const acsLive = await resolveFromGenieAcs(ontRecord.ispId, ontRecord.serialNumber);
            if (acsLive) {
              host = acsLive.host;
              port = acsLive.port;
              protocol = acsLive.protocol;
              source = 'ont->genieacs';
            }
          }
        }

        if (!host) {
          return {
            found: false,
            ispId: ontRecord.ispId,
            serialNumber: ontRecord.serialNumber,
            reason: `ONT ${ontRecord.serialNumber} (node ${cleanNode}, ont ${cleanOnt}) has no IP address in DB or TR-069 ACS.`
          };
        }

        const probeResult = await probeWebEndpointsDetailed(host, port, protocol, 1400);
        const probed = probeResult.openWebEndpoint;
        if (probed) {
          protocol = probed.protocol;
          port = probed.port;
        }

        resolved = {
          found: true,
          protocol,
          host,
          port,
          origin: buildOrigin(protocol, host, port),
          serialNumber: ontRecord.serialNumber,
          vendor: ontRecord.vendor || null,
          model: ontRecord.model || null,
          status: ontRecord.status || null,
          lastContact: null,
          reachable: Boolean(probed),
          cwmpOpen: probeResult.cwmpOpen,
          portProbes: probeResult.probes,
          source,
          ispId: ontRecord.ispId,
          tr069DeviceId,
          oltId: ontRecord.oltId,
          ontDbId: ontRecord.id
        };
      }
    }
  }

  if (!resolved) {
    return {
      found: false,
      reason: `No ONT/CPE record found for nodeId="${cleanNode}" and ontId="${cleanOnt}".`
    };
  }

  TARGET_CACHE.set(key, {
    value: resolved,
    expiresAt: Date.now() + cfg.cacheTtlMs
  });

  return resolved;
}

module.exports = {
  resolveOntTarget,
  invalidateTargetCache,
  buildSerialCandidates,
  probeOpenWebEndpoint,
  probeWebEndpointsDetailed,
  checkTcpPortDetailed,
  withTimeout
};

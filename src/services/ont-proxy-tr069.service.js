const { getOntProxyConfig } = require('../config/ontProxy.config');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { validateAclProxyIp } = require('./ont-proxy-security.service');
const { recordOntProxyAudit } = require('./ont-proxy-audit.service');
const { buildSerialCandidates, invalidateTargetCache } = require('./ont-proxy-resolver.service');

// Optional auto-disable timers keyed by `${ispId}:${serialNumber}`
const AUTO_DISABLE_TIMERS = new Map();

function timerKey(ispId, serialNumber) {
  return `${ispId}:${String(serialNumber).toUpperCase()}`;
}

function getValue(obj, pathStr) {
  if (!obj || !pathStr) return undefined;
  let cur = obj;
  for (const part of pathStr.split('.')) {
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, '_value')) {
    return cur._value;
  }
  return cur;
}

function hasPath(obj, pathStr) {
  return getValue(obj, pathStr) !== undefined;
}

function toBool(val) {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'enabled'].includes(s)) return true;
  if (['false', '0', 'no', 'off', 'disabled'].includes(s)) return false;
  return undefined;
}

/**
 * Detects vendor-specific TR-069 HTTP remote access parameters present on the device.
 */
function detectVendorHttpProfile(device) {
  const manufacturer = String(device?._deviceId?._Manufacturer || '').toLowerCase();

  // Huawei (HS8145C5 / HG8245 / etc.)
  const hwHttpWan = 'InternetGatewayDevice.X_HW_Security.AclServices.HTTPWanEnable';
  const hwSrcIp = 'InternetGatewayDevice.X_HW_Security.AclServices.AccessControl.List.1.SrcIpPrefix';
  const hwHttpPort = 'InternetGatewayDevice.X_HW_Security.AclServices.HTTPWanPort';
  if (manufacturer.includes('huawei') || hasPath(device, hwHttpWan) || hasPath(device, 'InternetGatewayDevice.X_HW_Security.AclServices.HTTPLanEnable')) {
    return {
      vendorProfile: 'huawei',
      enablePath: hwHttpWan,
      portPath: hasPath(device, hwHttpPort) ? hwHttpPort : null,
      aclIpPath: hasPath(device, hwSrcIp) ? hwSrcIp : 'InternetGatewayDevice.X_HW_Security.AclServices.AccessControl.List.1.SrcIpPrefix',
      inverted: false,
      currentEnabled: toBool(getValue(device, hwHttpWan)),
      currentPort: Number.parseInt(getValue(device, hwHttpPort), 10) || 80,
      currentAclIp: getValue(device, hwSrcIp) || null
    };
  }

  // Nokia / Alcatel-Lucent (X_ALU-COM_WanAccessCfg)
  const aluHttpDisabled = 'InternetGatewayDevice.X_ALU-COM_WanAccessCfg.HttpDisabled';
  const aluHttpTrusted = 'InternetGatewayDevice.X_ALU-COM_WanAccessCfg.HttpTrusted';
  if (manufacturer.includes('alcatel') || manufacturer.includes('nokia') || manufacturer.includes('alcl') || hasPath(device, aluHttpDisabled)) {
    const disabled = toBool(getValue(device, aluHttpDisabled));
    return {
      vendorProfile: 'nokia_alu',
      enablePath: aluHttpDisabled,
      trustedPath: hasPath(device, aluHttpTrusted) ? aluHttpTrusted : null,
      portPath: null,
      aclIpPath: null,
      inverted: true,
      currentEnabled: disabled === undefined ? undefined : !disabled,
      currentPort: 80,
      currentAclIp: null
    };
  }

  // Standard TR-181 UserInterface.RemoteAccess
  const tr181Enable = 'Device.UserInterface.RemoteAccess.Enable';
  const tr181Port = 'Device.UserInterface.RemoteAccess.Port';
  if (hasPath(device, tr181Enable)) {
    return {
      vendorProfile: 'tr181',
      enablePath: tr181Enable,
      portPath: hasPath(device, tr181Port) ? tr181Port : null,
      aclIpPath: hasPath(device, 'Device.UserInterface.RemoteAccess.X_ACL_SourceIP') ? 'Device.UserInterface.RemoteAccess.X_ACL_SourceIP' : null,
      inverted: false,
      currentEnabled: toBool(getValue(device, tr181Enable)),
      currentPort: Number.parseInt(getValue(device, tr181Port), 10) || 80,
      currentAclIp: null
    };
  }

  // Standard TR-098 UserInterface.RemoteAccess (ZTE / BDCOM / CDTC / generic)
  const tr098Enable = 'InternetGatewayDevice.UserInterface.RemoteAccess.Enable';
  const tr098Port = 'InternetGatewayDevice.UserInterface.RemoteAccess.Port';
  if (hasPath(device, tr098Enable)) {
    return {
      vendorProfile: 'tr098',
      enablePath: tr098Enable,
      portPath: hasPath(device, tr098Port) ? tr098Port : null,
      aclIpPath: hasPath(device, 'InternetGatewayDevice.UserInterface.RemoteAccess.X_CT-COM_IPAddress') ? 'InternetGatewayDevice.UserInterface.RemoteAccess.X_CT-COM_IPAddress' : null,
      inverted: false,
      currentEnabled: toBool(getValue(device, tr098Enable)),
      currentPort: Number.parseInt(getValue(device, tr098Port), 10) || 80,
      currentAclIp: null
    };
  }

  // Scan WAN connection X_ALU-COM_WanAccessCfg.* if present deeper in tree
  const wanRoot = device?.InternetGatewayDevice?.WANDevice;
  if (wanRoot && typeof wanRoot === 'object') {
    for (const [wdKey, wd] of Object.entries(wanRoot)) {
      if (wdKey.startsWith('_') || !wd?.WANConnectionDevice) continue;
      for (const [cdKey, cd] of Object.entries(wd.WANConnectionDevice)) {
        if (cdKey.startsWith('_') || !cd) continue;
        for (const branch of ['WANPPPConnection', 'WANIPConnection']) {
          const conns = cd[branch];
          if (!conns || typeof conns !== 'object') continue;
          for (const [cKey, conn] of Object.entries(conns)) {
            if (cKey.startsWith('_') || !conn?.['X_ALU-COM_WanAccessCfg']) continue;
            const prefix = `InternetGatewayDevice.WANDevice.${wdKey}.WANConnectionDevice.${cdKey}.${branch}.${cKey}.X_ALU-COM_WanAccessCfg`;
            const disabled = toBool(getValue(conn['X_ALU-COM_WanAccessCfg'], 'HttpDisabled'));
            return {
              vendorProfile: 'nokia_alu_wan',
              enablePath: `${prefix}.HttpDisabled`,
              trustedPath: `${prefix}.HttpTrusted`,
              portPath: null,
              aclIpPath: null,
              inverted: true,
              currentEnabled: disabled === undefined ? undefined : !disabled,
              currentPort: 80,
              currentAclIp: null
            };
          }
        }
      }
    }
  }

  return {
    vendorProfile: 'generic',
    enablePath: null,
    portPath: null,
    aclIpPath: null,
    inverted: false,
    currentEnabled: undefined,
    currentPort: 80,
    currentAclIp: null
  };
}

async function fetchDeviceFromAcs(ispId, serialNumber) {
  let client;
  try {
    client = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId);
  } catch (err) {
    return { client: null, device: null, error: err.message };
  }
  if (!client) {
    return { client: null, device: null, error: 'ACS client not configured.' };
  }

  for (const candidate of buildSerialCandidates(serialNumber)) {
    try {
      const device = await client.getDeviceBySerial(candidate);
      if (device) {
        return { client, device, resolvedSerial: device._deviceId?._SerialNumber || candidate, error: null };
      }
    } catch {
      // keep trying
    }
  }

  return { client, device: null, error: `Device ${serialNumber} not found in ACS.` };
}

function getTimerInfo(ispId, serialNumber) {
  const entry = AUTO_DISABLE_TIMERS.get(timerKey(ispId, serialNumber));
  if (!entry) return { timerActive: false, disableAt: null };
  return {
    timerActive: true,
    disableAt: new Date(entry.disableAt).toISOString()
  };
}

function clearAutoDisableTimer(ispId, serialNumber) {
  const key = timerKey(ispId, serialNumber);
  const existing = AUTO_DISABLE_TIMERS.get(key);
  if (existing) {
    clearTimeout(existing.handle);
    AUTO_DISABLE_TIMERS.delete(key);
  }
}

/**
 * Returns normalized HTTP remote management status from GenieACS without modifying the ONT.
 */
async function getHttpAccessStatus({ ispId, serialNumber }) {
  const cfg = getOntProxyConfig();
  const { device, resolvedSerial, error } = await fetchDeviceFromAcs(ispId, serialNumber);
  const timer = getTimerInfo(ispId, resolvedSerial || serialNumber);

  if (!device) {
    return {
      supported: false,
      enabled: null,
      port: 80,
      protocol: 'http',
      aclSourceIp: null,
      vendorProfile: 'unknown',
      autoWriteEnabled: cfg.tr069AutoWrite,
      proxyServerIp: cfg.proxyServerIp || null,
      ...timer,
      note: error || 'Device not available in TR-069 ACS.'
    };
  }

  const profile = detectVendorHttpProfile(device);
  return {
    supported: Boolean(profile.enablePath),
    enabled: profile.currentEnabled === undefined ? null : profile.currentEnabled,
    port: profile.currentPort || 80,
    protocol: profile.currentPort === 443 || profile.currentPort === 8443 ? 'https' : 'http',
    aclSourceIp: profile.currentAclIp || null,
    vendorProfile: profile.vendorProfile,
    enablePath: profile.enablePath,
    autoWriteEnabled: cfg.tr069AutoWrite,
    proxyServerIp: cfg.proxyServerIp || null,
    ...timer,
    note: profile.enablePath
      ? null
      : 'No standard TR-069 HTTP remote access parameter found for this CPE model.'
  };
}

/**
 * Enables ONT HTTP remote access via TR-069, restricting ACL source IP to the proxy server IP (never 0.0.0.0/0).
 * Respects `ONT_PROXY_TR069_AUTO_WRITE=false` when invoked with `trigger: 'auto'`.
 */
async function enableHttpRemoteAccess({
  prisma,
  ispId,
  serialNumber,
  proxyServerIp = null,
  port = null,
  autoDisableMs = null,
  userId = null,
  nodeId = 'tr069',
  ontId = null,
  clientIp = null,
  userAgent = null,
  trigger = 'manual'
}) {
  const cfg = getOntProxyConfig();
  if (trigger === 'auto' && !cfg.tr069AutoWrite) {
    return {
      success: false,
      skipped: true,
      reason: 'Automatic TR-069 writes are disabled (ONT_PROXY_TR069_AUTO_WRITE=false).'
    };
  }

  const ipCandidate = proxyServerIp || cfg.proxyServerIp;
  const aclCheck = validateAclProxyIp(ipCandidate);
  if (!aclCheck.valid) {
    return {
      success: false,
      error: `Refusing to enable TR-069 HTTP access without a valid proxy server IP: ${aclCheck.reason}`
    };
  }

  const { client, device, resolvedSerial, error } = await fetchDeviceFromAcs(ispId, serialNumber);
  if (!client || !device) {
    return {
      success: false,
      error: error || 'Device not available in TR-069 ACS.'
    };
  }

  const profile = detectVendorHttpProfile(device);
  if (!profile.enablePath) {
    return {
      success: false,
      error: 'This ONT model does not expose a supported TR-069 HTTP remote access parameter.'
    };
  }

  const enableValue = profile.inverted ? false : true;
  const parameterValues = [[profile.enablePath, enableValue, 'xsd:boolean']];

  if (profile.trustedPath) {
    parameterValues.push([profile.trustedPath, true, 'xsd:boolean']);
  }

  if (profile.aclIpPath) {
    parameterValues.push([profile.aclIpPath, `${aclCheck.ip}/32`, 'xsd:string']);
  }

  if (profile.portPath && port && Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535) {
    parameterValues.push([profile.portPath, Number(port), 'xsd:unsignedInt']);
  }

  const taskResult = await client.createTask(resolvedSerial, {
    name: 'setParameterValues',
    parameterValues
  });

  // Schedule optional auto-disable timer
  const effectiveDisableMs = autoDisableMs !== null && autoDisableMs !== undefined
    ? Number(autoDisableMs)
    : cfg.tr069AutoDisableMs;

  clearAutoDisableTimer(ispId, resolvedSerial);
  let disableAt = null;
  if (Number.isFinite(effectiveDisableMs) && effectiveDisableMs > 0) {
    disableAt = Date.now() + effectiveDisableMs;
    const handle = setTimeout(() => {
      disableHttpRemoteAccess({
        prisma,
        ispId,
        serialNumber: resolvedSerial,
        userId,
        nodeId,
        ontId: ontId || resolvedSerial,
        reason: 'Auto-disable timer expired'
      }).catch((err) => {
        console.warn(`[OntProxyTR069] Auto-disable failed for ${resolvedSerial}:`, err.message);
      });
    }, effectiveDisableMs);
    if (handle.unref) handle.unref();
    AUTO_DISABLE_TIMERS.set(timerKey(ispId, resolvedSerial), { handle, disableAt });
  }

  invalidateTargetCache(nodeId, ontId || resolvedSerial, ispId);

  await recordOntProxyAudit(prisma, {
    ispId,
    userId,
    nodeId,
    ontId: ontId || resolvedSerial,
    targetHost: aclCheck.ip,
    targetPort: port ? Number(port) : profile.currentPort || 80,
    protocol: 'http',
    action: 'TR069_ENABLE',
    statusCode: 200,
    clientIp,
    userAgent,
    reason: `TR-069 HTTP access enabled (vendor=${profile.vendorProfile}, acl=${aclCheck.ip}/32, trigger=${trigger})`,
    metadata: {
      vendorProfile: profile.vendorProfile,
      enablePath: profile.enablePath,
      aclSourceIp: `${aclCheck.ip}/32`,
      autoDisableAt: disableAt ? new Date(disableAt).toISOString() : null,
      taskResult
    }
  });

  return {
    success: true,
    vendorProfile: profile.vendorProfile,
    aclSourceIp: `${aclCheck.ip}/32`,
    autoDisableAt: disableAt ? new Date(disableAt).toISOString() : null,
    taskResult
  };
}

/**
 * Disables ONT HTTP remote access via TR-069 and clears any pending auto-disable timer.
 */
async function disableHttpRemoteAccess({
  prisma,
  ispId,
  serialNumber,
  userId = null,
  nodeId = 'tr069',
  ontId = null,
  clientIp = null,
  userAgent = null,
  reason = 'Manual disable'
}) {
  const { client, device, resolvedSerial, error } = await fetchDeviceFromAcs(ispId, serialNumber);
  clearAutoDisableTimer(ispId, resolvedSerial || serialNumber);

  if (!client || !device) {
    return {
      success: false,
      error: error || 'Device not available in TR-069 ACS.'
    };
  }

  const profile = detectVendorHttpProfile(device);
  if (!profile.enablePath) {
    return {
      success: false,
      error: 'This ONT model does not expose a supported TR-069 HTTP remote access parameter.'
    };
  }

  const disableValue = profile.inverted ? true : false;
  const parameterValues = [[profile.enablePath, disableValue, 'xsd:boolean']];

  const taskResult = await client.createTask(resolvedSerial, {
    name: 'setParameterValues',
    parameterValues
  });

  invalidateTargetCache(nodeId, ontId || resolvedSerial, ispId);

  await recordOntProxyAudit(prisma, {
    ispId,
    userId,
    nodeId,
    ontId: ontId || resolvedSerial,
    action: 'TR069_DISABLE',
    statusCode: 200,
    clientIp,
    userAgent,
    reason,
    metadata: {
      vendorProfile: profile.vendorProfile,
      enablePath: profile.enablePath,
      taskResult
    }
  });

  return {
    success: true,
    vendorProfile: profile.vendorProfile,
    taskResult
  };
}

module.exports = {
  detectVendorHttpProfile,
  getHttpAccessStatus,
  enableHttpRemoteAccess,
  disableHttpRemoteAccess,
  clearAutoDisableTimer,
  getTimerInfo
};

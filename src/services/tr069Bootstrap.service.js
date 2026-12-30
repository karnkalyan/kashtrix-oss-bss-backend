const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const SETTINGS_CONFIG_KEY = 'tr069GlobalBootstrapConfig';
const SETTINGS_LOGS_KEY = 'tr069GlobalBootstrapLogs';
const PRESET_NAME = 'kashtrix-global-ont-bootstrap';
const PROVISION_NAME = 'kashtrix-global-ont-wan-ppp';

const DEFAULT_CONFIG = {
  enabled: true,
  presetName: PRESET_NAME,
  provisionName: PROVISION_NAME,
  vlanEnabled: false,
  defaultVlanId: null,
  serviceType: 'INTERNET',
  natEnabled: true,
  ipMode: 1,
  pollIntervalSeconds: 60,
  onlyWhenMissingWanPpp: true,
};

const activeScanLocks = new Set();

function expandSerialCandidates(rawVal) {
  const raw = String(rawVal || '').trim().toUpperCase();
  if (!raw) return [];
  const compact = raw.replace(/[:\-.\s]/g, '');
  const set = new Set([raw, compact]);

  // If GenieACS device _id like "D05FAF-FD514GS1R550-DF5F2510002575"
  if (raw.includes('-')) {
    const parts = raw.split('-').filter(Boolean);
    if (parts.length >= 2) {
      const tail = parts[parts.length - 1];
      set.add(tail);
      if (parts.length >= 3) {
        set.add(parts.slice(2).join('-'));
      }
    }
  }

  // 16-hex GPON SN <-> 12-char ASCII SN (e.g. 414C434CB2C821B2 <-> ALCLB2C821B2)
  for (const cand of Array.from(set)) {
    const c = cand.replace(/[:\-.\s]/g, '');
    if (/^[0-9A-F]{16}$/.test(c)) {
      try {
        const prefix = Buffer.from(c.slice(0, 8), 'hex').toString('ascii');
        if (/^[A-Z0-9]{4}$/.test(prefix)) {
          set.add(prefix + c.slice(8));
        }
      } catch {}
    } else if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(c)) {
      try {
        const hexPrefix = Buffer.from(c.slice(0, 4), 'ascii').toString('hex').toUpperCase();
        set.add(hexPrefix + c.slice(4));
      } catch {}
    }
  }

  return Array.from(set).filter(Boolean);
}

function buildGlobalBootstrapProvisionScript() {
  return `// Kashtrix OSS/BSS — Global ONT Zero-Touch Bootstrap Provision
// Automatically triggered by preset '${PRESET_NAME}' on TR-069 '0 BOOTSTRAP'.
// Refreshes device identity & WAN PPP trees and flags the CPE for Kashtrix
// backend customer-serial lookup & WAN PPPoE credential push.

const now = Date.now();

// 1. Refresh core device identity (TR-098 & TR-181)
declare("InternetGatewayDevice.DeviceInfo.SerialNumber", { value: now });
declare("InternetGatewayDevice.DeviceInfo.Manufacturer", { value: now });
declare("InternetGatewayDevice.DeviceInfo.ModelName", { value: now });
declare("InternetGatewayDevice.DeviceInfo.HardwareVersion", { value: now });
declare("InternetGatewayDevice.DeviceInfo.SoftwareVersion", { value: now });
declare("Device.DeviceInfo.SerialNumber", { value: now });

// 2. Refresh WAN Connection & PPPoE trees so ACS knows existing WAN profiles
declare("InternetGatewayDevice.WANDevice.1.WANConnectionDevice.*", { path: now });
declare("InternetGatewayDevice.WANDevice.1.WANConnectionDevice.*.WANPPPConnection.*", { path: now, value: now });
declare("InternetGatewayDevice.WANDevice.1.WANConnectionDevice.*.WANIPConnection.*", { path: now, value: now });
declare("InternetGatewayDevice.LANDevice.1.WLANConfiguration.*", { path: now });

// 3. Check if a PPPoE username is already populated
let existingUser = "";
const pppUsers = declare("InternetGatewayDevice.WANDevice.1.WANConnectionDevice.*.WANPPPConnection.*.Username", { value: now });
for (let p of pppUsers) {
  if (p.value && p.value[0] && String(p.value[0]).trim() !== "") {
    existingUser = String(p.value[0]).trim();
    break;
  }
}

// 4. Tag device for Kashtrix Backend ZTP Auto-Bootstrap engine
if (!existingUser) {
  declare("Tags.kashtrix:bootstrap-pending", null, { value: true });
  declare("Tags.kashtrix:bootstrapped", null, { value: false });
} else {
  declare("Tags.kashtrix:bootstrap-pending", null, { value: false });
}
`;
}

function buildGlobalBootstrapPresetJson() {
  return {
    weight: 100,
    channel: 'bootstrap',
    events: {
      '0 BOOTSTRAP': true,
    },
    precondition: '',
    configurations: [
      {
        type: 'provision',
        name: PROVISION_NAME,
      },
    ],
  };
}

function scopedSettingKey(baseKey, ispId) {
  const id = Number(ispId) || 1;
  return id === 1 ? baseKey : `${baseKey}_${id}`;
}

async function upsertIspSetting(prisma, ispId, baseKey, value, description) {
  const id = Number(ispId) || 1;
  const key = scopedSettingKey(baseKey, id);
  const existing = await prisma.iSPSettings.findFirst({
    where: {
      OR: [
        { ispId: id, key },
        { key },
      ],
    },
    select: { id: true },
  });

  if (existing) {
    return prisma.iSPSettings.update({
      where: { id: existing.id },
      data: {
        ispId: id,
        value,
        ...(description !== undefined ? { description } : {}),
      },
    });
  }

  return prisma.iSPSettings.create({
    data: {
      ispId: id,
      key,
      value,
      ...(description !== undefined ? { description } : {}),
    },
  });
}

async function getBootstrapConfig(prisma, ispId) {
  try {
    const id = Number(ispId) || 1;
    const key = scopedSettingKey(SETTINGS_CONFIG_KEY, id);
    const row = await prisma.iSPSettings.findFirst({
      where: {
        OR: [
          { ispId: id, key },
          { ispId: id, key: SETTINGS_CONFIG_KEY },
        ],
      },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      return { ...DEFAULT_CONFIG, ...parsed };
    }
  } catch {}
  return { ...DEFAULT_CONFIG };
}

async function saveBootstrapConfig(prisma, ispId, patch = {}) {
  const current = await getBootstrapConfig(prisma, ispId);
  const next = {
    ...current,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    vlanEnabled: patch.vlanEnabled !== undefined ? Boolean(patch.vlanEnabled) : current.vlanEnabled,
    defaultVlanId:
      patch.defaultVlanId === '' || patch.defaultVlanId === null || patch.defaultVlanId === undefined
        ? (patch.defaultVlanId === undefined ? current.defaultVlanId : null)
        : Number(patch.defaultVlanId),
    serviceType: patch.serviceType ? String(patch.serviceType).trim() : current.serviceType,
    natEnabled: patch.natEnabled !== undefined ? Boolean(patch.natEnabled) : current.natEnabled,
    ipMode: patch.ipMode !== undefined ? Number(patch.ipMode) || 1 : current.ipMode,
    pollIntervalSeconds:
      patch.pollIntervalSeconds !== undefined
        ? Math.max(20, Math.min(3600, Number(patch.pollIntervalSeconds) || 60))
        : current.pollIntervalSeconds,
    onlyWhenMissingWanPpp:
      patch.onlyWhenMissingWanPpp !== undefined ? Boolean(patch.onlyWhenMissingWanPpp) : current.onlyWhenMissingWanPpp,
  };

  await upsertIspSetting(
    prisma,
    ispId,
    SETTINGS_CONFIG_KEY,
    JSON.stringify(next),
    'Global TR-069 ONT Bootstrap WAN PPPoE ZTP Configuration'
  );
  return next;
}

async function getBootstrapLogs(prisma, ispId) {
  try {
    const id = Number(ispId) || 1;
    const key = scopedSettingKey(SETTINGS_LOGS_KEY, id);
    const row = await prisma.iSPSettings.findFirst({
      where: {
        OR: [
          { ispId: id, key },
          { ispId: id, key: SETTINGS_LOGS_KEY },
        ],
      },
    });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {}
  return [];
}

async function appendBootstrapLog(prisma, ispId, entry) {
  try {
    const existing = await getBootstrapLogs(prisma, ispId);
    const updated = [{ timestamp: new Date().toISOString(), ...entry }, ...existing].slice(0, 60);
    await upsertIspSetting(
      prisma,
      ispId,
      SETTINGS_LOGS_KEY,
      JSON.stringify(updated),
      'Recent TR-069 Global ONT Bootstrap Provisioning Logs'
    );
  } catch (err) {
    console.error('[TR-069 Bootstrap] Failed to persist log:', err.message);
  }
}

async function resolveCustomerPppCredentialsBySerial(prisma, ispId, serialNumber) {
  const candidates = expandSerialCandidates(serialNumber);
  if (candidates.length === 0) return null;

  // 1. Match CustomerDevice by serialNumber, ponSerial, or macAddress
  const deviceRecord = await prisma.customerDevice.findFirst({
    where: {
      OR: [
        { serialNumber: { in: candidates } },
        { ponSerial: { in: candidates } },
        { macAddress: { in: candidates } },
      ],
      customer: { ispId: Number(ispId), isDeleted: false },
    },
    include: {
      customer: {
        include: {
          lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
          connectionUsers: { where: { isDeleted: false }, orderBy: { id: 'desc' }, take: 3 },
          serviceDetails: { orderBy: { id: 'desc' }, take: 2 },
        },
      },
    },
  });

  // 2. Fallback: match via OLT ONT description / Customer username if CustomerDevice didn't have exact match
  let customer = deviceRecord?.customer || null;
  let matchedBy = deviceRecord ? 'customerDevice' : null;

  if (!customer && candidates.length > 0) {
    const tail8 = String(serialNumber || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8);
    if (tail8.length >= 8) {
      const partialDev = await prisma.customerDevice.findFirst({
        where: {
          OR: [
            { serialNumber: { endsWith: tail8 } },
            { ponSerial: { endsWith: tail8 } },
          ],
          customer: { ispId: Number(ispId), isDeleted: false },
        },
        include: {
          customer: {
            include: {
              lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
              connectionUsers: { where: { isDeleted: false }, orderBy: { id: 'desc' }, take: 3 },
              serviceDetails: { orderBy: { id: 'desc' }, take: 2 },
            },
          },
        },
      });
      if (partialDev?.customer) {
        customer = partialDev.customer;
        matchedBy = 'customerDeviceSuffix';
      }
    }
  }

  if (!customer) return null;

  const connUser = customer.connectionUsers?.[0] || null;
  const pppoeUsername = String(connUser?.username || '').trim();
  let pppoePassword = String(connUser?.password || '').trim();

  // If DB connectionUser has no password, try fetching Cleartext-Password from RADIUS radcheck
  if (pppoeUsername && !pppoePassword) {
    try {
      const radiusClient = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, ispId);
      const radchecks = await radiusClient.getRadcheckByUsername(pppoeUsername);
      if (Array.isArray(radchecks)) {
        const pwEntry = radchecks.find(
          (r) => String(r.attribute || '').toLowerCase() === 'cleartext-password' && r.value
        );
        if (pwEntry?.value) pppoePassword = String(pwEntry.value).trim();
      }
    } catch {}
  }

  const serviceDetail = customer.serviceDetails?.[0] || null;
  const vlanId = serviceDetail?.vlanId ? Number(serviceDetail.vlanId) : null;
  const fullName = customer.lead
    ? [customer.lead.firstName, customer.lead.middleName, customer.lead.lastName].filter(Boolean).join(' ').trim()
    : customer.customerUniqueId;

  return {
    matchedBy,
    customerId: customer.id,
    customerUniqueId: customer.customerUniqueId,
    customerName: fullName || customer.customerUniqueId,
    phoneNumber: customer.lead?.phoneNumber || null,
    pppoeUsername: pppoeUsername || null,
    pppoePassword: pppoePassword || null,
    vlanId: Number.isFinite(vlanId) && vlanId > 0 ? vlanId : null,
    oltPort: serviceDetail?.oltPort || null,
  };
}

function extractExistingWanPppUsers(genieDevice) {
  const users = [];
  const wanDevs = genieDevice?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice;
  if (!wanDevs || typeof wanDevs !== 'object') return users;
  for (const [devIdx, devObj] of Object.entries(wanDevs)) {
    if (devIdx.startsWith('_') || !devObj || typeof devObj !== 'object') continue;
    const pppConns = devObj.WANPPPConnection;
    if (!pppConns || typeof pppConns !== 'object') continue;
    for (const [pppIdx, pppObj] of Object.entries(pppConns)) {
      if (pppIdx.startsWith('_') || !pppObj || typeof pppObj !== 'object') continue;
      const username = pppObj.Username?._value ? String(pppObj.Username._value).trim() : '';
      const enabled = Boolean(pppObj.Enable?._value);
      users.push({ devIdx, pppIdx, username, enabled });
    }
  }
  return users;
}

async function setGenieDeviceTag(client, deviceId, tag, present) {
  try {
    const encodedId = encodeURIComponent(deviceId);
    const encodedTag = encodeURIComponent(tag);
    if (present) {
      await client.client.post(`/devices/${encodedId}/tags/${encodedTag}`);
    } else {
      await client.client.delete(`/devices/${encodedId}/tags/${encodedTag}`);
    }
  } catch (err) {
    // Non-fatal tag update failure
    console.warn(`[TR-069 Bootstrap] Tag ${tag} update skipped for ${deviceId}:`, err.message);
  }
}

async function installGlobalBootstrapPreset(prisma, ispId) {
  const client = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId);
  const script = buildGlobalBootstrapProvisionScript();
  const preset = buildGlobalBootstrapPresetJson();

  await client.uploadProvision(PROVISION_NAME, script);
  await client.uploadPreset(PRESET_NAME, preset);

  await appendBootstrapLog(prisma, ispId, {
    action: 'install_preset',
    status: 'success',
    message: `Installed global preset '${PRESET_NAME}' (0 BOOTSTRAP) and provision '${PROVISION_NAME}' in ACS.`,
  });

  return {
    presetName: PRESET_NAME,
    provisionName: PROVISION_NAME,
    preset,
    provisionScript: script,
  };
}

async function getBootstrapStatus(prisma, ispId) {
  const [config, logs] = await Promise.all([
    getBootstrapConfig(prisma, ispId),
    getBootstrapLogs(prisma, ispId),
  ]);

  let presetInstalled = false;
  let provisionInstalled = false;
  let genieacsReachable = false;
  let pendingDeviceCount = 0;
  let error = null;

  try {
    const client = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId);
    const [presets, provisions, devices] = await Promise.all([
      client.getPresets().catch(() => []),
      client.getProvisions().catch(() => []),
      client.getDevices().catch(() => []),
    ]);
    genieacsReachable = true;
    presetInstalled = Array.isArray(presets) && presets.some((p) => (p._id || p.name) === PRESET_NAME);
    provisionInstalled = Array.isArray(provisions) && provisions.some((p) => (p._id || p.name) === PROVISION_NAME);
    if (Array.isArray(devices)) {
      pendingDeviceCount = devices.filter((d) => Array.isArray(d._tags) && d._tags.includes('kashtrix:bootstrap-pending')).length;
    }
  } catch (err) {
    error = err.message;
  }

  return {
    config,
    genieacsReachable,
    presetInstalled,
    provisionInstalled,
    pendingDeviceCount,
    presetName: PRESET_NAME,
    provisionName: PROVISION_NAME,
    logs,
    error,
  };
}

async function provisionOntWanPppOnBootstrap(prisma, ispId, serialNumber, options = {}) {
  const force = Boolean(options.force);
  const config = await getBootstrapConfig(prisma, ispId);

  const match = await resolveCustomerPppCredentialsBySerial(prisma, ispId, serialNumber);
  if (!match) {
    const msg = `No registered customer found for ONT serial '${serialNumber}'.`;
    await appendBootstrapLog(prisma, ispId, {
      action: 'bootstrap_provision',
      serialNumber,
      status: 'skipped',
      message: msg,
    });
    return { success: false, skipped: true, reason: 'customer_not_found', message: msg };
  }

  if (!match.pppoeUsername || !match.pppoePassword) {
    const msg = `Customer ${match.customerName} (${match.customerUniqueId}) is missing registered PPPoE username or password.`;
    await appendBootstrapLog(prisma, ispId, {
      action: 'bootstrap_provision',
      serialNumber,
      customerId: match.customerId,
      customerName: match.customerName,
      status: 'skipped',
      message: msg,
    });
    return { success: false, skipped: true, reason: 'missing_credentials', match, message: msg };
  }

  const client = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId);
  const genieDevice = await client.getDeviceBySerial(serialNumber);
  if (!genieDevice) {
    const msg = `ONT '${serialNumber}' is not currently registered in ACS.`;
    return { success: false, skipped: true, reason: 'device_not_in_acs', match, message: msg };
  }

  const existingPpp = extractExistingWanPppUsers(genieDevice);
  const alreadyConfigured = existingPpp.some(
    (p) => p.username.toLowerCase() === match.pppoeUsername.toLowerCase() && p.enabled
  );

  if (alreadyConfigured && !force) {
    await setGenieDeviceTag(client, genieDevice._id, 'kashtrix:bootstrap-pending', false);
    await setGenieDeviceTag(client, genieDevice._id, 'kashtrix:bootstrapped', true);
    const msg = `WAN PPPoE profile for '${match.pppoeUsername}' already active on ${serialNumber}.`;
    return { success: true, alreadyConfigured: true, match, message: msg };
  }

  const effectiveVlan = match.vlanId || (config.vlanEnabled && config.defaultVlanId ? Number(config.defaultVlanId) : null);
  const useVlan = Boolean(effectiveVlan && effectiveVlan > 0 && (match.vlanId || config.vlanEnabled));

  let pushResult;
  // If an empty/existing WANPPPConnection exists and we are updating credentials cleanly, reuse or create new
  const reusable = existingPpp.find((p) => !p.username || p.username.toLowerCase() === match.pppoeUsername.toLowerCase());
  if (reusable) {
    const base = `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${reusable.devIdx}.WANPPPConnection.${reusable.pppIdx}`;
    pushResult = await client.createTask(serialNumber, {
      name: 'setParameterValues',
      parameterValues: [
        [`${base}.Username`, match.pppoeUsername, 'xsd:string'],
        [`${base}.Password`, match.pppoePassword, 'xsd:string'],
        [`${base}.ConnectionType`, 'IP_Routed', 'xsd:string'],
        [`${base}.NATEnabled`, Boolean(config.natEnabled), 'xsd:boolean'],
        [`${base}.Enable`, true, 'xsd:boolean'],
      ],
    });
  } else {
    pushResult = await client.createWANConnectionDump(serialNumber, effectiveVlan || 0, 'ppp', {
      username: match.pppoeUsername,
      password: match.pppoePassword,
      serviceType: config.serviceType || 'INTERNET',
      isNat: Boolean(config.natEnabled),
      vlanEnabled: useVlan,
      ipMode: config.ipMode || 1,
    });
  }

  await setGenieDeviceTag(client, genieDevice._id, 'kashtrix:bootstrap-pending', false);
  await setGenieDeviceTag(client, genieDevice._id, 'kashtrix:bootstrapped', true);

  const msg = `Provisioned WAN PPPoE (${match.pppoeUsername}${useVlan ? ` · VLAN ${effectiveVlan}` : ''}) on ${serialNumber} for ${match.customerName}.`;
  await appendBootstrapLog(prisma, ispId, {
    action: 'bootstrap_provision',
    serialNumber,
    customerId: match.customerId,
    customerName: match.customerName,
    pppoeUsername: match.pppoeUsername,
    vlanId: useVlan ? effectiveVlan : null,
    status: 'success',
    message: msg,
  });

  return {
    success: true,
    match: { ...match, pppoePassword: '••••••••' },
    vlanId: useVlan ? effectiveVlan : null,
    result: pushResult,
    message: msg,
  };
}

async function runGlobalBootstrapScan(prisma, ispId, options = {}) {
  const lockKey = String(ispId);
  if (activeScanLocks.has(lockKey)) {
    return { success: true, skipped: true, reason: 'scan_already_running', processed: 0, results: [] };
  }
  activeScanLocks.add(lockKey);
  try {
    const config = await getBootstrapConfig(prisma, ispId);
    if (!config.enabled && !options.manual) {
      return { success: true, skipped: true, reason: 'disabled', processed: 0, results: [] };
    }

    const client = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId);
    const now = Date.now();
    const recentWindowMs = 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(now - recentWindowMs).toISOString();
    const devices = await client.getDevices({
      query: {
        $or: [
          { _tags: 'kashtrix:bootstrap-pending' },
          { _lastBootstrap: { $gte: cutoffIso } },
        ],
      },
      projection:
        '_id,_tags,_lastBootstrap,_lastInform,_deviceId.SerialNumber,InternetGatewayDevice.DeviceInfo.SerialNumber,Device.DeviceInfo.SerialNumber,InternetGatewayDevice.WANDevice.1.WANConnectionDevice',
    });
    if (!Array.isArray(devices) || devices.length === 0) {
      return { success: true, processed: 0, provisioned: 0, skippedCount: 0, results: [] };
    }

    const candidates = devices.filter((dev) => {
      const tags = Array.isArray(dev._tags) ? dev._tags : [];
      if (tags.includes('kashtrix:bootstrap-pending')) return true;
      const lastBootstrapMs = dev._lastBootstrap ? new Date(dev._lastBootstrap).getTime() : 0;
      const isRecentBootstrap = lastBootstrapMs > 0 && now - lastBootstrapMs <= recentWindowMs;
      if (!isRecentBootstrap) return false;
      if (tags.includes('kashtrix:bootstrapped')) return false;
      if (config.onlyWhenMissingWanPpp) {
        const existingPpp = extractExistingWanPppUsers(dev);
        if (existingPpp.some((p) => p.username && p.enabled)) return false;
      }
      return true;
    });

    const results = [];
    let provisioned = 0;
    let skippedCount = 0;

    for (const dev of candidates.slice(0, 25)) {
      const serial =
        dev._deviceId?._SerialNumber ||
        dev.InternetGatewayDevice?.DeviceInfo?.SerialNumber?._value ||
        dev.Device?.DeviceInfo?.SerialNumber?._value ||
        dev._id;
      if (!serial) continue;
      try {
        const res = await provisionOntWanPppOnBootstrap(prisma, ispId, serial, { force: false });
        if (res.success && !res.alreadyConfigured) provisioned += 1;
        else skippedCount += 1;
        results.push({ serialNumber: serial, ...res });
      } catch (err) {
        skippedCount += 1;
        results.push({ serialNumber: serial, success: false, message: err.message });
      }
    }

    return {
      success: true,
      scannedDevices: devices.length,
      candidateCount: candidates.length,
      processed: results.length,
      provisioned,
      skippedCount,
      results,
    };
  } finally {
    activeScanLocks.delete(lockKey);
  }
}

async function runGlobalBootstrapDaemonTick(prisma) {
  if (process.uptime() < 45) return;
  try {
    const activeServices = await prisma.iSPService.findMany({
      where: {
        service: { code: SERVICE_CODES.GENIEACS },
        isActive: true,
        isEnabled: true,
        isDeleted: false,
      },
      select: { ispId: true },
    });
    for (const svc of activeServices) {
      await runGlobalBootstrapScan(prisma, svc.ispId, { manual: false }).catch((err) => {
        console.warn(`[TR-069 Bootstrap Daemon] ISP ${svc.ispId} scan skipped:`, err.message);
      });
    }
  } catch {}
}

module.exports = {
  PRESET_NAME,
  PROVISION_NAME,
  getBootstrapConfig,
  saveBootstrapConfig,
  getBootstrapStatus,
  installGlobalBootstrapPreset,
  resolveCustomerPppCredentialsBySerial,
  provisionOntWanPppOnBootstrap,
  runGlobalBootstrapScan,
  runGlobalBootstrapDaemonTick,
};

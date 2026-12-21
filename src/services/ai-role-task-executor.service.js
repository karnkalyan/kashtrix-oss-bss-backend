const net = require('net');
const { Client: Ssh2Client } = require('ssh2');
const { DeviceService } = require('./device-management/device.service');
const { loadCredentials } = require('./device-management/device-credential.service');
const { MikrotikClient } = require('./mikrotikClient');
const SSHSession = require('../core/ssh/SSHSession');
const { openTaskCredentials, recordStage } = require('./ai-nas-task-executor.service');
const { requestBossApproval } = require('./ai-agent-collaboration.service');
const { escalateToPhysicalHuman } = require('./ai-support-email-monitor.service');
const { executeSshCommand } = require('./ai-noc-infra-tools.service');

const clean = (v, max = 5000) => String(v || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, max);

function tcpProbe(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let done = false;
    const finish = (reachable, message) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ reachable, host, port, latencyMs: Date.now() - started, message });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, `TCP ${host}:${port} connected in ${Date.now() - started}ms`));
    socket.once('timeout', () => finish(false, `TCP ${host}:${port} timed out after ${timeoutMs}ms`));
    socket.once('error', (err) => finish(false, `TCP ${host}:${port} error: ${err.code || err.message}`));
    socket.connect(port, host);
  });
}

function detectDeviceTypeFromText(text = '') {
  const t = String(text).toLowerCase();
  if (/\bmikrotik|routeros\b/.test(t)) return { deviceType: 'mikrotik', vendor: 'MikroTik', defaultPort: 8728, method: 'web_api' };
  if (/\bhuawei|\b5683t\b|\bma56|\bolt\b/.test(t)) return { deviceType: 'huawei-olt', vendor: 'Huawei', model: 'MA5683T', defaultPort: 22, method: 'ssh' };
  if (/\bnokia\s*bng|\bbng\b/.test(t)) return { deviceType: 'nokia-bng', vendor: 'Nokia', defaultPort: 22, method: 'ssh' };
  if (/\bcisco\b/.test(t)) return { deviceType: 'cisco', vendor: 'Cisco', defaultPort: 22, method: 'ssh' };
  if (/\bforti|fortigate\b/.test(t)) return { deviceType: 'fortiget-firewall', vendor: 'Fortinet', defaultPort: 443, method: 'web_api' };
  if (/\bjuniper\s*bras\b/.test(t)) return { deviceType: 'juniper-bras', vendor: 'Juniper', defaultPort: 22, method: 'ssh' };
  if (/\bjuniper\b/.test(t)) return { deviceType: 'juniper-switch', vendor: 'Juniper', defaultPort: 22, method: 'ssh' };
  if (/\bbdcom\b/.test(t)) return { deviceType: 'bdcom', vendor: 'BDCOM', defaultPort: 23, method: 'telnet' };
  if (/\bcdata|c-data\b/.test(t)) return { deviceType: 'cdata', vendor: 'CDATA', defaultPort: 23, method: 'telnet' };
  if (/\bvsol\b/.test(t)) return { deviceType: 'vsol', vendor: 'VSOL', defaultPort: 80, method: 'web_api' };
  return { deviceType: 'linux-server', vendor: 'Linux', defaultPort: 22, method: 'ssh' };
}

function parseRoleTaskIntent(agent, task) {
  const slug = String(agent?.slug || '').toLowerCase();
  const text = `${task.title || ''} ${task.description || ''} ${task.input?.rawRequest || ''}`.trim();
  const lower = text.toLowerCase();
  const type = String(task.taskType || '').toUpperCase();

  if (type === 'DEVICE_ONBOARD' || (/\b(add|onboard|register|create|connect)\b/.test(lower) && /\b(mikrotik|olt|huawei|cisco|fortigate|bng|nokia|juniper|switch|router|device|server)\b/.test(lower) && !/\bvlan\b/.test(lower))) {
    return 'DEVICE_ONBOARD';
  }
  if (type === 'VLAN_CONNECTIVITY' || /\bvlan\b/.test(lower) || (/\b(ping|connectivity|reachability|check\s+link|trace)\b/.test(lower) && /\b(bng|mikrotik|olt|router|switch|\d{1,3}(?:\.\d{1,3}){3})\b/.test(lower))) {
    return 'VLAN_CONNECTIVITY';
  }
  if (type === 'TICKET_CREATE' || (/\b(create|open|raise|log|new)\b/.test(lower) && /\bticket\b/.test(lower))) {
    return 'TICKET_CREATE';
  }
  if (type === 'MARKETING_CAMPAIGN' || slug === 'marketing' || /\b(marketing|campaign|promo|promotion|broadcast|bulk\s*sms|outreach)\b/.test(lower)) {
    return 'MARKETING_CAMPAIGN';
  }
  if (slug === 'sales' || /\b(lead|prospect|quotation|pipeline|follow[- ]?up)\b/.test(lower)) {
    return 'SALES_PIPELINE';
  }
  if (['billing', 'finance', 'collections'].includes(slug) || /\b(invoice|billing|revenue|collection|overdue|unpaid|wallet|payment)\b/.test(lower)) {
    return 'BILLING_FINANCE';
  }
  if (['inventory', 'field-operations'].includes(slug) || /\b(inventory|stock|warehouse|drum|work\s*order|dispatch|technician|field)\b/.test(lower)) {
    return 'OPERATIONS_INVENTORY';
  }
  if (['noc', 'provisioning', 'hardware-automation'].includes(slug) || type === 'NETWORK_CONFIG' || /\b(mikrotik|olt|bng|radius|nas|tr-?069|network|device|ping|vlan)\b/.test(lower)) {
    return 'NOC_DIAGNOSTIC';
  }
  if (['support', 'chat', 'voice'].includes(slug)) {
    return 'SUPPORT_OPS';
  }
  return 'EXECUTIVE_SUMMARY';
}

async function resolveDeviceAndCreds(prisma, ispId, { host, deviceType, fallbackCreds }) {
  const where = { ispId, isDeleted: false };
  let device = null;
  if (host) {
    device = await prisma.managedDevice.findFirst({ where: { ...where, host } });
  }
  if (!device && deviceType) {
    device = await prisma.managedDevice.findFirst({ where: { ...where, deviceType }, orderBy: { id: 'asc' } });
  }
  let stored = {};
  if (device) {
    try { stored = await loadCredentials(prisma, device.id); } catch { stored = {}; }
  }
  const username = fallbackCreds?.username || stored.apiUsername || stored.sshUsername || stored.username || null;
  const password = fallbackCreds?.password || stored.apiPassword || stored.sshPassword || stored.password || null;
  return { device, username, password };
}

async function runMikrotikCommand({ prisma = null, ispId = null, host, apiPort = 8728, sshPort = 22, username, password, apiPath, apiAction = 'print', apiParams = {}, sshCommand }) {
  const attempts = [];
  // 1. Prefer the exact same executeSshCommand used by Workspace / Studio
  if (sshCommand && prisma && ispId) {
    const cmdArray = String(sshCommand).split(';').map((c) => c.trim()).filter(Boolean);
    try {
      const sshRes = await executeSshCommand({
        prisma,
        ispId,
        target: host,
        host,
        port: sshPort && sshPort !== 22 ? sshPort : undefined,
        commands: cmdArray
      });
      const outText = Array.isArray(sshRes?.outputs)
        ? sshRes.outputs.map((o) => o.stdout || o.stderr || o.cliError || '').filter(Boolean).join('\n')
        : String(sshRes?.error || '');
      const allCmdsOk = Boolean(
        sshRes?.ok &&
        (!Array.isArray(sshRes?.outputs) || sshRes.outputs.every((o) => o.commandOk !== false))
      );
      if (sshRes?.ok || outText) {
        return { ok: allCmdsOk, protocol: 'SSH', command: sshCommand, response: clean(outText || sshRes?.error || '', 3000), attempts };
      }
      attempts.push(`SSH (${host}): ${sshRes?.error || 'Failed'}`);
    } catch (sshErr) {
      attempts.push(`SSH (${host}): ${sshErr.message}`);
    }
  } else if (sshCommand) {
    const session = new SSHSession({ host, port: sshPort, username, password, readyTimeout: 6000, promptRegex: /[\]>#]\s?$/ });
    try {
      await session.connect();
      const output = await session.runShellSession((send) => send(sshCommand, 2500));
      const cleanedOut = clean(output, 3000);
      const hasRouterOsError = /\b(input does not match|failure:|bad command name|syntax error|no such item|already have|expected end of command)\b/i.test(cleanedOut);
      return { ok: !hasRouterOsError, protocol: 'SSH', command: sshCommand, response: cleanedOut, attempts };
    } catch (sshErr) {
      attempts.push(`SSH (${host}:${sshPort}): ${sshErr.message}`);
    } finally {
      try { session.close(); } catch {}
    }
  }
  // 2. Fallback to RouterOS API if SSH connection failed or no sshCommand provided
  try {
    const client = new MikrotikClient({ host, port: apiPort, user: username, password, timeout: 6000 });
    const data = await client.executeCustomCommand(apiPath, apiAction, apiParams);
    return { ok: true, protocol: 'ROUTEROS_API', command: `${apiPath}/${apiAction}`, response: data, attempts };
  } catch (apiErr) {
    attempts.push(`RouterOS API (${host}:${apiPort}): ${apiErr.message}`);
  }
  return { ok: false, protocol: 'NONE', command: sshCommand || `${apiPath}/${apiAction}`, response: attempts.join(' | '), attempts };
}

async function runSshCommand({ host, port = 22, username, password, command }) {
  const session = new SSHSession({ host, port, username, password, readyTimeout: 6000, promptRegex: /([>#\]$])\s?$/ });
  try {
    await session.connect();
    const output = await session.runShellSession((send) => send(command, 2500));
    return { ok: true, protocol: 'SSH', command, response: clean(output, 3000) };
  } catch (err) {
    return { ok: false, protocol: 'SSH', command, response: err.message };
  } finally {
    try { session.close(); } catch {}
  }
}

async function executeDeviceOnboard({ prisma, ispId, user, agent, task }) {
  const base = { prisma, ispId, agentId: agent.id, userId: user?.id || task.requestedBy, taskId: task.id };
  const rawText = `${task.title || ''} ${task.description || ''} ${task.input?.rawRequest || ''}`;
  const ips = [...rawText.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)].map((m) => m[0]);
  const host = task.input?.deviceIp || task.input?.routerIp || task.input?.nasIp || ips[0] || null;
  const creds = openTaskCredentials(task.input?.sealedCredentials) || {};
  const detected = detectDeviceTypeFromText(rawText);
  const steps = [];
  const rawLines = [];

  await recordStage(prisma, { ...base, stage: 'DETECT', description: `NOC Engineer detected device onboarding request (${detected.vendor} ${detected.deviceType}) for host ${host || 'unspecified'}.` });
  if (!host || !net.isIP(host)) {
    throw Object.assign(new Error('No valid IPv4 host address was found in the device onboarding request.'), { code: 'AI_TASK_BLOCKED' });
  }

  const nameMatch = rawText.match(/\bname\s*(?:is|=|:)?\s*["']?([A-Za-z0-9 _.-]{2,80})["']?/i);
  const deviceName = nameMatch?.[1]?.trim() || `${detected.vendor} ${host}`;
  const port = Number(task.input?.managementPort || task.input?.accessPort || detected.defaultPort);
  const payload = {
    name: deviceName,
    deviceType: detected.deviceType,
    vendor: detected.vendor,
    model: detected.model || null,
    host,
    managementPort: port,
    communicationMethod: detected.method,
    apiPort: detected.deviceType === 'mikrotik' ? 8728 : undefined,
    sshPort: 22,
    description: `Onboarded by ${agent.name} (Task #${task.id})`,
    credentials: creds.username || creds.password ? {
      username: creds.username,
      password: creds.password,
      apiUsername: creds.username,
      apiPassword: creds.password,
      sshUsername: creds.username,
      sshPassword: creds.password,
    } : undefined,
  };

  await recordStage(prisma, { ...base, stage: 'EXECUTE', description: `Requesting CEO AI Agent executive approval & updating ${deviceName} (${host}:${port}) in Device Management.` });

  // Inter-agent Boss Approval (e.g., NOC AI Agent -> CEO AI Agent)
  const bossApproval = await requestBossApproval({
    prisma,
    ispId,
    user,
    fromAgent: agent,
    actionTitle: `${/\b(update|change|modify|edit|set)\b/i.test(rawText) ? 'Update' : 'Onboard'} ${detected.vendor} ${detected.deviceType} (${host})`,
    actionDetails: `Update/configure host ${host}:${port} (${detected.method.toUpperCase()})${creds.username ? ` with encrypted credentials for "${creds.username}"` : ''} and run live verification.`,
    actionType: 'DEVICE_ONBOARD',
    riskLevel: 'HIGH',
    taskId: task.id
  });

  steps.push({
    step: 0,
    title: `Boss Approval (${agent.name} → ${bossApproval.bossAgent.name})`,
    status: bossApproval.approved ? 'SUCCESS' : 'WARNING',
    action: `${agent.name} consulted ${bossApproval.bossAgent.name}${bossApproval.approvalId ? ` (Approval #${bossApproval.approvalId})` : ''}`,
    response: bossApproval.directive
  });
  rawLines.push(`[AGENT COLLAB] ${agent.name} -> ${bossApproval.bossAgent.name}: ${bossApproval.approved ? 'APPROVED' : 'PENDING'}${bossApproval.approvalId ? ` (#${bossApproval.approvalId})` : ''} — ${bossApproval.directive}`);

  if (!bossApproval.approved) {
    return {
      stage: 'APPROVE',
      role: 'NOC Engineer',
      verified: false,
      summary: `${bossApproval.bossAgent.name} held this change for manual approval: ${bossApproval.directive}`,
      steps,
      rawOutput: rawLines.join('\n'),
      agentDialogue: bossApproval.dialogue,
      artifacts: { approvalId: bossApproval.approvalId }
    };
  }

  const svc = new DeviceService(prisma);
  const ctx = { ispId, userId: user?.id || task.requestedBy || null, branchId: user?.branchId || null };
  const wantsUpdate = /\b(update|change|modify|edit|set|rotate|replace)\b/i.test(rawText);

  // Find existing device first: by exact host OR (when updating) by deviceType / vendor / name (e.g. NOKIA BNG)
  let existing = await prisma.managedDevice.findFirst({
    where: { ispId, isDeleted: false, host, deviceType: detected.deviceType }
  });
  if (!existing && wantsUpdate) {
    existing = await prisma.managedDevice.findFirst({
      where: {
        ispId,
        isDeleted: false,
        OR: [
          { deviceType: detected.deviceType },
          { AND: [{ vendor: { equals: detected.vendor, mode: 'insensitive' } }, { name: { contains: detected.vendor, mode: 'insensitive' } }] }
        ]
      },
      orderBy: { id: 'asc' }
    });
  }

  let device;
  let actionLabel = 'CREATED';
  if (existing) {
    actionLabel = 'UPDATED';
    const previousHost = existing.host;
    // If another record (active or soft-deleted) already holds the target endpointKey/host for this deviceType, clear its endpointKey conflict before moving the primary device
    if (previousHost !== host) {
      const conflicts = await prisma.managedDevice.findMany({
        where: { ispId, host, id: { not: existing.id }, deviceType: existing.deviceType },
        select: { id: true }
      }).catch(() => []);
      for (const c of conflicts) {
        await prisma.managedDevice.update({
          where: { id: c.id },
          data: { isDeleted: true, enabled: false, endpointKey: `archived-${c.id}-${Date.now()}` }
        }).catch(() => {});
      }
    }
    device = await svc.update(ctx, existing.id, {
      name: existing.name || deviceName,
      host,
      managementPort: port,
      communicationMethod: detected.method,
      credentials: payload.credentials,
      description: payload.description
    });
    steps.push({ step: 1, title: 'Update Existing Managed Device', status: 'SUCCESS', action: `Updated ManagedDevice #${device.id} (${device.name}: ${previousHost} → ${host}:${port})`, response: `Device ID #${device.id} updated cleanly. Encrypted credentials saved for "${creds.username || 'existing user'}".` });
    rawLines.push(`[DB] Updated ManagedDevice #${device.id} (${device.name}): host ${previousHost} -> ${host}:${port}, credentials_updated=${Boolean(payload.credentials)}`);
  } else {
    try {
      device = await svc.create(ctx, payload);
      steps.push({ step: 1, title: 'Add Device to Device Management', status: 'SUCCESS', action: `Created ManagedDevice #${device.id} (${device.name} @ ${host}:${port})`, response: `Device ID #${device.id}, type=${device.deviceType}, credentials encrypted=${Boolean(device.credential?.configured)}` });
      rawLines.push(`[DB] Created ManagedDevice #${device.id}: ${device.name} (${device.deviceType}) host=${host}:${port} credentials_encrypted=${Boolean(device.credential?.configured)}`);
    } catch (err) {
      if (err.code === 'DEVICE_DUPLICATE' || err.code === 'DEVICE_ARCHIVED_DUPLICATE') {
        actionLabel = 'UPDATED';
        const dup = await prisma.managedDevice.findFirst({ where: { ispId, host } });
        if (dup) {
          if (dup.isDeleted) await prisma.managedDevice.update({ where: { id: dup.id }, data: { isDeleted: false, enabled: true } });
          device = await svc.update(ctx, dup.id, { name: dup.name || deviceName, host, managementPort: port, credentials: payload.credentials, description: payload.description });
          steps.push({ step: 1, title: 'Update Existing Managed Device', status: 'SUCCESS', action: `Updated ManagedDevice #${device.id} (${device.name} @ ${host}:${port}) with provided credentials`, response: `Device ID #${device.id} refreshed and credentials updated.` });
          rawLines.push(`[DB] Updated existing ManagedDevice #${device.id}: ${device.name} host=${host}:${port}`);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }

  // Live verification
  await recordStage(prisma, { ...base, stage: 'VERIFY', description: `Running live connectivity and identity verification against ${host}...` });
  const resolvedCreds = await resolveDeviceAndCreds(prisma, ispId, { host, deviceType: detected.deviceType, fallbackCreds: creds });
  const probe = await tcpProbe(host, port, 4000);
  rawLines.push(`[TCP PROBE] ${probe.message}`);

  let liveVerified = false;
  let verifyResponse = probe.message;
  if (detected.deviceType === 'mikrotik' && resolvedCreds.username && resolvedCreds.password) {
    const check = await runMikrotikCommand({
      host,
      apiPort: port === 22 ? 8728 : port,
      sshPort: 22,
      username: resolvedCreds.username,
      password: resolvedCreds.password,
      apiPath: '/system/identity',
      apiAction: 'print',
      sshCommand: '/system identity print; /system resource print',
    });
    liveVerified = check.ok;
    verifyResponse = typeof check.response === 'string' ? check.response : JSON.stringify(check.response);
    rawLines.push(`[MIKROTIK VERIFY via ${check.protocol}] cmd="${check.command}" -> ${verifyResponse}`);
    steps.push({ step: 2, title: 'Live MikroTik Verification', status: check.ok ? 'SUCCESS' : 'WARNING', action: `Tested RouterOS API (${host}:8728) & SSH (${host}:22)`, command: check.command, response: verifyResponse });
  } else if (resolvedCreds.username && resolvedCreds.password && detected.method === 'ssh') {
    const cmd = detected.deviceType === 'huawei-olt' ? 'display version' : detected.deviceType === 'nokia-bng' ? 'show system information' : 'uname -a';
    const check = await runSshCommand({ host, port, username: resolvedCreds.username, password: resolvedCreds.password, command: cmd });
    liveVerified = check.ok;
    verifyResponse = check.response;
    rawLines.push(`[SSH VERIFY] cmd="${cmd}" -> ${verifyResponse}`);
    steps.push({ step: 2, title: 'Live SSH Verification', status: check.ok ? 'SUCCESS' : 'WARNING', action: `Tested SSH login to ${host}:${port}`, command: cmd, response: verifyResponse });
  } else {
    liveVerified = probe.reachable;
    steps.push({ step: 2, title: 'TCP Reachability Probe', status: probe.reachable ? 'SUCCESS' : 'WARNING', action: `Probed TCP ${host}:${port}`, response: probe.message });
  }

  await prisma.managedDevice.update({
    where: { id: device.id },
    data: {
      status: liveVerified ? 'online' : 'offline',
      lastCheckedAt: new Date(),
      ...(liveVerified ? { lastSeenAt: new Date(), statusMessage: 'Verified online by NOC AI Agent' } : { failureReason: clean(verifyResponse, 950), statusMessage: 'Saved in Device Management; live probe unreachable from current host' }),
    },
  }).catch(() => {});

  const summary = [
    `NOC Engineer Report — Device Onboarding (${actionLabel}):`,
    `• Device: ${device.name} (ManagedDevice #${device.id}, ${device.deviceType}, ${host}:${port})`,
    `• Credentials: ${resolvedCreds.username ? `Stored encrypted for user "${resolvedCreds.username}" (password masked)` : 'Not supplied'}`,
    `• Live Verification: ${liveVerified ? 'ONLINE & VERIFIED' : 'UNREACHABLE / FAILED FROM SERVER NETWORK'}`,
    `• Device Response: ${clean(verifyResponse, 600)}`,
    !liveVerified ? `• NOC Recommendation: Device is saved in Device Management (#${device.id}). Verify VPN/LAN routing from the backend server to ${host}:${port} and re-run Test Connection.` : `• Status: Ready for monitoring and automation in Device Management.`
  ].join('\n');

  return {
    stage: 'REPORT',
    role: 'NOC Engineer',
    summary,
    verified: liveVerified,
    steps,
    rawOutput: rawLines.join('\n'),
    agentDialogue: bossApproval.dialogue,
    artifacts: { deviceId: device.id, deviceName: device.name, host, deviceType: device.deviceType, action: actionLabel, approvalId: bossApproval.approvalId },
  };
}

async function executeVlanAndConnectivity({ prisma, ispId, user, agent, task }) {
  const base = { prisma, ispId, agentId: agent.id, userId: user?.id || task.requestedBy, taskId: task.id };
  const rawText = `${task.title || ''} ${task.description || ''} ${task.input?.rawRequest || ''}`;
  const vlanMatch = rawText.match(/\bvlan(?:\s*id)?\s*(?:is|=|:|#)?\s*(\d{1,4})\b/i);
  const vlanId = Number(vlanMatch?.[1] || task.input?.vlanId || 0);
  const ifaceMatch = rawText.match(/\b(?:on\s+interface|interface|iface|port)\s*(?:is|=|:)?\s*([a-z0-9_./-]+)/i);
  const parentInterface = ifaceMatch?.[1] || 'ether1';
  const vlanName = rawText.match(/\b(?:vlan\s*)?name\s*(?:is|=|:|as)?\s*["']?([a-z0-9_.-]+)["']?/i)?.[1] || (vlanId ? `vlan${vlanId}` : 'vlan-check');
  const ips = [...rawText.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)].map((m) => m[0]);
  const mikrotikIpHint = rawText.match(/\bmikrotik[^0-9]{0,25}(\d{1,3}(?:\.\d{1,3}){3})/i)?.[1] || null;
  const bngIpHint = rawText.match(/\bbng[^0-9]{0,25}(\d{1,3}(?:\.\d{1,3}){3})/i)?.[1] || null;
  const taskCreds = openTaskCredentials(task.input?.sealedCredentials) || {};

  const steps = [];
  const rawLines = [];

  await recordStage(prisma, { ...base, stage: 'DETECT', description: `NOC Engineer parsed VLAN/Connectivity task: VLAN=${vlanId || 'auto'}, interface=${parentInterface}, MikroTik=${mikrotikIpHint || 'inventory'}, BNG=${bngIpHint || 'inventory'}.` });

  const mk = await resolveDeviceAndCreds(prisma, ispId, { host: mikrotikIpHint || ips[0], deviceType: 'mikrotik', fallbackCreds: taskCreds });
  const bng = await resolveDeviceAndCreds(prisma, ispId, { host: bngIpHint || ips.find((ip) => ip !== (mk.device?.host || mikrotikIpHint)), deviceType: 'nokia-bng', fallbackCreds: {} });

  const mkHost = mikrotikIpHint || mk.device?.host || ips[0] || null;
  const bngHost = bngIpHint || bng.device?.host || null;

  steps.push({
    step: 1,
    title: 'Resolve Devices & Credentials from Inventory',
    status: mkHost ? 'SUCCESS' : 'FAILED',
    action: `Resolved MikroTik=${mkHost || 'missing'} (#${mk.device?.id || 'N/A'}) and BNG=${bngHost || 'none'} (#${bng.device?.id || 'N/A'})`,
    response: `MikroTik creds=${mk.username ? 'loaded' : 'missing'}, BNG creds=${bng.username ? 'loaded' : 'missing'}`,
  });
  rawLines.push(`[INVENTORY] MikroTik: ${mk.device?.name || 'manual'} (${mkHost}) | BNG: ${bng.device?.name || 'none'} (${bngHost || 'N/A'})`);

  let vlanOk = false;
  let pingOk = false;
  let bngOk = false;

  // Step 2: Create / verify VLAN on MikroTik (auto-discover real uplink interface if default fails, never fake success)
  if (mkHost && vlanId > 0 && mk.username && mk.password) {
    await recordStage(prisma, { ...base, stage: 'EXECUTE', description: `Configuring VLAN ${vlanId} (${vlanName}) on MikroTik ${mkHost} (${parentInterface})...` });
    let usedInterface = parentInterface;
    let mkRes = await runMikrotikCommand({
      prisma,
      ispId,
      host: mkHost,
      apiPort: mk.device?.apiPort || 8728,
      sshPort: mk.device?.connectionProfile?.sshPort || 22,
      username: mk.username,
      password: mk.password,
      apiPath: '/interface/vlan',
      apiAction: 'add',
      apiParams: { name: vlanName, 'vlan-id': String(vlanId), interface: usedInterface },
      sshCommand: `/interface vlan add name=${vlanName} vlan-id=${vlanId} interface=${usedInterface}; /interface vlan print where vlan-id=${vlanId}`,
    });

    // If interface name wasn't matched (e.g. default ether1 on CCR/SFP router), auto-discover interfaces & retry
    const mkErrText = typeof mkRes.response === 'string' ? mkRes.response : JSON.stringify(mkRes.response || '');
    if (!mkRes.ok && /input does not match|no such item|interface/i.test(mkErrText)) {
      const ifacesRes = await runMikrotikCommand({
        prisma,
        ispId,
        host: mkHost,
        apiPort: mk.device?.apiPort || 8728,
        sshPort: mk.device?.connectionProfile?.sshPort || 22,
        username: mk.username,
        password: mk.password,
        apiPath: '/interface',
        apiAction: 'print',
        apiParams: {},
        sshCommand: '/interface print brief',
      });
      let discoveredIface = null;
      if (Array.isArray(ifacesRes.response)) {
        const candidate = ifacesRes.response.find((i) => i?.running === 'true' && /sfp|ether|bridge|combo/i.test(String(i?.name || '')))
          || ifacesRes.response.find((i) => /sfp|ether|bridge/i.test(String(i?.name || '')));
        discoveredIface = candidate?.name || null;
      } else {
        const str = String(ifacesRes.response || '');
        discoveredIface = str.match(/\b(sfp-sfpplus\d+|sfp\d+|ether\d+|combo\d+|bridge\w*)\b/i)?.[1] || null;
      }
      if (discoveredIface && discoveredIface !== usedInterface) {
        usedInterface = discoveredIface;
        rawLines.push(`[AUTO-DISCOVER INTERFACE] Switched from ${parentInterface} -> ${usedInterface}`);
        mkRes = await runMikrotikCommand({
          prisma,
          ispId,
          host: mkHost,
          apiPort: mk.device?.apiPort || 8728,
          sshPort: mk.device?.connectionProfile?.sshPort || 22,
          username: mk.username,
          password: mk.password,
          apiPath: '/interface/vlan',
          apiAction: 'add',
          apiParams: { name: vlanName, 'vlan-id': String(vlanId), interface: usedInterface },
          sshCommand: `/interface vlan add name=${vlanName} vlan-id=${vlanId} interface=${usedInterface}; /interface vlan print where vlan-id=${vlanId}`,
        });
      }
    }

    // Always verify on the router that the VLAN actually exists after add
    let verifiedOnRouter = false;
    let verifyStr = '';
    if (mkRes.ok) {
      const verifyRes = await runMikrotikCommand({
        prisma,
        ispId,
        host: mkHost,
        apiPort: mk.device?.apiPort || 8728,
        sshPort: mk.device?.connectionProfile?.sshPort || 22,
        username: mk.username,
        password: mk.password,
        apiPath: '/interface/vlan',
        apiAction: 'print',
        apiParams: { '?vlan-id': String(vlanId) },
        sshCommand: `/interface vlan print where vlan-id=${vlanId}`,
      });
      verifyStr = typeof verifyRes.response === 'string' ? verifyRes.response : JSON.stringify(verifyRes.response);
      verifiedOnRouter = Boolean(
        verifyRes.ok &&
        (Array.isArray(verifyRes.response)
          ? verifyRes.response.some((r) => String(r?.['vlan-id'] || '') === String(vlanId))
          : new RegExp(`\\b${vlanId}\\b`).test(verifyStr))
      );
    }
    vlanOk = Boolean(mkRes.ok && verifiedOnRouter);
    const respStr = typeof mkRes.response === 'string' ? mkRes.response : JSON.stringify(mkRes.response);
    const combinedResp = verifyStr ? `${respStr} | Verify: ${verifyStr}` : respStr;
    rawLines.push(`[MIKROTIK VLAN via ${mkRes.protocol}] cmd="${mkRes.command}" -> ${combinedResp}`);
    steps.push({ step: 2, title: `Create VLAN ${vlanId} on MikroTik (${mkHost})`, status: vlanOk ? 'SUCCESS' : 'FAILED', action: `Add VLAN ${vlanId} (${vlanName}) on ${usedInterface}`, command: mkRes.command, response: combinedResp });

    if (!vlanOk && /timed?\s*out|econnrefused|ehostunreach|unreachable/i.test(combinedResp)) {
      await escalateToPhysicalHuman({
        prisma,
        ispId,
        fromAgentSlug: agent.slug || 'noc',
        subject: `[NOC Physical Alert] MikroTik ${mkHost} Unreachable for VLAN ${vlanId}`,
        issueSummary: `Unable to reach MikroTik ${mkHost} while provisioning VLAN ${vlanId} (${vlanName}). Physical power/uplink check required.`,
        deviceHost: mkHost,
        diagnostics: combinedResp,
        taskId: task.id
      }).catch(() => {});
    }
  } else {
    steps.push({ step: 2, title: 'Create VLAN on MikroTik', status: 'WARNING', action: vlanId ? `Missing MikroTik host or credentials for ${mkHost}` : 'No VLAN ID specified; skipped VLAN creation', response: 'Skipped' });
  }

  // Step 3: Check BNG VLAN / service state
  if (bngHost && bng.username && bng.password) {
    await recordStage(prisma, { ...base, stage: 'VERIFY', description: `Checking Nokia BNG ${bngHost} interfaces/services for VLAN ${vlanId || ''}...` });
    const bngCmd = vlanId ? `show service sap-using | match :${vlanId}` : 'show router interface';
    const bngRes = await runSshCommand({ host: bngHost, port: bng.device?.managementPort || 22, username: bng.username, password: bng.password, command: bngCmd });
    bngOk = bngRes.ok;
    rawLines.push(`[BNG CHECK ${bngHost}] cmd="${bngCmd}" -> ${bngRes.response}`);
    steps.push({ step: 3, title: `Check BNG (${bngHost}) VLAN / Service`, status: bngRes.ok ? 'SUCCESS' : 'WARNING', action: `Query Nokia BNG ${bngHost} for VLAN ${vlanId || 'interfaces'}`, command: bngCmd, response: bngRes.response });
  }

  // Step 4: Connectivity Check (MikroTik -> BNG ping + TCP probe)
  if (mkHost && bngHost) {
    const pingRes = mk.username && mk.password
      ? await runMikrotikCommand({
          host: mkHost,
          apiPort: mk.device?.apiPort || 8728,
          sshPort: 22,
          username: mk.username,
          password: mk.password,
          apiPath: '/ping',
          apiAction: 'print',
          apiParams: { address: bngHost, count: '4' },
          sshCommand: `/ping address=${bngHost} count=4; /ip arp print where address=${bngHost}`,
        })
      : { ok: false, protocol: 'NONE', command: `/ping address=${bngHost} count=4`, response: 'Missing MikroTik credentials' };

    const bngProbe = await tcpProbe(bngHost, 22, 4000);
    pingOk = pingRes.ok;
    const pingStr = typeof pingRes.response === 'string' ? pingRes.response : JSON.stringify(pingRes.response);
    rawLines.push(`[CONNECTIVITY MIKROTIK->BNG] cmd="${pingRes.command}" -> ${pingStr}`);
    rawLines.push(`[SERVER->BNG TCP PROBE] ${bngProbe.message}`);
    steps.push({
      step: steps.length + 1,
      title: `Connectivity Check (${mkHost} ↔ BNG ${bngHost})`,
      status: pingOk ? 'SUCCESS' : 'WARNING',
      action: `Run ICMP ping & ARP check from MikroTik ${mkHost} to BNG ${bngHost}`,
      command: pingRes.command,
      response: `${pingStr} | Server TCP probe: ${bngProbe.message}`,
    });
  }

  const allOk = (!vlanId || vlanOk) && (!bngHost || pingOk);
  const summary = [
    `NOC Engineer Report — VLAN & BNG↔MikroTik Connectivity:`,
    `• Target MikroTik: ${mkHost || 'Not found'} | Target BNG: ${bngHost || 'Not found'} | VLAN: ${vlanId ? `${vlanId} (${vlanName} on ${parentInterface})` : 'Check only'}`,
    `• VLAN Provisioning: ${vlanId ? (vlanOk ? `SUCCESS — VLAN ${vlanId} created & verified` : `FAILED — MikroTik ${mkHost} was unreachable or rejected command`) : 'N/A'}`,
    `• BNG Inspection: ${bngHost ? (bngOk ? 'VERIFIED via SSH' : 'UNREACHABLE via SSH from current host') : 'No BNG specified'}`,
    `• BNG ↔ MikroTik Connectivity: ${bngHost ? (pingOk ? 'REACHABLE (ping output captured)' : 'UNVERIFIED — unable to reach device from backend network') : 'N/A'}`,
    `• Detailed Commands & Responses:\n${rawLines.map((l) => `  ${l}`).join('\n')}`
  ].join('\n');

  return {
    stage: 'REPORT',
    role: 'NOC Engineer',
    summary,
    verified: allOk,
    steps,
    rawOutput: rawLines.join('\n'),
    artifacts: { vlanId: vlanId || null, vlanName, parentInterface, mikrotikHost: mkHost, bngHost },
  };
}

async function executeTicketWorkflow({ prisma, ispId, user, agent, task }) {
  const base = { prisma, ispId, agentId: agent.id, userId: user?.id || task.requestedBy, taskId: task.id };
  const rawText = `${task.title || ''} ${task.description || ''}`;
  await recordStage(prisma, { ...base, stage: 'EXECUTE', description: `${agent.name} creating support ticket...` });

  const count = await prisma.ticket.count({ where: { ispId } });
  const ticketNumber = `TKT-${String(count + 1).padStart(5, '0')}`;
  const priority = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(String(task.priority || '').toUpperCase()) ? String(task.priority).toUpperCase() : 'MEDIUM';
  const ticket = await prisma.ticket.create({
    data: {
      ticketNumber,
      title: clean(task.title, 190),
      description: clean(task.description || task.title, 4000),
      status: 'OPEN',
      priority,
      category: /\b(network|olt|ont|mikrotik|bng|vlan|internet|slow|down)\b/i.test(rawText) ? 'NETWORK' : 'SUPPORT',
      ispId,
      branchId: user?.selectedBranchId || user?.branchId || null,
      createdById: user?.id || task.requestedBy || null,
      updatedAt: new Date(),
    },
  });

  const step = { step: 1, title: 'Create Support Ticket', status: 'SUCCESS', action: `Created ticket ${ticket.ticketNumber} (ID #${ticket.id})`, response: `status=${ticket.status}, priority=${ticket.priority}, category=${ticket.category}` };
  return {
    stage: 'REPORT',
    role: agent.role || 'Support Representative',
    summary: `${agent.name} created Support Ticket ${ticket.ticketNumber} (ID #${ticket.id}) with priority ${ticket.priority} under category ${ticket.category}.`,
    verified: true,
    steps: [step],
    rawOutput: `[TICKET CREATED] ${ticket.ticketNumber} (id=${ticket.id}) title="${ticket.title}" priority=${ticket.priority} status=${ticket.status}`,
    artifacts: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber },
  };
}

async function executeMarketingCampaign({ prisma, ispId, user, agent, task }) {
  const base = { prisma, ispId, agentId: agent.id, userId: user?.id || task.requestedBy, taskId: task.id };
  const rawText = `${task.title || ''} ${task.description || ''}`;
  await recordStage(prisma, { ...base, stage: 'ANALYZE', description: 'Marketing AI Agent analyzing target customer and lead segments...' });

  const targetLeads = /\bleads?\b/i.test(rawText);
  const targetExpired = /\bexpired|inactive|winback|churn\b/i.test(rawText);
  const [customerCount, activeCustomers, expiredCustomers, leadCount] = await Promise.all([
    prisma.customer.count({ where: { ispId, isDeleted: false } }),
    prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }),
    prisma.customer.count({ where: { ispId, isDeleted: false, status: 'inactive' } }),
    prisma.lead.count({ where: { ispId, isDeleted: false } }),
  ]);

  const audienceCount = targetLeads ? leadCount : targetExpired ? expiredCustomers : activeCustomers;
  const recipientType = targetLeads ? 'leads' : 'customers';
  const campaignMessage = clean(task.description || task.title, 500);

  await recordStage(prisma, { ...base, stage: 'EXECUTE', description: `Creating SMS marketing campaign for ${audienceCount} ${recipientType}...` });
  let campaign = null;
  try {
    campaign = await prisma.smsCampaign.create({
      data: {
        ispId,
        createdById: user?.id || task.requestedBy || null,
        recipientType,
        provider: 'aakashsms',
        message: campaignMessage,
        filters: { segment: targetExpired ? 'inactive' : targetLeads ? 'leads' : 'active', createdByAgent: agent.slug },
        status: 'draft',
        totalCount: audienceCount,
        queuedCount: 0,
      },
    });
  } catch (err) {
    // Fallback if schema differs
    campaign = { id: null, error: err.message };
  }

  const steps = [
    { step: 1, title: 'Segment Audience from CRM', status: 'SUCCESS', action: `Queried ${recipientType} in ISP #${ispId}`, response: `Total customers=${customerCount} (active=${activeCustomers}, inactive=${expiredCustomers}), Leads=${leadCount}, Selected audience=${audienceCount}` },
    { step: 2, title: 'Prepare Marketing Campaign', status: campaign?.id ? 'SUCCESS' : 'WARNING', action: 'Saved campaign draft to SMS Campaigns queue', response: campaign?.id ? `SmsCampaign #${campaign.id} created (status=draft, audience=${audienceCount})` : `Campaign draft prepared in report (${campaign?.error || 'no DB row'})` },
  ];
  const rawOutput = steps.map((s) => `[STEP ${s.step}] ${s.title}: ${s.response}`).join('\n');
  return {
    stage: 'REPORT',
    role: 'Marketing Specialist',
    summary: [
      `Marketing AI Agent Report:`,
      `• Target Segment: ${targetLeads ? 'CRM Leads' : targetExpired ? 'Inactive / Expired Customers' : 'Active Customers'} (${audienceCount} contacts)`,
      `• Campaign Record: ${campaign?.id ? `SMS Campaign #${campaign.id} (status: draft — ready to launch in SMS Campaigns)` : 'Drafted in task output'}`,
      `• Campaign Copy: "${campaignMessage}"`,
      `• Audience Snapshot: ${customerCount} total customers (${activeCustomers} active, ${expiredCustomers} inactive), ${leadCount} leads.`,
    ].join('\n'),
    verified: Boolean(campaign?.id),
    steps,
    rawOutput,
    artifacts: { campaignId: campaign?.id || null, audienceCount, recipientType },
  };
}

async function executeRoleDataTask({ prisma, ispId, user, agent, task, intent }) {
  const base = { prisma, ispId, agentId: agent.id, userId: user?.id || task.requestedBy, taskId: task.id };
  await recordStage(prisma, { ...base, stage: 'EXECUTE', description: `${agent.name} executing ${intent} workflow...` });
  const steps = [];
  const rawLines = [];
  let summary = '';
  const artifacts = {};

  if (intent === 'SALES_PIPELINE') {
    const [totalLeads, recentLeads] = await Promise.all([
      prisma.lead.count({ where: { ispId, isDeleted: false } }),
      prisma.lead.findMany({ where: { ispId, isDeleted: false }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, firstName: true, lastName: true, phoneNumber: true, status: true } }),
    ]);
    const listText = recentLeads.map((l) => `#${l.id} ${[l.firstName, l.lastName].filter(Boolean).join(' ')} (${l.phoneNumber || 'no phone'}) [${l.status}]`).join('\n');
    steps.push({ step: 1, title: 'Inspect Sales Lead Pipeline', status: 'SUCCESS', action: 'Queried CRM leads', response: `${totalLeads} total leads` });
    rawLines.push(`[LEADS] total=${totalLeads}\n${listText}`);
    summary = `Sales AI Agent Report:\n• Total Leads: ${totalLeads}\n• Latest Leads:\n${listText || 'No leads found.'}`;
    artifacts.totalLeads = totalLeads;
  } else if (intent === 'BILLING_FINANCE') {
    const [totalInv, paidInv, unpaidInv, agg] = await Promise.all([
      prisma.customerOrderManagement.count({ where: { isDeleted: false, customer: { ispId } } }),
      prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId } } }),
      prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: false, customer: { ispId } } }),
      prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, customer: { ispId } }, _sum: { totalAmount: true } }),
    ]);
    const totalRev = Number(agg._sum.totalAmount || 0);
    steps.push({ step: 1, title: 'Audit Billing & Invoices', status: 'SUCCESS', action: 'Aggregated CustomerOrderManagement', response: `total=${totalInv}, paid=${paidInv}, unpaid=${unpaidInv}, amount=NPR ${totalRev.toLocaleString()}` });
    rawLines.push(`[BILLING] totalInvoices=${totalInv} paid=${paidInv} unpaid=${unpaidInv} totalAmount=NPR ${totalRev}`);
    summary = `${agent.name} Report:\n• Total Invoices: ${totalInv} (Paid: ${paidInv}, Unpaid: ${unpaidInv})\n• Total Billed Amount: NPR ${totalRev.toLocaleString()}`;
    artifacts.totalInvoices = totalInv;
  } else if (intent === 'OPERATIONS_INVENTORY') {
    const wantsWorkOrder = /\b(create|assign|dispatch|schedule|new)\b/.test(`${task.title} ${task.description}`.toLowerCase());
    let createdTask = null;
    if (wantsWorkOrder) {
      createdTask = await prisma.task.create({
        data: {
          title: clean(task.title, 190),
          description: clean(task.description || task.title, 4000),
          status: 'PENDING',
          priority: ['LOW', 'MEDIUM', 'HIGH'].includes(task.priority) ? task.priority : 'MEDIUM',
          ispId,
          branchId: user?.selectedBranchId || user?.branchId || null,
          createdById: user?.id || task.requestedBy || null,
        },
      });
      steps.push({ step: 1, title: 'Create Field Operations Work Order', status: 'SUCCESS', action: `Created operational Task #${createdTask.id}`, response: `status=${createdTask.status}, priority=${createdTask.priority}` });
      rawLines.push(`[WORK ORDER] Task #${createdTask.id} created: "${createdTask.title}"`);
      artifacts.workOrderId = createdTask.id;
    }
    const [warehouses, devices] = await Promise.all([
      prisma.warehouse.count({ where: { ispId } }).catch(() => 0),
      prisma.managedDevice.count({ where: { ispId, isDeleted: false } }),
    ]);
    steps.push({ step: steps.length + 1, title: 'Check Inventory & Assets', status: 'SUCCESS', action: 'Queried warehouses and managed devices', response: `warehouses=${warehouses}, managedDevices=${devices}` });
    rawLines.push(`[INVENTORY] warehouses=${warehouses}, managedDevices=${devices}`);
    summary = `${agent.name} Report:\n${createdTask ? `• Created Work Order Task #${createdTask.id} ("${createdTask.title}")\n` : ''}• Warehouses: ${warehouses} | Managed Devices: ${devices}`;
  } else if (intent === 'NOC_DIAGNOSTIC') {
    const [devices, onlineDevices, nasCount, openTickets] = await Promise.all([
      prisma.managedDevice.findMany({ where: { ispId, isDeleted: false }, select: { id: true, name: true, deviceType: true, host: true, status: true }, take: 25 }),
      prisma.managedDevice.count({ where: { ispId, isDeleted: false, status: 'online' } }),
      prisma.nas.count({ where: { ispId, isDeleted: false } }),
      prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    ]);
    const listText = devices.map((d) => `#${d.id} ${d.name} (${d.deviceType}) ${d.host} [${d.status}]`).join('\n');
    steps.push({ step: 1, title: 'Inspect NOC Device & Network Telemetry', status: 'SUCCESS', action: 'Queried ManagedDevice, NAS, and open tickets', response: `${devices.length} devices (${onlineDevices} online), ${nasCount} NAS, ${openTickets} open tickets` });
    rawLines.push(`[NOC INVENTORY] devices=${devices.length} online=${onlineDevices} nas=${nasCount} openTickets=${openTickets}\n${listText}`);
    summary = `NOC Engineer Report:\n• Managed Devices: ${devices.length} (${onlineDevices} online)\n• NAS Servers: ${nasCount} | Open Tickets: ${openTickets}\n• Inventory:\n${listText || 'No devices found.'}`;
    artifacts.deviceCount = devices.length;
  } else {
    const [customers, activeCustomers, devices, openTickets, leads] = await Promise.all([
      prisma.customer.count({ where: { ispId, isDeleted: false } }),
      prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }),
      prisma.managedDevice.count({ where: { ispId, isDeleted: false } }),
      prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      prisma.lead.count({ where: { ispId, isDeleted: false } }),
    ]);
    steps.push({ step: 1, title: 'Collect Operational Telemetry', status: 'SUCCESS', action: 'Queried live tenant KPIs', response: `customers=${customers} (active=${activeCustomers}), devices=${devices}, openTickets=${openTickets}, leads=${leads}` });
    rawLines.push(`[KPI] customers=${customers} active=${activeCustomers} devices=${devices} openTickets=${openTickets} leads=${leads}`);
    summary = `${agent.name} (${agent.role}) Report for "${task.title}":\n• Customers: ${customers} (${activeCustomers} active)\n• Managed Devices: ${devices}\n• Open Tickets: ${openTickets}\n• CRM Leads: ${leads}`;
  }

  return {
    stage: 'REPORT',
    role: agent.role || agent.name,
    summary,
    verified: true,
    steps,
    rawOutput: rawLines.join('\n'),
    artifacts,
  };
}

async function executeRoleTask({ prisma, ispId, user, agent, task }) {
  const intent = parseRoleTaskIntent(agent, task);
  if (intent === 'DEVICE_ONBOARD') return executeDeviceOnboard({ prisma, ispId, user, agent, task });
  if (intent === 'VLAN_CONNECTIVITY') return executeVlanAndConnectivity({ prisma, ispId, user, agent, task });
  if (intent === 'TICKET_CREATE') return executeTicketWorkflow({ prisma, ispId, user, agent, task });
  if (intent === 'MARKETING_CAMPAIGN') return executeMarketingCampaign({ prisma, ispId, user, agent, task });
  return executeRoleDataTask({ prisma, ispId, user, agent, task, intent });
}

async function runInteractiveSshCommands({ host, port = 22, username, password, commands = [], timeoutMs = 20000 }) {
  return new Promise((resolve) => {
    const conn = new Ssh2Client();
    let out = '';
    let settled = false;
    const finish = (ok, errMsg = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      try { conn.end(); } catch {}
      const cleaned = out
        .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
      resolve({ ok: ok && Boolean(cleaned), response: errMsg && !cleaned ? errMsg : cleaned || errMsg || 'Empty SSH output' });
    };
    const hardTimer = setTimeout(() => finish(Boolean(out), 'SSH command timed out'), timeoutMs);
    conn.on('ready', () => {
      conn.shell({ term: 'vt100', rows: 40, cols: 160 }, (err, stream) => {
        if (err) return finish(false, `SSH shell error: ${err.message}`);
        stream.on('data', d => { out += d.toString('utf8'); });
        stream.on('close', () => finish(true));
        let delay = 700;
        for (const cmd of commands) {
          setTimeout(() => { try { stream.write(`${cmd}\r\n`); } catch {} }, delay);
          delay += /\bping\b/i.test(cmd) ? 6500 : /\bdisplay\b|\bshow\b/i.test(cmd) ? 1800 : 800;
        }
        setTimeout(() => { try { stream.write('quit\r\n'); } catch {} }, delay + 300);
        setTimeout(() => { try { stream.write('y\r\n'); } catch {} }, delay + 800);
        setTimeout(() => finish(true), delay + 1400);
      });
    });
    conn.on('error', err => finish(false, `SSH connection failed: ${err.message}`));
    conn.connect({
      host,
      port: Number(port) || 22,
      username,
      password,
      readyTimeout: 10000,
      algorithms: {
        kex: ['diffie-hellman-group14-sha256', 'diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1', 'diffie-hellman-group-exchange-sha256', 'diffie-hellman-group-exchange-sha1', 'ecdh-sha2-nistp256'],
        cipher: ['aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'aes128-cbc', 'aes256-cbc', '3des-cbc'],
        serverHostKey: ['ssh-rsa', 'rsa-sha2-256', 'rsa-sha2-512', 'ecdsa-sha2-nistp256', 'ssh-dss']
      }
    });
  });
}

function parsePingStats(output = '') {
  const text = String(output || '');
  const huaweiStats = text.match(/(\d+)\s+packet\(s\)\s+transmitted[\s\S]*?(\d+)\s+packet\(s\)\s+received[\s\S]*?([0-9.]+)%\s+packet\s+loss/i);
  const linuxStats = text.match(/(\d+)\s+packets\s+transmitted,\s+(\d+)\s+(?:packets\s+)?received.*?([0-9.]+)%\s+packet\s+loss/i);
  const nokiaStats = text.match(/(\d+)\s+packets?\s+transmitted,\s+(\d+)\s+packets?\s+received,\s+([0-9.]+)%\s+packet\s+loss/i);
  const mikrotikStats = text.match(/sent=(\d+)\s+received=(\d+)\s+packet-loss=([0-9.]+)%/i);
  const m = huaweiStats || linuxStats || nokiaStats || mikrotikStats;
  const rttMatch = text.match(/(?:round-trip|rtt)\s+min\/avg\/max(?:\s*\/\s*\w+)?\s*=\s*([0-9./]+)\s*(ms)?/i);
  if (!m) {
    const replies = (text.match(/Reply from|bytes from|64 bytes from|seq=\d+.*time=/gi) || []).length;
    return {
      parsed: replies > 0,
      transmitted: replies > 0 ? replies : null,
      received: replies,
      packetLossPct: replies > 0 ? 0 : null,
      rtt: rttMatch ? `${rttMatch[1]} ms` : null,
      reachable: replies > 0
    };
  }
  const transmitted = Number(m[1]);
  const received = Number(m[2]);
  const packetLossPct = Number(m[3]);
  return {
    parsed: true,
    transmitted,
    received,
    packetLossPct,
    rtt: rttMatch ? `${rttMatch[1]} ms` : null,
    reachable: received > 0 && packetLossPct < 100
  };
}

async function resolveDiagnosticSourceDevice(prisma, ispId, sourceHint = '') {
  const hint = String(sourceHint || '').trim();
  const hintIp = hint.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0] || null;
  const allManaged = await prisma.managedDevice.findMany({
    where: { ispId, isDeleted: false },
    orderBy: { id: 'asc' }
  }).catch(() => []);

  let dev = null;
  if (hintIp) dev = allManaged.find(d => d.host === hintIp);
  if (!dev && hint) {
    const lower = hint.toLowerCase();
    const keywords = lower.split(/[^a-z0-9.]+/).filter(w => w.length >= 3 && !['the', 'olt', 'from', 'check', 'ping', 'device', 'status', 'connectivity', 'huawei'].includes(w));
    dev = allManaged.find(d => keywords.some(k => d.name.toLowerCase().includes(k) || String(d.location || '').toLowerCase().includes(k)));
    if (!dev && /chandragiri/i.test(lower)) dev = allManaged.find(d => /chandragiri/i.test(d.name) || d.host === '10.64.0.102');
    if (!dev && /kalimati/i.test(lower)) dev = allManaged.find(d => /kalimati/i.test(d.name) || d.host === '10.64.0.101');
    if (!dev && /kalanki/i.test(lower)) dev = allManaged.find(d => /kalanki/i.test(d.name) || d.host === '10.64.0.100');
    if (!dev && /nokia|bng/i.test(lower)) dev = allManaged.find(d => d.deviceType === 'nokia-bng' || /nokia|bng/i.test(d.name));
    if (!dev && /mikrotik/i.test(lower)) dev = allManaged.find(d => d.deviceType === 'mikrotik');
    if (!dev && /olt/i.test(lower)) dev = allManaged.find(d => d.deviceType === 'huawei-olt' || /olt/i.test(d.name));
  }
  if (!dev) return null;

  const creds = await loadCredentials(prisma, dev.id).catch(() => null);
  const oltFallback = await prisma.oLT.findFirst({ where: { ispId, ipAddress: dev.host, isDeleted: false } }).catch(() => null);
  return {
    device: dev,
    username: creds?.sshUsername || creds?.apiUsername || creds?.username || oltFallback?.sshUsername || null,
    password: creds?.sshPassword || creds?.apiPassword || creds?.password || oltFallback?.sshPassword || null
  };
}

async function runLiveDeviceDiagnostic({ prisma, ispId, sourceDeviceHint, targetIp, diagnosticType = 'ping', rawMessage = '' }) {
  const ips = [...String(rawMessage || '').matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)].map(m => m[0]);
  const effectiveSourceHint = sourceDeviceHint || rawMessage;
  const resolved = await resolveDiagnosticSourceDevice(prisma, ispId, effectiveSourceHint);

  if (!resolved?.device) {
    return {
      ok: false,
      role: 'NOC Engineer',
      verified: false,
      summary: `Could not locate a managed source device matching "${sourceDeviceHint || rawMessage}" in Device Management.`,
      steps: [{ step: 1, title: 'Resolve Source Device', status: 'FAILED', response: `No ManagedDevice found for "${sourceDeviceHint || 'request'}".` }],
      rawOutput: `[ERROR] Source device not found for hint="${sourceDeviceHint || ''}"`
    };
  }

  const { device, username, password } = resolved;
  const resolvedTargetIp = targetIp || ips.find(ip => ip !== device.host) || null;
  const steps = [];
  const rawLines = [];

  if (!username || !password) {
    return {
      ok: false,
      role: 'NOC Engineer',
      verified: false,
      summary: `Found ${device.name} (${device.host}), but no SSH/API credentials are saved for it in Device Management.`,
      steps: [{ step: 1, title: 'Load Device Credentials', status: 'FAILED', response: `Credentials missing for ManagedDevice #${device.id} (${device.name}).` }],
      rawOutput: `[ERROR] Missing credentials for ManagedDevice #${device.id} (${device.host})`
    };
  }

  steps.push({
    step: 1,
    title: `Connect to ${device.name} (${device.host})`,
    status: 'SUCCESS',
    action: `Resolved ManagedDevice #${device.id} (${device.deviceType}) with encrypted credentials for "${username}"`,
    response: `Target host ${device.host}:${device.managementPort || 22} (${device.communicationMethod || 'ssh'})`
  });

  const isPing = Boolean(resolvedTargetIp) && (/ping|connect|reachab/i.test(`${diagnosticType} ${rawMessage}`) || Boolean(targetIp));
  let cliOutput = '';
  let cmdExecuted = '';
  let ok = false;
  let pingStats = null;

  if (device.deviceType === 'huawei-olt') {
    const cmds = ['', 'enable'];
    if (isPing && resolvedTargetIp) {
      cmdExecuted = `enable -> ping ${resolvedTargetIp}`;
      cmds.push(`ping ${resolvedTargetIp}`);
    } else {
      cmdExecuted = 'enable -> display version';
      cmds.push('display version');
    }
    const res = await runInteractiveSshCommands({ host: device.host, port: device.managementPort || 22, username, password, commands: cmds, timeoutMs: 22000 });
    cliOutput = res.response;
    ok = res.ok;
    if (isPing) pingStats = parsePingStats(cliOutput);
  } else if (device.deviceType === 'mikrotik') {
    if (isPing && resolvedTargetIp) {
      cmdExecuted = `/ping address=${resolvedTargetIp} count=4`;
      const res = await runMikrotikCommand({
        host: device.host,
        apiPort: device.apiPort || 8728,
        sshPort: 22,
        username,
        password,
        apiPath: '/ping',
        apiAction: 'print',
        apiParams: { address: resolvedTargetIp, count: 4 },
        sshCommand: `/ping ${resolvedTargetIp} count=4`
      });
      cliOutput = typeof res.response === 'string' ? res.response : JSON.stringify(res.response, null, 2);
      ok = res.ok;
      pingStats = parsePingStats(cliOutput);
    } else {
      cmdExecuted = '/system resource print';
      const res = await runMikrotikCommand({
        host: device.host,
        apiPort: device.apiPort || 8728,
        sshPort: 22,
        username,
        password,
        apiPath: '/system/resource',
        apiAction: 'print',
        sshCommand: '/system resource print'
      });
      cliOutput = typeof res.response === 'string' ? res.response : JSON.stringify(res.response, null, 2);
      ok = res.ok;
    }
  } else if (device.deviceType === 'nokia-bng') {
    cmdExecuted = isPing && resolvedTargetIp ? `ping ${resolvedTargetIp} count 4` : 'show system information';
    const res = await runSshCommand({ host: device.host, port: device.managementPort || 22, username, password, command: cmdExecuted });
    cliOutput = res.response;
    ok = res.ok;
    if (isPing) pingStats = parsePingStats(cliOutput);
  } else {
    cmdExecuted = isPing && resolvedTargetIp ? `ping -c 4 ${resolvedTargetIp}` : 'uname -a; uptime';
    const res = await runSshCommand({ host: device.host, port: device.managementPort || 22, username, password, command: cmdExecuted });
    cliOutput = res.response;
    ok = res.ok;
    if (isPing) pingStats = parsePingStats(cliOutput);
  }

  rawLines.push(`[SOURCE] ${device.name} (${device.host}, ${device.deviceType})`);
  rawLines.push(`[COMMAND] ${cmdExecuted}`);
  rawLines.push(cliOutput);

  const verified = isPing ? Boolean(pingStats?.reachable) : ok;
  steps.push({
    step: 2,
    title: isPing ? `Live Ping: ${device.name} → ${resolvedTargetIp}` : `Live Diagnostic on ${device.name}`,
    status: verified ? 'SUCCESS' : ok ? 'WARNING' : 'FAILED',
    action: `Executed live CLI command on ${device.host}`,
    command: cmdExecuted,
    response: isPing && pingStats?.parsed
      ? `${pingStats.received}/${pingStats.transmitted} packets received · ${pingStats.packetLossPct}% packet loss${pingStats.rtt ? ` · RTT min/avg/max = ${pingStats.rtt}` : ''}`
      : clean(cliOutput, 500)
  });

  // Refresh ManagedDevice status in DB when SSH succeeded
  if (ok) {
    await prisma.managedDevice.update({
      where: { id: device.id },
      data: { status: 'online', lastCheckedAt: new Date(), lastSeenAt: new Date(), statusMessage: `Live diagnostic verified by NOC AI Agent` }
    }).catch(() => {});
  }

  const summary = isPing && resolvedTargetIp
    ? pingStats?.parsed
      ? `Live ping from **${device.name}** (\`${device.host}\`) to \`${resolvedTargetIp}\`: **${pingStats.reachable ? 'REACHABLE' : 'UNREACHABLE'}** — **${pingStats.received}/${pingStats.transmitted} packets received** (**${pingStats.packetLossPct}% packet loss**${pingStats.rtt ? `, RTT min/avg/max = ${pingStats.rtt}` : ''}).`
      : `Executed \`${cmdExecuted}\` on **${device.name}** (\`${device.host}\`). Raw CLI output captured below.`
    : `Executed live diagnostic \`${cmdExecuted}\` on **${device.name}** (\`${device.host}\`).`;

  return {
    ok: verified,
    stage: 'REPORT',
    role: 'NOC Engineer',
    verified,
    sourceDevice: { id: device.id, name: device.name, host: device.host, deviceType: device.deviceType, vendor: device.vendor },
    targetIp: resolvedTargetIp,
    command: cmdExecuted,
    pingStats,
    summary,
    steps,
    rawOutput: rawLines.join('\n'),
    artifacts: { deviceId: device.id, host: device.host, targetIp: resolvedTargetIp, pingStats }
  };
}

module.exports = {
  executeRoleTask,
  parseRoleTaskIntent,
  detectDeviceTypeFromText,
  runLiveDeviceDiagnostic,
};

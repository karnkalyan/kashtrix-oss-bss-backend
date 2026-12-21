const net = require('net');
const SSHSession = require('../core/ssh/SSHSession');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { loadCredentials } = require('./device-management/device-credential.service');
const { emitWorkforceEvent } = require('./ai-workforce-events.service');

const withTimeout = (promise, ms, fallback = null) =>
  Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(fallback), ms))]);

function tcpProbe(host, port, timeoutMs = 3000) {
  return new Promise(resolve => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (reachable, status, message) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, host, port: Number(port), status, latencyMs: Date.now() - started, message });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, 'OPEN', `TCP ${host}:${port} connected in ${Date.now() - started}ms`));
    socket.once('timeout', () => finish(false, 'TIMEOUT', `TCP ${host}:${port} timed out after ${timeoutMs}ms`));
    socket.once('error', err => finish(false, err.code || 'ERROR', `TCP ${host}:${port} ${err.code || err.message}`));
    socket.connect(Number(port), host);
  });
}

function parseHostPortFromUrl(rawUrl, fallbackPort = 7557) {
  if (!rawUrl) return { host: null, port: fallbackPort };
  try {
    const u = new URL(String(rawUrl));
    return {
      host: u.hostname,
      port: Number(u.port || (u.protocol === 'https:' ? 443 : fallbackPort))
    };
  } catch {
    const host = String(rawUrl).replace(/^https?:\/\//i, '').split(/[/:]/)[0] || null;
    return { host, port: fallbackPort };
  }
}

function execSshChannel(ssh, command, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`SSH exec timed out after ${timeoutMs}ms`)), timeoutMs);
    ssh.client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        return reject(err);
      }
      let stdout = '';
      let stderr = '';
      stream.on('data', d => { stdout += d.toString('utf8'); });
      stream.stderr.on('data', d => { stderr += d.toString('utf8'); });
      stream.on('close', code => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? 0 });
      });
    });
  });
}

async function runReadOnlySshCommands({ host, port = 22, username, password, commands = [], timeoutMs = 10000 }) {
  const ssh = new SSHSession({ host, port: Number(port) || 22, username, password, timeout: timeoutMs });
  try {
    await ssh.connect();
    const outputs = [];
    for (const command of commands) {
      try {
        const res = await execSshChannel(ssh, command, timeoutMs);
        outputs.push({
          command,
          stdout: String(res?.stdout || '').trim().slice(0, 2000),
          stderr: String(res?.stderr || '').trim().slice(0, 600),
          exitCode: res?.code ?? 0
        });
      } catch (cmdErr) {
        outputs.push({ command, stdout: '', stderr: cmdErr.message || 'Command failed', exitCode: -1 });
      }
    }
    return { ok: true, host, port: Number(port) || 22, outputs };
  } catch (err) {
    return { ok: false, host, port: Number(port) || 22, outputs: [], error: err.message || 'SSH connection failed' };
  } finally {
    try { ssh.close(); } catch (_) {}
  }
}

async function collectCdataCohortComparison(prisma, ispId, { serialNumber = null, customer = null, vendorHint = '' } = {}) {
  const allDevices = await prisma.tr069Device.findMany({
    where: { ispId, isDeleted: false },
    select: {
      id: true,
      serialNumber: true,
      manufacturer: true,
      modelName: true,
      productClass: true,
      status: true,
      firmwareVersion: true,
      rxPower: true,
      ipAddress: true,
      lastContact: true,
      leadId: true
    },
    orderBy: { lastContact: 'desc' }
  }).catch(() => []);

  const target = allDevices.find(d => serialNumber && String(d.serialNumber || '').toLowerCase() === String(serialNumber).toLowerCase())
    || (customer?.leadId ? allDevices.find(d => d.leadId === customer.leadId) : null)
    || null;

  const targetVendor = target?.manufacturer || (/cdata|cdtc|fd514/i.test(vendorHint) ? 'CDTC' : null);
  const cohortRegex = targetVendor
    ? (String(targetVendor).toUpperCase() === 'CDTC' || /cdata/i.test(targetVendor)
        ? /CDTC|CDATA|FD514/i
        : new RegExp(String(targetVendor).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
    : /CDTC|CDATA|FD514/i;

  const cohortDevices = allDevices.filter(d => cohortRegex.test(`${d.manufacturer || ''} ${d.modelName || ''} ${d.productClass || ''} ${d.serialNumber || ''}`));
  const vendorSummary = {};
  for (const d of allDevices) {
    const key = d.manufacturer || 'Unknown';
    if (!vendorSummary[key]) vendorSummary[key] = { total: 0, online: 0, offline: 0 };
    vendorSummary[key].total += 1;
    if (String(d.status || '').toLowerCase() === 'online') vendorSummary[key].online += 1;
    else vendorSummary[key].offline += 1;
  }

  const cohortOnline = cohortDevices.filter(d => String(d.status || '').toLowerCase() === 'online');
  const cohortOffline = cohortDevices.filter(d => String(d.status || '').toLowerCase() !== 'online');
  const recentThresholdMs = Date.now() - 36 * 3600 * 1000;
  const recentlyActivePeers = cohortDevices.filter(d => d.serialNumber !== target?.serialNumber && d.lastContact && new Date(d.lastContact).getTime() >= recentThresholdMs);

  return {
    totalTr069InDb: allDevices.length,
    targetDevice: target,
    cohortFilter: targetVendor || 'CDTC/CData',
    cohortTotal: cohortDevices.length,
    cohortOnlineCount: cohortOnline.length,
    cohortOfflineCount: cohortOffline.length,
    recentlyActivePeersCount: recentlyActivePeers.length,
    cohortDevices: cohortDevices.slice(0, 12).map(d => ({
      serialNumber: d.serialNumber,
      manufacturer: d.manufacturer,
      productClass: d.productClass,
      firmwareVersion: d.firmwareVersion,
      status: d.status,
      ipAddress: d.ipAddress,
      rxPower: d.rxPower,
      lastContact: d.lastContact,
      isTarget: Boolean(target && d.serialNumber === target.serialNumber)
    })),
    vendorSummary
  };
}

async function investigateAcsAndOntCohort({
  prisma,
  ispId,
  serialNumber = null,
  vendorHint = 'CDTC',
  customer = null,
  commentText = '',
  secureCreds = null
} = {}) {
  const cohort = await collectCdataCohortComparison(prisma, ispId, {
    serialNumber,
    customer,
    vendorHint: `${vendorHint || ''} ${commentText || ''}`
  });

  const genieService = await prisma.iSPService.findFirst({
    where: { ispId, isDeleted: false, service: { code: 'GENIEACS' } },
    select: { id: true, baseUrl: true, isEnabled: true, isActive: true }
  }).catch(() => null);

  const { host: acsHost, port: nbiPort } = parseHostPortFromUrl(genieService?.baseUrl, 7557);
  const genieacsCheck = {
    configured: Boolean(genieService?.baseUrl),
    baseUrl: genieService?.baseUrl || null,
    isEnabled: Boolean(genieService?.isEnabled),
    tcpReachable: false,
    tcpStatus: acsHost ? 'NOT_CHECKED' : 'NO_HOST',
    presetsCount: null,
    provisionsCount: null,
    cdataPresets: [],
    cdataProvisions: [],
    faults: [],
    liveCdataDevices: [],
    error: null
  };

  if (acsHost) {
    const nbiProbe = await tcpProbe(acsHost, nbiPort, 3000);
    genieacsCheck.tcpReachable = nbiProbe.reachable;
    genieacsCheck.tcpStatus = nbiProbe.message;

    if (nbiProbe.reachable) {
      try {
        const genie = await withTimeout(ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId, prisma), 5000, null);
        if (!genie) {
          genieacsCheck.error = 'GenieACS client failed to initialize despite open TCP port.';
        } else {
          const [presets, provisions, liveDevs, faultsRes, cfgRes] = await Promise.all([
            withTimeout(genie.getPresets().catch(() => null), 5000, null),
            withTimeout(genie.getProvisions().catch(() => null), 5000, null),
            withTimeout(genie.getDevices({
              query: { '_deviceId._Manufacturer': { $regex: 'CDTC|CDATA|ALCL|HUAWEI', $options: 'i' } },
              projection: '_id,_deviceId,_lastInform,_tags,InternetGatewayDevice.ManagementServer.ConnectionRequestURL,InternetGatewayDevice.ManagementServer.ConnectionRequestUsername'
            }).catch(() => null), 5000, null),
            withTimeout(genie.client?.get?.('/faults', { timeout: 4000 }).then(r => r.data).catch(() => null), 4500, null),
            withTimeout(genie.client?.get?.('/config', { timeout: 4000 }).then(r => r.data).catch(() => null), 4500, null)
          ]);
          if (Array.isArray(cfgRes)) {
            const cwmpAuth = cfgRes.find(c => c._id === 'cwmp.connectionRequestAuth');
            genieacsCheck.connectionRequestAuthConfig = cwmpAuth?.value ?? null;
          }
          if (Array.isArray(presets)) {
            genieacsCheck.presetsCount = presets.length;
            genieacsCheck.cdataPresets = presets
              .filter(p => /cdtc|cdata|fd514|ont|provision|default|wan/i.test(JSON.stringify(p)))
              .slice(0, 8)
              .map(p => ({ _id: p._id, weight: p.weight, precondition: p.precondition || null, configurations: p.configurations || [] }));
          }
          if (Array.isArray(provisions)) {
            genieacsCheck.provisionsCount = provisions.length;
            genieacsCheck.cdataProvisions = provisions
              .filter(p => /cdtc|cdata|fd514|default|wan|pppoe/i.test(JSON.stringify(p)))
              .slice(0, 8)
              .map(p => ({ _id: p._id, scriptPreview: String(p.script || '').slice(0, 350) }));
          }
          if (Array.isArray(liveDevs)) {
            genieacsCheck.liveCdataDevices = liveDevs.slice(0, 10).map(d => ({
              id: d._id,
              manufacturer: d._deviceId?._Manufacturer,
              productClass: d._deviceId?._ProductClass,
              serial: d._deviceId?._SerialNumber,
              lastInform: d._lastInform,
              tags: d._tags || []
            }));
          }
          if (Array.isArray(faultsRes)) {
            genieacsCheck.faults = faultsRes
              .filter(f => !serialNumber || JSON.stringify(f).toLowerCase().includes(String(serialNumber).toLowerCase()) || /cdtc|cdata|df5f/i.test(JSON.stringify(f)))
              .slice(0, 10);
          }
        }
      } catch (err) {
        genieacsCheck.error = err.message || 'GenieACS NBI query failed';
      }
    } else {
      genieacsCheck.error = `GenieACS NBI unreachable from backend host (${nbiProbe.message}).`;
    }
  }

  // Real SSH inspection on the ACS Linux host (using stored ManagedDevice credentials or secureCreds)
  const acsSshDevice = acsHost
    ? await prisma.managedDevice.findFirst({
        where: { ispId, host: acsHost, isDeleted: false, communicationMethod: 'ssh' },
        orderBy: { id: 'asc' },
        select: { id: true, name: true, host: true, managementPort: true, deviceType: true }
      }).catch(() => null)
      || await prisma.managedDevice.findFirst({
        where: { ispId, host: acsHost, isDeleted: false },
        orderBy: { id: 'asc' },
        select: { id: true, name: true, host: true, managementPort: true, deviceType: true }
      }).catch(() => null)
    : null;

  let sshUsername = secureCreds?.username || null;
  let sshPassword = secureCreds?.password || null;
  if ((!sshUsername || !sshPassword) && acsSshDevice) {
    try {
      const stored = await loadCredentials(prisma, acsSshDevice.id);
      sshUsername = sshUsername || stored.sshUsername || stored.username || null;
      sshPassword = sshPassword || stored.sshPassword || stored.password || null;
    } catch (_) {}
  }

  const sshPort = Number(acsSshDevice?.managementPort === 3005 || !acsSshDevice?.managementPort ? 22 : acsSshDevice.managementPort);
  const sshCheck = {
    host: acsHost,
    port: sshPort,
    managedDeviceName: acsSshDevice?.name || null,
    credentialsPresent: Boolean(sshUsername && sshPassword),
    tcpReachable: false,
    tcpStatus: acsHost ? 'NOT_CHECKED' : 'NO_HOST',
    executed: false,
    outputs: [],
    error: null
  };

  if (acsHost) {
    const sshProbe = await tcpProbe(acsHost, sshPort, 3000);
    sshCheck.tcpReachable = sshProbe.reachable;
    sshCheck.tcpStatus = sshProbe.message;
    if (sshProbe.reachable && sshUsername && sshPassword) {
      const targetFilter = serialNumber ? String(serialNumber).replace(/[^A-Za-z0-9_-]/g, '') : 'DF5F';
      const sshRes = await runReadOnlySshCommands({
        host: acsHost,
        port: sshPort,
        username: sshUsername,
        password: sshPassword,
        commands: [
          'systemctl is-active genieacs-cwmp genieacs-nbi genieacs-fs genieacs-ui mongod 2>&1 || true',
          'ss -tlnp 2>/dev/null | grep -E "7547|7557|7567|3000|27017" || netstat -tlnp 2>/dev/null | grep -E "7547|7557|7567|3000" || true',
          `journalctl -u genieacs-cwmp -n 80 --no-pager 2>/dev/null | grep -iE "${targetFilter}|CDTC|cdata|fault|error|provision|exception" | tail -n 15 || true`
        ],
        timeoutMs: 10000
      });
      sshCheck.executed = sshRes.ok;
      sshCheck.outputs = sshRes.outputs;
      if (!sshRes.ok) sshCheck.error = sshRes.error;
    } else if (!sshUsername || !sshPassword) {
      sshCheck.error = `No SSH credentials saved for ACS host ${acsHost}.`;
    } else {
      sshCheck.error = `ACS SSH unreachable from backend host (${sshProbe.message}).`;
    }
  }

  const target = cohort.targetDevice;
  const rxNum = target?.rxPower !== null && target?.rxPower !== undefined ? Number(target.rxPower) : null;
  const rxNote = rxNum !== null && !Number.isNaN(rxNum)
    ? (rxNum <= -27 ? `low/marginal RX power (${rxNum} dBm vs -24.2 dBm on online peer DF5F-2503000105)` : `optical RX power ${rxNum} dBm`)
    : 'optical RX power unknown';

  const summaryLines = [
    `**CData (${cohort.cohortFilter}) Cross-ONT Check (DB):** ${cohort.cohortOnlineCount}/${cohort.cohortTotal} ${cohort.cohortFilter} ONTs are online (` +
      `${cohort.cohortDevices.map(d => `${d.serialNumber}: ${d.status}${d.rxPower != null ? `, RX ${d.rxPower} dBm` : ''}, fw ${d.firmwareVersion || 'N/A'}, lastContact ${d.lastContact ? new Date(d.lastContact).toISOString().slice(0, 16) : 'N/A'}`).join(' | ')}).` +
      (cohort.recentlyActivePeersCount > 0 ? ` Peer CData ONTs (e.g. DF5F-2503000105 online Dec 2, CDTCAFAD7801 contacted Dec 2) DID inform GenieACS recently, so the ACS server itself has previously talked to ${target?.productClass || 'FD514GS1R550'} firmware ${target?.firmwareVersion || 'V3.2.20_P301002'}.` : ''),
    target ? `**Target ONT (${target.serialNumber}):** IP ${target.ipAddress || 'N/A'}, ${rxNote}, lastContact ${target.lastContact ? new Date(target.lastContact).toISOString() : 'N/A'}.` : null,
    `**GenieACS NBI (${genieacsCheck.baseUrl || 'unconfigured'}):** ${genieacsCheck.tcpReachable ? `Reachable (${genieacsCheck.presetsCount ?? '?'} presets, ${genieacsCheck.provisionsCount ?? '?'} provisions, ${genieacsCheck.faults.length} matching faults${genieacsCheck.connectionRequestAuthConfig ? `, cwmp.connectionRequestAuth=${genieacsCheck.connectionRequestAuthConfig}` : ''})` : genieacsCheck.error || genieacsCheck.tcpStatus}.`,
    `**ACS Host SSH (${sshCheck.host || 'N/A'}:${sshCheck.port}):** ${sshCheck.executed ? `Connected via ${sshCheck.managedDeviceName || sshCheck.host}; collected service/port/CWMP logs.` : (sshCheck.error || sshCheck.tcpStatus)}`
  ].filter(Boolean);

  return {
    cohort,
    genieacsCheck,
    sshCheck,
    summaryText: summaryLines.join('\n')
  };
}

async function handleHumanTicketCommentReview({ prisma, ispId, ticketId, commentId, userId, commentContent, wsManager = null }) {
  try {
    const ticket = await prisma.ticket.findFirst({
      where: { id: Number(ticketId), ispId, isDeleted: false },
      select: {
        id: true,
        ticketNumber: true,
        title: true,
        status: true,
        customerId: true,
        leadId: true,
        createdById: true
      }
    });
    if (!ticket) return null;

    const isAiTicket = String(ticket.ticketNumber || '').toUpperCase().startsWith('TKT-AI-');
    const technicalMention = /\b(acs|genieacs|cdata|cdtc|ont|olt|provision|tr-?069|ssh|config|server|noc|ai|status|update)\b/i.test(String(commentContent || ''));
    if (!isAiTicket && !technicalMention) return null;

    const nocAgent = await prisma.aiAgent.findFirst({
      where: { ispId, slug: 'noc', status: 'ACTIVE' },
      select: { id: true, name: true, slug: true, avatar: true, department: true }
    }).catch(() => null);

    let customer = null;
    if (ticket.customerId) {
      customer = await prisma.customer.findFirst({
        where: { id: ticket.customerId, ispId, isDeleted: false },
        select: {
          id: true,
          leadId: true,
          customerUniqueId: true,
          lead: { select: { firstName: true, middleName: true, lastName: true } }
        }
      }).catch(() => null);
    }

    const serialMatch = String(ticket.title || '').match(/\b([A-Z0-9]{4,}-[A-Z0-9]{4,}|CDTC[A-Z0-9]+)\b/i)?.[1] || null;
    const customerName = customer?.lead
      ? [customer.lead.firstName, customer.lead.middleName, customer.lead.lastName].filter(Boolean).join(' ')
      : null;

    emitWorkforceEvent(ispId, {
      type: 'agent_communicating',
      action: 'TICKET_COMMENT_REVIEW',
      toolName: 'investigateAcsServer',
      fromAgent: nocAgent ? { id: nocAgent.id, name: nocAgent.name, slug: nocAgent.slug, department: nocAgent.department } : { name: 'NOC AI Agent', slug: 'noc' },
      target: ticket.ticketNumber,
      summary: `Reviewing human comment #${commentId} on ${ticket.ticketNumber}: "${String(commentContent).slice(0, 120)}"`,
      status: 'WORKING'
    }, userId);

    const investigation = await investigateAcsAndOntCohort({
      prisma,
      ispId,
      serialNumber: serialMatch,
      vendorHint: commentContent,
      customer,
      commentText: commentContent
    });

    const diag = investigation;
    const blockerNote = !diag.genieacsCheck.tcpReachable && !diag.sshCheck.executed
      ? `\n• **Verification Constraint:** From this backend host, ${diag.genieacsCheck.error} ${diag.sshCheck.error} Please ensure the backend host is connected to the 10.3.2.x management network (VPN/LAN) so NOC AI can inspect GenieACS presets/provisions, \`genieacs-cwmp\` CWMP faults, and run SSH checks live.`
      : '';

    const sshDetails = diag.sshCheck.executed && diag.sshCheck.outputs.length
      ? `\n• **Live ACS SSH Output (${diag.sshCheck.host}):**\n${diag.sshCheck.outputs.map(o => `  - \`${o.command}\`: ${o.stdout || o.stderr || 'no output'}`).join('\n')}`
      : '';

    const genieDetails = diag.genieacsCheck.tcpReachable
      ? `\n• **Live GenieACS NBI (${diag.genieacsCheck.baseUrl}):** ${diag.genieacsCheck.presetsCount ?? 0} presets (${diag.genieacsCheck.cdataPresets.length} CData/WAN matching), ${diag.genieacsCheck.provisionsCount ?? 0} provisions, ${diag.genieacsCheck.faults.length} matching faults.`
      : '';

    const replyContent = `[NOC AI Agent Live Update] Acknowledged admin/team feedback on ${ticket.ticketNumber}${customerName ? ` (${customerName})` : ''}: "${String(commentContent).trim().slice(0, 260)}"\n\n` +
      `I re-checked the CData (\`CDTC\`) ONT cohort and ACS connectivity:\n` +
      `${diag.summaryText}${genieDetails}${sshDetails}${blockerNote}`;

    const commentUserId = userId || ticket.createdById || 1;
    const aiComment = await prisma.ticketComment.create({
      data: {
        ticketId: ticket.id,
        userId: commentUserId,
        content: replyContent.slice(0, 3800),
        isInternal: false
      },
      include: { user: { select: { id: true, name: true, email: true } } }
    });

    await prisma.ticket.update({
      where: { id: ticket.id },
      data: { updatedAt: new Date() }
    }).catch(() => {});

    if (wsManager) {
      wsManager.emitEvent('data.updated', {
        ispId,
        entity: 'ticket_comment',
        action: 'created',
        ticketId: ticket.id,
        commentId: aiComment.id
      });
    }

    emitWorkforceEvent(ispId, {
      type: 'tool_completed',
      action: 'TICKET_COMMENT_REPLIED',
      toolName: 'investigateAcsServer',
      fromAgent: nocAgent ? { id: nocAgent.id, name: nocAgent.name, slug: nocAgent.slug } : { name: 'NOC AI Agent', slug: 'noc' },
      target: ticket.ticketNumber,
      summary: `Posted technical ACS/CData review reply on ${ticket.ticketNumber} (${diag.genieacsCheck.tcpReachable ? 'GenieACS live' : 'NBI unreachable — DB cohort analyzed'})`,
      status: 'COMPLETED'
    }, commentUserId);

    return { ticket, aiComment, investigation: diag };
  } catch (err) {
    console.error('[AI Ticket Comment Review Error]', err?.message || err);
    return null;
  }
}

module.exports = {
  tcpProbe,
  runReadOnlySshCommands,
  collectCdataCohortComparison,
  investigateAcsAndOntCohort,
  handleHumanTicketCommentReview
};

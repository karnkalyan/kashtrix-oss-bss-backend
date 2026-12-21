const fs = require('fs');
const net = require('net');
const SSHSession = require('../core/ssh/SSHSession');
const TelnetSession = require('../core/telnet/TelnetSession');
const { DeviceService } = require('./device-management/device.service');
const { createDeviceAdapter } = require('./device-management/device-adapter.service');
const { loadCredentials } = require('./device-management/device-credential.service');
const { DeviceConnectionManager } = require('./device-management/device-session-manager');

const cleanText = (v, max = 4000) => String(v || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, max);

function cleanCliOutput(text = '', command = '', max = 3500) {
  let cleaned = String(text || '')
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

  const lines = cleaned.split('\n');
  const trimmedCmd = String(command || '').trim();
  if (trimmedCmd && lines.length && lines[0].trim().includes(trimmedCmd)) {
    lines.shift();
  }
  while (lines.length && /^\s*(?:[\w().@:/-]+(?:\([^)]*\))?[>#$%]\s*|\[[^\]]+\]\s*(?:\/[^>]+)?[>#]\s*)$/.test(lines[lines.length - 1])) {
    lines.pop();
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

function getCliPlatformProfile({ device = null, deviceType = '', targetHost = '' } = {}) {
  const sig = `${deviceType} ${device?.vendor || ''} ${device?.model || ''} ${device?.name || ''}`.toLowerCase();
  if (/huawei/.test(sig)) {
    return {
      platform: 'huawei-olt',
      transport: 'shell',
      initCmd: 'scroll 512',
      defaultCommands: ['display board 0', 'display version'],
      translateLinuxCmd: (cmd) => {
        if (/^(?:uname|uptime|df\b|free\b|cat\b|ls\b)/i.test(cmd) || new RegExp(`^ping\\s+-c\\s+\\d+\\s+${targetHost.replace(/\./g, '\\.')}\\b`, 'i').test(cmd)) {
          return 'display board 0';
        }
        return cmd;
      }
    };
  }
  if (/cisco/.test(sig)) {
    return {
      platform: 'cisco',
      transport: 'shell',
      initCmd: null,
      defaultCommands: ['show version', 'show interfaces status'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b|ifconfig|ip addr)/i.test(cmd) ? 'show version' : cmd)
    };
  }
  if (/nokia|sros|sr os|7750/.test(sig)) {
    return {
      platform: 'nokia-bng',
      transport: 'shell',
      initCmd: null,
      defaultCommands: ['show version', 'show router interface'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b|ifconfig|ip addr)/i.test(cmd) ? 'show version' : cmd)
    };
  }
  if (/juniper|junos/.test(sig)) {
    return {
      platform: 'juniper',
      transport: 'shell',
      initCmd: 'set cli screen-length 0',
      defaultCommands: ['show version', 'show chassis alarms', 'show interfaces terse'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b|ifconfig|ip addr)/i.test(cmd) ? 'show version' : cmd)
    };
  }
  if (/forti|firewall|palo|sophos/.test(sig)) {
    return {
      platform: 'firewall-cli',
      transport: 'shell',
      initCmd: null,
      defaultCommands: ['get system status', 'get system performance status'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b|ifconfig|ip addr)/i.test(cmd) ? 'get system status' : cmd)
    };
  }
  if (/bdcom|cdata|vsol|olt/.test(sig)) {
    return {
      platform: 'olt-cli',
      transport: 'shell',
      initCmd: null,
      defaultCommands: ['show version'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b)/i.test(cmd) ? 'show version' : cmd)
    };
  }
  if (/mikrotik|routeros/.test(sig)) {
    return {
      platform: 'mikrotik',
      transport: 'exec',
      initCmd: null,
      defaultCommands: ['/system resource print', '/interface print brief'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|df\b|free\b|ifconfig|ip addr)/i.test(cmd) ? '/system resource print' : cmd)
    };
  }
  if (/esxi|vmware/.test(sig)) {
    return {
      platform: 'vmware-esxi',
      transport: 'exec',
      initCmd: null,
      defaultCommands: ['uname -a; uptime', 'esxcli hardware memory get 2>/dev/null || true; df -h'],
      translateLinuxCmd: (cmd) => cmd
    };
  }
  if (/microsoft|windows/.test(sig)) {
    return {
      platform: 'windows',
      transport: 'exec',
      initCmd: null,
      defaultCommands: ['hostname && ver'],
      translateLinuxCmd: (cmd) => (/^(?:uname|uptime|free\b)/i.test(cmd) ? 'hostname && ver' : cmd)
    };
  }
  return {
    platform: 'linux-unix',
    transport: 'exec',
    initCmd: null,
    defaultCommands: ['uname -a; uptime', 'free -m 2>/dev/null || true; df -h / 2>/dev/null || true'],
    translateLinuxCmd: (cmd) => cmd
  };
}

function inspectCliCommandResult({ platform = '', deviceType = '', command = '', stdout = '', stderr = '', exitCode = 0 }) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const sig = `${platform} ${deviceType}`.toLowerCase();
  const cliErrorMatch =
    combined.match(/\^\s*%\s*(?:Unknown|Incomplete|Ambiguous)\s+command[^\n]*/i) ||
    combined.match(/%\s*(?:Too many parameters|Invalid input detected|Unrecognized command|Invalid command)[^\n]*/i) ||
    combined.match(/(?:^|\n)\s*(?:failure:|bad command name|syntax error|input does not match[^\n]*|no such item[^\n]*|expected end of command[^\n]*|invalid value[^\n]*)/i) ||
    combined.match(/(?:^|\n)\s*(?:MINOR:|MAJOR:|CRITICAL:|unknown command|command parse error|Unknown action|Command fail\. Return code [-\d]+)[^\n]*/i) ||
    combined.match(/(?:^|\n)\s*(?:Error:|Permission denied|FATAL:)[^\n]*/i) ||
    combined.match(/[^\n]*\b(?:command not found|not recognized as an internal or external command)\b[^\n]*/i);

  const commandOk = !cliErrorMatch && Number(exitCode || 0) === 0;
  const effectiveExitCode = commandOk ? 0 : (Number(exitCode || 0) !== 0 ? Number(exitCode) : 1);

  let rowCount = null;
  let emptyTable = false;
  let entryExists = null;
  if (/mikrotik/.test(sig) && /\bprint\b/i.test(command) && commandOk) {
    const dataLines = String(stdout || '')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .filter(l => !/^Flags:\s/i.test(l))
      .filter(l => !/^#\s+NAME\b|^#\s+INTERFACE\b|^#\s+ADDRESS\b|^#\s+DST-ADDRESS\b|^COLUMNS:/i.test(l));
    rowCount = dataLines.length;
    emptyTable = rowCount === 0;
    entryExists = rowCount > 0;
  } else if (/^(?:show|display|get)\b/i.test(String(command || '').trim()) && commandOk && !String(stdout || '').trim()) {
    emptyTable = true;
  }

  return {
    commandOk,
    cliError: cliErrorMatch ? cliErrorMatch[0].trim() : null,
    effectiveExitCode,
    rowCount,
    emptyTable,
    entryExists
  };
}

function findBrowserExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) || null;
}

function tcpQuickCheck(host, port, timeoutMs = 3000) {
  return new Promise(resolve => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (reachable, msg) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, host, port: Number(port), latencyMs: Date.now() - started, message: msg });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, `TCP ${host}:${port} reachable (${Date.now() - started}ms)`));
    socket.once('timeout', () => finish(false, `TCP ${host}:${port} timed out after ${timeoutMs}ms`));
    socket.once('error', err => finish(false, `TCP ${host}:${port} error: ${err.code || err.message}`));
    socket.connect(Number(port), host);
  });
}

async function resolveManagedTarget(prisma, ispId, targetHint = '', typeFilter = null) {
  const hint = String(targetHint || '').trim();
  const ipMatch = hint.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0] || null;
  const where = { ispId, isDeleted: false };
  const devices = await prisma.managedDevice.findMany({
    where: typeFilter ? { ...where, deviceType: Array.isArray(typeFilter) ? { in: typeFilter } : typeFilter } : where,
    orderBy: { id: 'asc' }
  }).catch(() => []);

  let matched = null;
  const preferCli = (list) => list.find(d => /ssh|telnet/i.test(String(d.communicationMethod || ''))) || list[0] || null;
  if (ipMatch) {
    matched = preferCli(devices.filter(d => d.host === ipMatch));
  }
  if (!matched && hint) {
    const lower = hint.toLowerCase();
    matched = preferCli(devices.filter(d => String(d.name || '').toLowerCase() === lower || String(d.host || '').toLowerCase() === lower))
      || preferCli(devices.filter(d => String(d.name || '').toLowerCase().includes(lower) || lower.includes(String(d.name || '').toLowerCase())))
      || preferCli(devices.filter(d => String(d.deviceType || '').toLowerCase().includes(lower) || String(d.vendor || '').toLowerCase().includes(lower)));
  }
  if (!matched && typeFilter && devices.length) {
    matched = preferCli(devices);
  }

  let stored = {};
  if (matched) {
    try { stored = await loadCredentials(prisma, matched.id); } catch (_) { stored = {}; }
  }
  return { device: matched, stored, host: matched?.host || ipMatch || null };
}

async function executeSshCommand({ prisma, ispId, target, host, port, command, commands = [], secureCreds = null }) {
  const resolved = await resolveManagedTarget(prisma, ispId, target || host || '');
  let targetHost = host || resolved.host;
  let username = secureCreds?.username || resolved.stored?.sshUsername || resolved.stored?.username || null;
  let password = secureCreds?.password || resolved.stored?.sshPassword || resolved.stored?.password || null;
  const privateKey = secureCreds?.privateKey || resolved.stored?.sshKey || resolved.stored?.privateKey || null;
  const passphrase = secureCreds?.passphrase || resolved.stored?.passphrase || null;
  const enablePassword = secureCreds?.enablePassword || resolved.stored?.enablePassword || null;
  let sshPort = Number(port || (resolved.device?.managementPort && ![80, 443, 8728, 8729, 3005, 8123].includes(Number(resolved.device.managementPort)) ? resolved.device.managementPort : 22) || 22);
  let deviceName = resolved.device?.name || null;
  let deviceType = resolved.device?.deviceType || '';

  // Fall back to OLT table if ManagedDevice didn't hold SSH creds or wasn't matched directly
  if ((!username || (!password && !privateKey) || !targetHost || /\bolt\b/i.test(String(target || ''))) && prisma.oLT?.findFirst) {
    const olt = await prisma.oLT.findFirst({
      where: {
        ispId,
        isDeleted: false,
        OR: [
          ...(targetHost ? [{ ipAddress: targetHost }] : []),
          ...(target ? [{ name: { contains: String(target) } }, { ipAddress: String(target) }] : [])
        ]
      },
      select: { id: true, name: true, ipAddress: true, vendor: true, model: true, sshPort: true, sshUsername: true, sshPassword: true }
    }).catch(() => null);
    if (olt) {
      targetHost = targetHost || olt.ipAddress;
      username = username || olt.sshUsername || null;
      password = password || olt.sshPassword || null;
      sshPort = Number(port || olt.sshPort || sshPort || 22);
      deviceName = deviceName || olt.name;
      deviceType = deviceType || `${String(olt.vendor || 'huawei').toLowerCase()}-olt`;
    }
  }

  if (!targetHost) {
    return { ok: false, error: 'No target host IP or managed device matched. Provide host or device name.' };
  }
  deviceType = deviceType || 'linux-server';

  if (!username || (!password && !privateKey)) {
    return {
      ok: false,
      protocol: 'SSH',
      host: targetHost,
      port: sshPort,
      deviceName,
      deviceType,
      error: `SSH credentials are not saved for ${deviceName || targetHost}. Provide credentials or configure them in Device Management.`
    };
  }

  const probe = await tcpQuickCheck(targetHost, sshPort, 3000);
  if (!probe.reachable) {
    return {
      ok: false,
      protocol: 'SSH',
      host: targetHost,
      port: sshPort,
      deviceName,
      deviceType,
      tcpReachable: false,
      error: probe.message
    };
  }

  const profile = getCliPlatformProfile({ device: resolved.device, deviceType, targetHost });
  let rawCommands = (Array.isArray(commands) && commands.length ? commands : [command]).map(c => cleanText(c, 500)).filter(Boolean);
  if (!rawCommands.length) rawCommands = profile.defaultCommands;
  const cmdList = rawCommands.map(cmd => profile.translateLinuxCmd(cmd));

  const ssh = new SSHSession({
    host: targetHost,
    port: sshPort,
    username,
    password,
    privateKey,
    passphrase,
    enablePassword,
    tryKeyboard: true,
    vendor: resolved.device?.vendor || deviceType,
    deviceType,
    platform: profile.platform,
    timeout: 15000,
    commandTimeout: 15000
  });
  const execChannel = (cmd) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SSH command timeout')), 15000);
    ssh.client.exec(cmd, (err, stream) => {
      if (err) { clearTimeout(timer); return reject(err); }
      let stdout = '';
      let stderr = '';
      stream.on('data', d => { stdout += d.toString('utf8'); });
      stream.stderr.on('data', d => { stderr += d.toString('utf8'); });
      stream.on('close', code => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? 0 }); });
    });
  });

  try {
    await ssh.connect();
    const outputs = [];

    const runInteractiveLoop = async (pendingCommands = cmdList) => {
      await ssh.runShellSession(async send => {
        if (profile.platform === 'juniper' && /%\s*$/.test(String(ssh.initialPrompt || ''))) {
          await send('cli', 1500).catch(() => {});
        }
        if (profile.initCmd) {
          await send(profile.initCmd, 400).catch(() => {});
        }
        for (const cmd of pendingCommands.slice(0, 6)) {
          const rawOut = await send(cmd, 1300);
          const stdout = cleanCliOutput(rawOut, cmd, 3500);
          const check = inspectCliCommandResult({ platform: profile.platform, deviceType, command: cmd, stdout, stderr: '', exitCode: 0 });
          outputs.push({
            command: cmd,
            stdout,
            stderr: '',
            exitCode: check.effectiveExitCode,
            commandOk: check.commandOk,
            ...(check.cliError ? { cliError: check.cliError } : {}),
            ...(check.rowCount !== null ? { rowCount: check.rowCount, emptyTable: check.emptyTable, entryExists: check.entryExists } : {})
          });
        }
      });
    };

    if (profile.transport === 'shell') {
      await runInteractiveLoop(cmdList);
    } else {
      for (let idx = 0; idx < cmdList.slice(0, 6).length; idx += 1) {
        const cmd = cmdList[idx];
        let res;
        try {
          res = await execChannel(cmd);
        } catch (execErr) {
          if (/channel|exec|refused|administratively prohibited/i.test(String(execErr.message || ''))) {
            await runInteractiveLoop(cmdList.slice(idx));
            break;
          }
          throw execErr;
        }
        const stdout = cleanCliOutput(res?.stdout || '', cmd, 3500);
        const stderr = cleanCliOutput(res?.stderr || '', cmd, 800);
        const check = inspectCliCommandResult({ platform: profile.platform, deviceType, command: cmd, stdout, stderr, exitCode: res?.code ?? 0 });
        outputs.push({
          command: cmd,
          stdout,
          stderr,
          exitCode: check.effectiveExitCode,
          commandOk: check.commandOk,
          ...(check.cliError ? { cliError: check.cliError } : {}),
          ...(check.rowCount !== null ? { rowCount: check.rowCount, emptyTable: check.emptyTable, entryExists: check.entryExists } : {})
        });

        // For MikroTik mutations, run an immediate print check to verify the entry actually exists
        if (profile.platform === 'mikrotik' && /^\/\S+(?:\s+\S+)*\s+(?:add|set|remove)\b/i.test(cmd) && check.commandOk) {
          const basePath = cmd.match(/^(\/[^\s]+(?:\s+[^\s=]+)*?)\s+(?:add|set|remove)\b/i)?.[1] || '/interface';
          const vlanIdMatch = cmd.match(/vlan-id=(\d+)/i)?.[1];
          const verifyCmd = vlanIdMatch && /vlan/i.test(basePath) ? `${basePath} print where vlan-id=${vlanIdMatch}` : `${basePath} print`;
          const vRes = await execChannel(verifyCmd).catch(() => null);
          if (vRes) {
            const vStdout = cleanCliOutput(vRes.stdout || '', verifyCmd, 2500);
            const vCheck = inspectCliCommandResult({ platform: profile.platform, deviceType, command: verifyCmd, stdout: vStdout, stderr: '', exitCode: vRes.code ?? 0 });
            outputs.push({
              command: verifyCmd,
              stdout: vStdout,
              stderr: cleanCliOutput(vRes.stderr || '', verifyCmd, 500),
              exitCode: vCheck.effectiveExitCode,
              commandOk: vCheck.commandOk && !(/\badd\b/i.test(cmd) && vCheck.emptyTable),
              verificationCheck: true,
              ...(vCheck.rowCount !== null ? { rowCount: vCheck.rowCount, emptyTable: vCheck.emptyTable, entryExists: vCheck.entryExists } : {}),
              ...(/\badd\b/i.test(cmd) && vCheck.emptyTable ? { cliError: `Verification failed: item not present after ${basePath} add.` } : {})
            });
          }
        }
      }
    }

    const hasCliErrors = outputs.some(o => !o.commandOk);
    const hasEmptyTable = outputs.some(o => o.emptyTable === true);
    const cliErrorSummary = outputs.find(o => o.cliError)?.cliError || null;

    return {
      ok: !hasCliErrors,
      hasCliErrors,
      hasEmptyTable,
      ...(cliErrorSummary ? { error: cliErrorSummary } : {}),
      protocol: 'SSH',
      host: targetHost,
      port: sshPort,
      deviceName: deviceName || targetHost,
      deviceType,
      platform: profile.platform,
      outputs
    };
  } catch (err) {
    return { ok: false, protocol: 'SSH', host: targetHost, port: sshPort, deviceName: deviceName || targetHost, deviceType, platform: profile.platform, error: err.message || 'SSH execution failed' };
  } finally {
    try { ssh.close(); } catch (_) {}
  }
}

async function executeTelnetCommand({ prisma, ispId, target, host, port = 23, command, commands = [], secureCreds = null }) {
  const resolved = await resolveManagedTarget(prisma, ispId, target || host || '', ['bdcom', 'cdata', 'vsol', 'huawei-olt', 'cisco']);
  const targetHost = host || resolved.host;
  if (!targetHost) {
    return { ok: false, error: 'No Telnet target IP or OLT/switch device found. Provide host IP or device name.' };
  }
  let username = secureCreds?.username || resolved.stored?.telnetUsername || resolved.stored?.sshUsername || resolved.stored?.username || null;
  let password = secureCreds?.password || resolved.stored?.telnetPassword || resolved.stored?.sshPassword || resolved.stored?.password || null;
  let telnetPort = Number(port || 23);

  // Also check OLT table if not found in ManagedDevice
  if ((!username || !password) && prisma.oLT?.findFirst) {
    const olt = await prisma.oLT.findFirst({
      where: { ispId, isDeleted: false, OR: [{ ipAddress: targetHost }, { name: { contains: String(target || targetHost) } }] },
      select: { id: true, name: true, ipAddress: true, telnetPort: true, sshUsername: true, sshPassword: true }
    }).catch(() => null);
    if (olt) {
      username = username || olt.sshUsername || null;
      password = password || olt.sshPassword || null;
      telnetPort = Number(port || olt.telnetPort || 23);
    }
  }

  if (!username || !password) {
    return { ok: false, host: targetHost, port: telnetPort, error: `Telnet credentials not saved for ${resolved.device?.name || targetHost}.` };
  }

  const probe = await tcpQuickCheck(targetHost, telnetPort, 3000);
  if (!probe.reachable) {
    return { ok: false, protocol: 'TELNET', host: targetHost, port: telnetPort, tcpReachable: false, error: probe.message };
  }

  const session = new TelnetSession({ host: targetHost, port: telnetPort, username, password, timeout: 12000 });
  const cmdList = (Array.isArray(commands) && commands.length ? commands : [command || 'show version']).map(c => cleanText(c, 300)).filter(Boolean);
  try {
    await session.connect();
    const outputs = [];
    for (const cmd of cmdList.slice(0, 6)) {
      const out = await session.exec(cmd, { timeout: 10000 }).catch(e => `Error: ${e.message}`);
      const stdout = cleanCliOutput(out, cmd, 3500);
      const check = inspectCliCommandResult({ deviceType: resolved.device?.deviceType || 'olt', command: cmd, stdout, stderr: '', exitCode: 0 });
      outputs.push({
        command: cmd,
        stdout,
        stderr: '',
        exitCode: check.effectiveExitCode,
        commandOk: check.commandOk,
        ...(check.cliError ? { cliError: check.cliError } : {})
      });
    }
    const hasCliErrors = outputs.some(o => !o.commandOk);
    return {
      ok: !hasCliErrors,
      hasCliErrors,
      ...(hasCliErrors ? { error: outputs.find(o => o.cliError)?.cliError } : {}),
      protocol: 'TELNET',
      host: targetHost,
      port: telnetPort,
      deviceName: resolved.device?.name || targetHost,
      outputs
    };
  } catch (err) {
    return { ok: false, protocol: 'TELNET', host: targetHost, port: telnetPort, error: err.message || 'Telnet session failed' };
  } finally {
    await session.disconnect?.().catch(() => {});
  }
}

async function executePlaywrightCheck({ url, action = 'inspect', waitForSelector = null, timeoutMs = 15000 }) {
  const rawUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(rawUrl)) {
    return { ok: false, error: 'A valid http:// or https:// URL is required for Playwright browser automation.' };
  }
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    return { ok: false, url: rawUrl, error: 'No Chromium/Chrome/Edge browser executable found on backend host for Playwright.' };
  }

  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch (err) {
    return { ok: false, url: rawUrl, error: `playwright-core is not available: ${err.message}` };
  }

  const started = Date.now();
  let browser = null;
  const consoleErrors = [];
  const pageErrors = [];
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 } });
    const page = await context.newPage();
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(cleanText(msg.text(), 220)); });
    page.on('pageerror', err => pageErrors.push(cleanText(err.message, 220)));

    const response = await page.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(25000, Math.max(5000, Number(timeoutMs) || 15000)) });
    if (waitForSelector) {
      await page.waitForSelector(waitForSelector, { timeout: 5000 }).catch(() => {});
    } else {
      await page.waitForTimeout(800);
    }

    const title = await page.title().catch(() => '');
    const finalUrl = page.url();
    const domSnapshot = await page.evaluate(() => {
      const headings = Array.from(document.querySelectorAll('h1,h2,h3')).slice(0, 8).map(el => el.textContent?.trim()).filter(Boolean);
      const inputs = Array.from(document.querySelectorAll('input,button')).slice(0, 12).map(el => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || null,
        text: (el.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().slice(0, 60)
      }));
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1400);
      return { headings, inputs, bodyText };
    }).catch(() => ({ headings: [], inputs: [], bodyText: '' }));

    return {
      ok: true,
      engine: 'playwright-core',
      browserExecutable: executablePath,
      url: rawUrl,
      finalUrl,
      httpStatus: response?.status() ?? null,
      title,
      action,
      durationMs: Date.now() - started,
      headings: domSnapshot.headings,
      interactiveElements: domSnapshot.inputs,
      textExcerpt: domSnapshot.bodyText,
      consoleErrors: consoleErrors.slice(0, 8),
      pageErrors: pageErrors.slice(0, 8)
    };
  } catch (err) {
    return {
      ok: false,
      engine: 'playwright-core',
      url: rawUrl,
      durationMs: Date.now() - started,
      error: err.message || 'Playwright navigation failed'
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function executeFirewallInspect({ prisma, ispId, target, module = 'system', secureCreds = null }) {
  const fwResolved = await resolveManagedTarget(prisma, ispId, target || '', ['fortiget-firewall', 'alto-palo', 'sophos']);
  if (fwResolved.device) {
    const svc = new DeviceService(prisma, new DeviceConnectionManager());
    try {
      const fullDevice = await prisma.managedDevice.findFirst({ where: { id: fwResolved.device.id, ispId } });
      const probe = await tcpQuickCheck(fullDevice.host, fullDevice.managementPort || 443, 3000);
      if (!probe.reachable) {
        return { ok: false, device: fullDevice.name, host: fullDevice.host, deviceType: fullDevice.deviceType, error: probe.message };
      }
      const connections = svc.connections;
      const adapter = createDeviceAdapter(fullDevice, connections);
      const validModule = ['system', 'health', 'interfaces', 'policies', 'routes', 'sessions', 'vpn', 'alarms'].includes(module) ? module : 'system';
      const data = await adapter.read(validModule, { ispId, userId: null });
      return { ok: true, device: fullDevice.name, host: fullDevice.host, deviceType: fullDevice.deviceType, module: validModule, view: data.view || data.data || data };
    } catch (err) {
      return { ok: false, device: fwResolved.device.name, host: fwResolved.device.host, deviceType: fwResolved.device.deviceType, error: err.message || 'Firewall inspection failed' };
    }
  }
  // Fallback to Linux server firewall inspection via SSH
  return executeSshCommand({
    prisma,
    ispId,
    target,
    commands: ['ufw status verbose 2>/dev/null || iptables -L -n -v 2>/dev/null | head -n 40 || nft list ruleset 2>/dev/null | head -n 40'],
    secureCreds
  });
}

async function executeVirtualizationInspect({ prisma, ispId, target, action = 'overview', secureCreds = null }) {
  const allLinux = await prisma.managedDevice.findMany({
    where: { ispId, isDeleted: false, deviceType: 'linux-server', communicationMethod: 'ssh' },
    orderBy: { id: 'asc' }
  }).catch(() => []);
  const hint = String(target || '').trim();
  const vmHosts = allLinux.filter(d => /esxi|vmware|proxmox|kvm|hyperv|hosting|vps/i.test(`${d.name} ${d.description || ''}`));
  const resolved = await resolveManagedTarget(
    prisma,
    ispId,
    hint || (vmHosts[0]?.host || ''),
    'linux-server'
  );
  const targetDevice = resolved.device || vmHosts[0] || allLinux[0] || null;
  if (!targetDevice) {
    return { ok: false, error: 'No virtualization, ESXi, or VPS hosting server configured in Managed Devices.' };
  }

  const commands = [
    'uname -a; uptime',
    'free -m 2>/dev/null || true; df -h / 2>/dev/null || true',
    'if command -v vim-cmd >/dev/null 2>&1; then vim-cmd vmsvc/getallvms; elif command -v qm >/dev/null 2>&1; then qm list; pct list 2>/dev/null || true; elif command -v virsh >/dev/null 2>&1; then virsh list --all; elif command -v docker >/dev/null 2>&1; then docker ps -a --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"; else echo "Hypervisor CLI: standard Linux host"; fi'
  ];
  const sshResult = await executeSshCommand({ prisma, ispId, target: targetDevice.name, host: targetDevice.host, port: 22, commands, secureCreds });
  return {
    ...sshResult,
    action,
    availableVirtualizationHosts: (vmHosts.length ? vmHosts : allLinux).map(h => ({ id: h.id, name: h.name, host: h.host, port: h.managementPort }))
  };
}

async function executeInfrastructureInventory({ prisma, ispId, category = 'all' }) {
  const devices = await prisma.managedDevice.findMany({
    where: { ispId, isDeleted: false },
    select: { id: true, name: true, host: true, deviceType: true, managementPort: true, communicationMethod: true, status: true, updatedAt: true },
    orderBy: [{ deviceType: 'asc' }, { name: 'asc' }]
  }).catch(() => []);

  const categorized = {
    switches: devices.filter(d => /switch|cisco|juniper-switch|mikrotik/i.test(`${d.deviceType} ${d.name}`)),
    firewalls: devices.filter(d => /firewall|forti|palo|sophos/i.test(`${d.deviceType} ${d.name}`)),
    virtualizationAndVps: devices.filter(d => /esxi|vmware|proxmox|hosting|linux-server|dns|radius|clickhouse/i.test(`${d.deviceType} ${d.name}`)),
    oltsAndBng: devices.filter(d => /olt|bng|bras/i.test(`${d.deviceType} ${d.name}`)),
    all: devices
  };
  const selected = categorized[category] || devices;
  return {
    totalManagedDevices: devices.length,
    category,
    counts: {
      switches: categorized.switches.length,
      firewalls: categorized.firewalls.length,
      virtualizationAndVps: categorized.virtualizationAndVps.length,
      oltsAndBng: categorized.oltsAndBng.length
    },
    devices: selected
  };
}

module.exports = {
  executeSshCommand,
  executeTelnetCommand,
  executePlaywrightCheck,
  executeFirewallInspect,
  executeVirtualizationInspect,
  executeInfrastructureInventory
};

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NodeSSH } = require('node-ssh');

const BACKUP_DIR = path.resolve(__dirname, '../../uploads/hardware-backups');

function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

function getBackupCommandsForVendor(vendor = '', deviceType = '') {
  const v = String(vendor || '').toLowerCase();
  const t = String(deviceType || '').toLowerCase();

  if (v.includes('mikrotik') || t.includes('mikrotik')) {
    return { ext: 'rsc', commands: ['/export terse'] };
  }
  if (v.includes('huawei') || t.includes('huawei')) {
    return { ext: 'cfg', commands: ['enable', 'scroll', 'display current-configuration'] };
  }
  if (v.includes('bdcom') || v.includes('vsol') || v.includes('cdata') || v.includes('c-data') || v.includes('cisco')) {
    return { ext: 'cfg', commands: ['enable', 'terminal length 0', 'show running-config'] };
  }
  if (v.includes('zte')) {
    return { ext: 'cfg', commands: ['enable', 'terminal length 0', 'show running-config'] };
  }
  if (v.includes('nokia') || v.includes('alcatel')) {
    return { ext: 'cfg', commands: ['environment inhibit-alarms', 'info configure'] };
  }
  if (v.includes('juniper')) {
    return { ext: 'cfg', commands: ['show configuration | display set | no-more'] };
  }
  if (v.includes('forti')) {
    return { ext: 'cfg', commands: ['show full-configuration'] };
  }
  if (v.includes('linux') || t.includes('linux')) {
    return { ext: 'txt', commands: ['uname -a && ip addr && ip route'] };
  }
  return { ext: 'cfg', commands: ['show running-config'] };
}

function sanitizeFilenamePart(str) {
  return String(str || 'device')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'device';
}

async function fetchConfigOverSsh({ host, port = 22, username, password, privateKey, vendor, deviceType }) {
  if (!host || !username) {
    throw new Error('Device SSH host and username are required for live backup.');
  }

  const { ext, commands } = getBackupCommandsForVendor(vendor, deviceType);
  const ssh = new NodeSSH();

  try {
    await ssh.connect({
      host,
      port: Number(port) || 22,
      username,
      password: password || undefined,
      privateKey: privateKey || undefined,
      readyTimeout: 12000,
      tryKeyboard: true,
      algorithms: {
        kex: [
          'curve25519-sha256',
          'ecdh-sha2-nistp256',
          'diffie-hellman-group14-sha256',
          'diffie-hellman-group14-sha1',
          'diffie-hellman-group1-sha1'
        ],
        cipher: [
          'aes128-ctr',
          'aes192-ctr',
          'aes256-ctr',
          'aes128-cbc',
          '3des-cbc'
        ]
      }
    });

    // CRITICAL: node-ssh detaches its temporary error listener after connect().
    // Huawei/BDCOM/ZTE OLTs frequently send SSH_MSG_DISCONNECT (code 2) right after `quit`,
    // which otherwise emits an unhandled 'error' event on ssh2 Client and crashes Node.
    let postConnectSshError = null;
    if (ssh.connection && typeof ssh.connection.on === 'function') {
      ssh.connection.on('error', (err) => {
        postConnectSshError = err;
        const msg = String(err?.message || '');
        if (!/SSH_Main_Disconnect|closed by SSH Server|ECONNRESET/i.test(msg)) {
          console.warn(`[HardwareBackup][SSH] Connection error on ${host}:`, msg);
        }
      });
    }

    // Try direct exec for MikroTik/Linux/single-command SSH first; fallback to interactive shell for OLTs
    let output = '';
    if (commands.length === 1) {
      const result = await ssh.execCommand(commands[0]);
      output = (result.stdout || '') + (result.stderr ? `\n${result.stderr}` : '');
    } else {
      output = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, text) => {
          if (settled) return;
          settled = true;
          clearTimeout(finishTimer);
          if (err && (!text || text.length < 16)) return reject(err);
          resolve(text || '');
        };

        let buf = '';
        let idx = 0;
        let finishTimer = null;

        ssh.requestShell({ term: 'vt100', rows: 40, cols: 200 }).then((stream) => {
          finishTimer = setTimeout(() => {
            try { stream.end('quit\n'); } catch {}
            finish(null, buf);
          }, 22000);

          const sendNext = () => {
            if (settled) return;
            if (idx < commands.length) {
              try { stream.write(`${commands[idx]}\n`); } catch {}
              idx += 1;
              setTimeout(sendNext, 1200);
            } else {
              setTimeout(() => {
                try { stream.write('quit\n'); } catch {}
                setTimeout(() => finish(null, buf), 400);
              }, 3500);
            }
          };

          stream.on('data', (chunk) => {
            const text = chunk.toString('utf8');
            buf += text;
            if (/---- More ----|--More--/i.test(text)) {
              try { stream.write(' '); } catch {}
            } else if (/Are you sure to log out\?\s*\(y\/n\)|\[y\/n\]/i.test(text)) {
              try { stream.write('y\n'); } catch {}
            } else if (/\{\s*<cr>/i.test(text)) {
              try { stream.write('\n'); } catch {}
            }
          });
          stream.on('close', () => finish(null, buf));
          stream.on('error', (err) => finish(err, buf));
          setTimeout(sendNext, 600);
        }).catch((err) => finish(err, buf));
      });
    }

    const cleaned = String(output || '')
      .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
      .replace(/\r/g, '')
      .trim();

    if (!cleaned || cleaned.length < 16) {
      throw new Error(postConnectSshError?.message || 'Device returned empty configuration output.');
    }

    return { configText: cleaned, ext };
  } finally {
    try { ssh.dispose(); } catch {}
  }
}

async function resolveBackupDevice(prisma, ispId, deviceSource, deviceId) {
  const id = Number(deviceId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const source = String(deviceSource || '').toUpperCase();

  if (source === 'OLT') {
    const olt = await prisma.oLT.findFirst({
      where: { id, ispId, isDeleted: false }
    });
    if (!olt) return null;
    return {
      deviceSource: 'OLT',
      deviceId: olt.id,
      deviceName: olt.name,
      vendor: olt.vendor || 'OLT',
      deviceType: olt.model || 'OLT',
      host: olt.sshHost || olt.ipAddress,
      port: olt.sshPort || 22,
      username: olt.sshUsername,
      password: olt.sshPassword,
      privateKey: olt.sshKey
    };
  }

  if (source === 'MANAGED_DEVICE') {
    const dev = await prisma.managedDevice.findFirst({
      where: { id, ispId },
      include: { credential: true }
    });
    if (!dev) return null;
    const cred = dev.credential || null;
    return {
      deviceSource: 'MANAGED_DEVICE',
      deviceId: dev.id,
      deviceName: dev.name,
      vendor: dev.vendor || dev.deviceType,
      deviceType: dev.deviceType,
      host: dev.host,
      port: dev.managementPort || 22,
      username: cred?.username || null,
      password: cred?.passwordEncrypted || cred?.secretEncrypted || null,
      privateKey: cred?.privateKeyEncrypted || null
    };
  }

  if (source === 'NAS') {
    const nas = await prisma.nAS.findFirst({
      where: { id, ispId }
    });
    if (!nas) return null;
    return {
      deviceSource: 'NAS',
      deviceId: nas.id,
      deviceName: nas.shortname || nas.nasname,
      vendor: nas.type || 'MikroTik',
      deviceType: nas.type || 'NAS',
      host: nas.nasname,
      port: 22,
      username: null,
      password: null,
      privateKey: null
    };
  }

  return null;
}

async function listBackupCapableDevices(prisma, ispId) {
  const [olts, managedDevices, latestBackups] = await Promise.all([
    prisma.oLT.findMany({
      where: { ispId, isDeleted: false },
      select: { id: true, name: true, vendor: true, model: true, ipAddress: true, sshHost: true, sshPort: true, status: true }
    }),
    prisma.managedDevice.findMany({
      where: { ispId },
      select: { id: true, name: true, vendor: true, model: true, deviceType: true, host: true, managementPort: true, status: true }
    }),
    prisma.deviceConfigBackup.findMany({
      where: { ispId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, deviceSource: true, deviceId: true, status: true, createdAt: true, sizeBytes: true, filename: true }
    })
  ]);

  const latestMap = new Map();
  for (const b of latestBackups) {
    const key = `${b.deviceSource}:${b.deviceId}`;
    if (!latestMap.has(key)) latestMap.set(key, b);
  }

  const devices = [
    ...olts.map((o) => ({
      deviceSource: 'OLT',
      deviceId: o.id,
      name: o.name,
      vendor: o.vendor || 'OLT',
      model: o.model || 'OLT',
      host: o.sshHost || o.ipAddress,
      port: o.sshPort || 22,
      status: o.status || 'online',
      lastBackup: latestMap.get(`OLT:${o.id}`) || null
    })),
    ...managedDevices.map((d) => ({
      deviceSource: 'MANAGED_DEVICE',
      deviceId: d.id,
      name: d.name,
      vendor: d.vendor || d.deviceType,
      model: d.model || d.deviceType,
      host: d.host,
      port: d.managementPort || 22,
      status: d.status || 'offline',
      lastBackup: latestMap.get(`MANAGED_DEVICE:${d.id}`) || null
    }))
  ];

  return devices;
}

async function createDeviceBackup(prisma, { ispId, userId, deviceSource, deviceId, manualConfigText = null, customLabel = null }) {
  ensureBackupDir();
  const target = await resolveBackupDevice(prisma, ispId, deviceSource, deviceId);
  if (!target) {
    throw new Error('Target hardware device not found.');
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const { ext: defaultExt } = getBackupCommandsForVendor(target.vendor, target.deviceType);
  const safeName = sanitizeFilenamePart(customLabel || target.deviceName);

  let configText = '';
  let ext = defaultExt;
  let method = 'SSH';
  let status = 'SUCCESS';
  let errorMessage = null;

  if (manualConfigText && String(manualConfigText).trim()) {
    configText = String(manualConfigText).trim();
    method = 'MANUAL';
  } else {
    try {
      const live = await fetchConfigOverSsh(target);
      configText = live.configText;
      ext = live.ext;
    } catch (err) {
      status = 'FAILED';
      errorMessage = err.message || 'SSH configuration backup failed.';
    }
  }

  const filename = `${safeName}-${ts}.${ext}`;
  const fullPath = path.join(BACKUP_DIR, filename);
  let sizeBytes = 0;
  let checksum = null;

  if (status === 'SUCCESS') {
    const buf = Buffer.from(configText, 'utf8');
    fs.writeFileSync(fullPath, buf);
    sizeBytes = buf.length;
    checksum = crypto.createHash('sha256').update(buf).digest('hex');
  }

  const record = await prisma.deviceConfigBackup.create({
    data: {
      ispId,
      deviceSource: target.deviceSource,
      deviceId: target.deviceId,
      deviceName: target.deviceName,
      vendor: target.vendor,
      host: target.host,
      method,
      filename,
      filePath: `/uploads/hardware-backups/${filename}`,
      sizeBytes,
      checksum,
      status,
      errorMessage,
      configPreview: status === 'SUCCESS' ? configText.slice(0, 1500) : null,
      createdById: userId ? Number(userId) : null
    }
  });

  return record;
}

module.exports = {
  BACKUP_DIR,
  listBackupCapableDevices,
  createDeviceBackup,
  getBackupCommandsForVendor
};

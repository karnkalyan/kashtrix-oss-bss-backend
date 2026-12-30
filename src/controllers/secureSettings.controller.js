const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const cron = require('node-cron');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const execAsync = promisify(exec);
const TRUNCATE_SECRET = 'Kasvian@123Kalyan!@#';
const activeBackupTasks = new Map();

function isSystemAdmin(req) {
  // Secure Settings is strictly restricted to Platform Super Admin (Software Team) ONLY
  return Boolean(req.user?.isPlatformSuperAdmin);
}

function parseMysqlUrl(dbUrl) {
  try {
    const u = new URL(dbUrl);
    return {
      host: u.hostname || 'localhost',
      port: u.port || '3306',
      user: decodeURIComponent(u.username || 'root'),
      password: decodeURIComponent(u.password || ''),
      database: u.pathname.replace(/^\//, '').split('?')[0]
    };
  } catch {
    return null;
  }
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entryName, dataBuffer) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const compressed = zlib.deflateRawSync(dataBuffer, { level: 6 });
  const crc = crc32(dataBuffer);

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(dataBuffer.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(dataBuffer.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const centralOffset = localHeader.length + compressed.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compressed, centralHeader, eocd]);
}

function escapeSqlValue(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number' || typeof val === 'bigint') return String(val);
  if (val instanceof Date) {
    return `'${val.toISOString().slice(0, 19).replace('T', ' ')}'`;
  }
  if (Buffer.isBuffer(val)) {
    return `X'${val.toString('hex')}'`;
  }
  const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
  return `'${str
    .replace(/\\/g, '\\\\')
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/'/g, "\\'")}'`;
}

async function buildPureNodeSqlDump(prisma, dbName) {
  const lines = [
    `-- Database Backup: ${dbName}`,
    `-- Generated at: ${new Date().toISOString()}`,
    'SET FOREIGN_KEY_CHECKS = 0;',
    ''
  ];

  const tablesRaw = await prisma.$queryRawUnsafe('SHOW TABLES');
  const tableNames = tablesRaw
    .map(row => Object.values(row)[0])
    .filter(Boolean);

  for (const table of tableNames) {
    const createRows = await prisma.$queryRawUnsafe(`SHOW CREATE TABLE \`${table}\``);
    const createSql = createRows?.[0]?.['Create Table'] || Object.values(createRows?.[0] || {})[1];
    if (createSql) {
      lines.push(`DROP TABLE IF EXISTS \`${table}\`;`);
      lines.push(`${createSql};`);
    }

    const batchSize = 500;
    let offset = 0;
    while (true) {
      const rows = await prisma.$queryRawUnsafe(`SELECT * FROM \`${table}\` LIMIT ${batchSize} OFFSET ${offset}`);
      if (!Array.isArray(rows) || rows.length === 0) break;
      const cols = Object.keys(rows[0]).map(c => `\`${c}\``).join(', ');
      const valuesSql = rows
        .map(r => `(${Object.values(r).map(escapeSqlValue).join(', ')})`)
        .join(',\n');
      lines.push(`INSERT INTO \`${table}\` (${cols}) VALUES\n${valuesSql};`);
      if (rows.length < batchSize) break;
      offset += batchSize;
    }
    lines.push('');
  }

  lines.push('SET FOREIGN_KEY_CHECKS = 1;');
  return Buffer.from(lines.join('\n'), 'utf8');
}

async function createDatabaseBackupBuffer(prisma) {
  const dbInfo = parseMysqlUrl(process.env.DATABASE_URL || '');
  const dbName = dbInfo?.database || 'radius_manager';
  const now = new Date();
  const dateTag = now.toISOString().slice(0, 10);
  const timeTag = now.toISOString().slice(11, 19).replace(/:/g, '');
  const sqlFilename = `${dbName}-${dateTag}-${timeTag}.sql`;
  const gzFilename = `${sqlFilename}.gz`;
  const tmpFile = path.join(os.tmpdir(), `isp-backup-${Date.now()}.sql`);

  let sqlBuffer = null;
  if (dbInfo && dbInfo.database) {
    try {
      const passArg = dbInfo.password ? `-p"${dbInfo.password}"` : '';
      const cmd = `mysqldump -h "${dbInfo.host}" -P ${dbInfo.port} -u "${dbInfo.user}" ${passArg} --single-transaction --routines --triggers "${dbInfo.database}" > "${tmpFile}"`;
      await execAsync(cmd, { timeout: 120000 });
      if (fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 0) {
        sqlBuffer = fs.readFileSync(tmpFile);
      }
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  }

  if (!sqlBuffer) {
    sqlBuffer = await buildPureNodeSqlDump(prisma, dbName);
  }

  const gzBuffer = zlib.gzipSync(sqlBuffer, { level: 6 });
  return { buffer: gzBuffer, filename: gzFilename, contentType: 'application/gzip' };
}

function parseBackupEmails(raw) {
  return String(raw || '')
    .split(/[\s,;]+/)
    .map(e => e.trim())
    .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

function getLocalBackupDir(ispId) {
  const dir = path.join(process.cwd(), 'backups', 'db', `isp-${Number(ispId) || 0}`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

async function saveLocalDatabaseBackup(prisma, ispId, existingBackup = null) {
  const backup = existingBackup || await createDatabaseBackupBuffer(prisma);
  const dir = getLocalBackupDir(ispId);
  const filepath = path.join(dir, path.basename(backup.filename));
  fs.writeFileSync(filepath, backup.buffer);
  const stat = fs.statSync(filepath);
  return {
    filename: path.basename(backup.filename),
    filepath,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
    backup
  };
}

async function runBackupAndOptionalEmail(prisma, ispId, recipientEmail) {
  const saved = await saveLocalDatabaseBackup(prisma, ispId);
  const recipients = parseBackupEmails(recipientEmail);
  let emailedTo = [];
  if (recipients.length > 0) {
    const mailHelper = require('../utils/mailHelper');
    await mailHelper.sendMail(ispId, {
      to: recipients.join(', '),
      subject: `Database Backup - ${new Date().toISOString().slice(0, 10)}`,
      html: `<p>Attached is your scheduled database backup (<strong>${saved.filename}</strong>) generated at ${new Date().toLocaleString()}.</p>`,
      attachments: [{ filename: saved.filename, content: saved.backup.buffer }]
    }, { ignoreNotificationSetting: true });
    emailedTo = recipients;
  }
  return {
    filename: saved.filename,
    sizeBytes: saved.sizeBytes,
    createdAt: saved.createdAt,
    emailedTo
  };
}

function scheduleBackupJob(prisma, ispId, enabled, cronExpression, email) {
  const key = String(ispId);
  if (activeBackupTasks.has(key)) {
    try { activeBackupTasks.get(key).stop(); } catch {}
    activeBackupTasks.delete(key);
  }
  if (!enabled || !cron.validate(cronExpression)) return;
  const recipients = parseBackupEmails(email);
  const task = cron.schedule(cronExpression, async () => {
    try {
      await runBackupAndOptionalEmail(prisma, ispId, recipients.join(', '));
    } catch (err) {
      console.error(`[DB BACKUP CRON] Failed for ISP ${ispId}:`, err.message);
    }
  });
  activeBackupTasks.set(key, task);
}

async function truncateDatabase(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can truncate database data.' });
    }
    const { password, options = {} } = req.body || {};
    if (String(password || '') !== TRUNCATE_SECRET) {
      return res.status(403).json({ error: 'Invalid confirmation password.' });
    }

    const {
      customers = true,
      leads = true,
      packages = true,
      billing = true,
      ticketsTasks = true,
      messages = true,
      radius = true
    } = options;

    const summary = {};
    const ispId = Number(req.ispId);

    const safeTruncate = async (tx, label, tableName) => {
      try {
        await tx.$executeRawUnsafe(`TRUNCATE TABLE \`${tableName}\``);
        summary[label] = 'truncated';
      } catch (err) {
        summary[label] = `skipped (${err.message.split('\n')[0]})`;
      }
    };

    const safeExec = async (tx, label, sql) => {
      try {
        await tx.$executeRawUnsafe(sql);
        summary[label] = 'done';
      } catch (err) {
        summary[label] = `skipped (${err.message.split('\n')[0]})`;
      }
    };

    await req.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
      try {
        if (billing || customers) {
          await safeTruncate(tx, 'orderDetails', 'OrderDetail');
          await safeTruncate(tx, 'eSewaPayments', 'ESewaTokenPayment');
          await safeTruncate(tx, 'externalPayments', 'ExternalPayment');
          await safeTruncate(tx, 'orders', 'CustomerOrderManagement');
          if (billing) {
            await safeTruncate(tx, 'invoiceRanges', 'branch_invoice_ranges');
          }
        }

        if (ticketsTasks) {
          await safeTruncate(tx, 'ticketComments', 'ticket_comments');
          await safeTruncate(tx, 'taskActivityLogs', 'task_activity_logs');
          await safeTruncate(tx, 'tasks', 'task');
          await safeTruncate(tx, 'tickets', 'tickets');
        }

        if (messages || customers || ticketsTasks) {
          await safeTruncate(tx, 'messages', 'messages');
        }

        if (customers) {
          await safeExec(tx, 'unlinkPortalUsers', 'UPDATE `User` SET customerId = NULL WHERE customerId IS NOT NULL');
          if (!ticketsTasks) {
            await safeExec(tx, 'unlinkTicketCustomers', 'UPDATE `tickets` SET customerId = NULL WHERE customerId IS NOT NULL');
          }
          await safeTruncate(tx, 'branchRequests', 'branch_requests');
          await safeTruncate(tx, 'customerDocuments', 'CustomerDocument');
          await safeTruncate(tx, 'customerDevices', 'CustomerDevice');
          await safeTruncate(tx, 'customerWifiCredentials', 'CustomerWiFiCredential');
          await safeTruncate(tx, 'customerReferrals', 'CustomerReferral');
          await safeTruncate(tx, 'customerSubscribedServices', 'CustomerSubscribedService');
          await safeTruncate(tx, 'customerSubscriptions', 'CustomerSubscription');
          await safeTruncate(tx, 'connectionUsers', 'ConnectionUser');
          await safeTruncate(tx, 'customerServiceConnections', 'CustomerServiceConnection');
          await safeTruncate(tx, 'customers', 'Customer');
        }

        if (leads) {
          if (!ticketsTasks) {
            await safeExec(tx, 'unlinkTicketLeads', 'UPDATE `tickets` SET leadId = NULL WHERE leadId IS NOT NULL');
          }
          await safeTruncate(tx, 'followUps', 'FollowUp');
          await safeTruncate(tx, 'leads', 'lead');
        }

        if (packages) {
          if (!leads) {
            await safeExec(tx, 'unlinkLeadPackages', 'UPDATE `lead` SET interestedPackageId = NULL WHERE interestedPackageId IS NOT NULL');
          }
          if (!customers) {
            await safeExec(tx, 'unlinkCustomerPackages', 'UPDATE `Customer` SET assignedPkg = NULL, subscribedPkgId = NULL WHERE assignedPkg IS NOT NULL OR subscribedPkgId IS NOT NULL');
          }
          await safeTruncate(tx, 'packagePlanBranches', 'package_plan_branches');
          await safeTruncate(tx, 'packageOneTimeCharges', '_packageonetimecharges');
          await safeTruncate(tx, 'packageOneTimeChargesCamel', '_PackageOneTimeCharges');
          await safeTruncate(tx, 'packagePrices', 'PackagePrice');
          await safeTruncate(tx, 'packagePlans', 'PackagePlan');
        }
      } finally {
        await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
      }
    }, { maxWait: 10000, timeout: 120000 });

    if (radius) {
      try {
        const radiusClient = await ServiceFactory.getClient(SERVICE_CODES.RADIUS, ispId);
        if (radiusClient) {
          const deleteAllPages = async (fetchFn, delFn) => {
            let totalDeleted = 0;
            for (let pass = 0; pass < 200; pass++) {
              const rows = await fetchFn().catch(() => []);
              const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.data) ? rows.data : []);
              if (list.length === 0) break;
              let passDeleted = 0;
              for (let i = 0; i < list.length; i += 25) {
                const chunk = list.slice(i, i + 25);
                const results = await Promise.all(
                  chunk.map(item => (item?.id != null ? delFn(item.id).then(() => 1).catch(() => 0) : Promise.resolve(0)))
                );
                passDeleted += results.reduce((a, b) => a + b, 0);
              }
              totalDeleted += passDeleted;
              if (passDeleted === 0) break;
            }
            return totalDeleted;
          };

          const [rc, rr, rug, rgc, rgr] = await Promise.all([
            deleteAllPages(() => radiusClient.getRadcheck(500, 0), id => radiusClient.deleteRadcheck(id)),
            deleteAllPages(() => radiusClient.getRadreply(), id => radiusClient.deleteRadreply(id)),
            deleteAllPages(() => radiusClient.getRadusergroup(), id => radiusClient.deleteRadusergroup(id)),
            deleteAllPages(() => radiusClient.getRadgroupcheck(), id => radiusClient.deleteRadgroupcheck(id)),
            deleteAllPages(() => radiusClient.getRadgroupreply(), id => radiusClient.deleteRadgroupreply(id)),
          ]);
          summary.radius = `cleared (radcheck=${rc}, radreply=${rr}, radusergroup=${rug}, radgroupcheck=${rgc}, radgroupreply=${rgr}; NAS & api_users preserved)`;
        }
      } catch (radErr) {
        summary.radius = `skipped (${radErr.message})`;
      }
    }

    return res.json({ success: true, message: 'Selected data truncated successfully (services, users, settings, and NAS preserved).', summary });
  } catch (err) {
    return next(err);
  }
}

async function downloadBackup(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can download database backups.' });
    }
    const { buffer, filename, contentType } = await createDatabaseBackupBuffer(req.prisma);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  }
}

async function getBackupSchedule(req, res, next) {
  try {
    const keys = ['dbBackupCronEnabled', 'dbBackupCronExpression', 'dbBackupEmail'];
    const rows = await req.prisma.iSPSettings.findMany({
      where: { ispId: Number(req.ispId), key: { in: keys } }
    });
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    return res.json({
      enabled: map.dbBackupCronEnabled === 'true',
      cronExpression: map.dbBackupCronExpression || '0 2 * * *',
      email: map.dbBackupEmail || ''
    });
  } catch (err) {
    return next(err);
  }
}

async function saveBackupSchedule(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can configure backup schedules.' });
    }
    const { enabled, cronExpression = '0 2 * * *', email = '' } = req.body || {};
    if (enabled && !cron.validate(String(cronExpression))) {
      return res.status(400).json({ error: 'Invalid cron expression (e.g. 0 2 * * *)' });
    }
    const recipients = parseBackupEmails(email);
    const normalizedEmails = recipients.join(', ');

    const entries = [
      ['dbBackupCronEnabled', String(Boolean(enabled))],
      ['dbBackupCronExpression', String(cronExpression).trim()],
      ['dbBackupEmail', normalizedEmails || String(email || '').trim()]
    ];
    for (const [key, value] of entries) {
      const existing = await req.prisma.iSPSettings.findFirst({
        where: { ispId: Number(req.ispId), key }
      });
      if (existing) {
        await req.prisma.iSPSettings.update({ where: { id: existing.id }, data: { value } });
      } else {
        await req.prisma.iSPSettings.create({ data: { ispId: Number(req.ispId), key, value } });
      }
    }

    scheduleBackupJob(req.prisma, req.ispId, Boolean(enabled), String(cronExpression).trim(), String(email).trim());
    return res.json({ success: true, message: 'Backup schedule saved' });
  } catch (err) {
    return next(err);
  }
}

async function sendBackupNow(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can create or send database backups.' });
    }
    const { email = '' } = req.body || {};
    const result = await runBackupAndOptionalEmail(req.prisma, req.ispId, email);
    const msg = result.emailedTo.length > 0
      ? `Local backup saved (${result.filename}) and emailed to ${result.emailedTo.join(', ')}`
      : `Local backup saved (${result.filename})`;
    return res.json({ success: true, message: msg, backup: result });
  } catch (err) {
    return next(err);
  }
}

async function listLocalBackups(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can view local database backups.' });
    }
    const dir = getLocalBackupDir(req.ispId);
    const files = fs.readdirSync(dir)
      .filter(f => f.endsWith('.sql.gz') || f.endsWith('.sql.zip'))
      .map(f => {
        const st = fs.statSync(path.join(dir, f));
        return {
          filename: f,
          sizeBytes: st.size,
          createdAt: st.mtime.toISOString()
        };
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return res.json({ backups: files });
  } catch (err) {
    return next(err);
  }
}

async function downloadLocalBackup(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can download local database backups.' });
    }
    const safeName = path.basename(String(req.params.filename || ''));
    if (!safeName || (!safeName.endsWith('.sql.gz') && !safeName.endsWith('.sql.zip'))) {
      return res.status(400).json({ error: 'Invalid backup filename' });
    }
    const filepath = path.join(getLocalBackupDir(req.ispId), safeName);
    if (!fs.existsSync(filepath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    res.setHeader('Content-Type', safeName.endsWith('.sql.gz') ? 'application/gzip' : 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    return res.sendFile(filepath);
  } catch (err) {
    return next(err);
  }
}

async function deleteLocalBackup(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can delete local database backups.' });
    }
    const safeName = path.basename(String(req.params.filename || ''));
    if (!safeName || (!safeName.endsWith('.sql.gz') && !safeName.endsWith('.sql.zip'))) {
      return res.status(400).json({ error: 'Invalid backup filename' });
    }
    const filepath = path.join(getLocalBackupDir(req.ispId), safeName);
    if (!fs.existsSync(filepath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    fs.unlinkSync(filepath);
    return res.json({ success: true, message: `Deleted ${safeName}` });
  } catch (err) {
    return next(err);
  }
}

async function listSyncedAccountingInvoices(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can access accounting revalidation.' });
    }
    const prisma = req.prisma;
    const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
    await ensureFinanceSchemaOnce(prisma);

    const ispId = Number(req.ispId);
    const { startDate, endDate, search = '', limit = '100' } = req.query || {};
    const take = Math.min(300, Math.max(1, Number(limit) || 100));

    const where = {
      isDeleted: false,
      customer: { ispId },
      AND: [
        { accountingInvoiceId: { not: null } },
        { NOT: { accountingInvoiceId: '' } },
        { NOT: { accountingInvoiceId: 'null' } },
        { NOT: { accountingInvoiceId: 'undefined' } },
        { NOT: { accountingInvoiceId: '0' } },
        { OR: [{ accountingProvider: null }, { accountingProvider: 'NEPURIX' }] }
      ]
    };

    if (startDate || endDate) {
      where.orderDate = {};
      if (startDate) where.orderDate.gte = new Date(`${startDate}T00:00:00+05:45`);
      if (endDate) where.orderDate.lte = new Date(`${endDate}T23:59:59.999+05:45`);
    }

    if (String(search || '').trim()) {
      const q = String(search).trim();
      where.OR = [
        { invoiceId: { contains: q } },
        { accountingInvoiceId: { contains: q } },
        { customer: { customerUniqueId: { contains: q } } },
        { customer: { lead: { firstName: { contains: q } } } },
        { customer: { lead: { lastName: { contains: q } } } }
      ];
    }

    const orders = await prisma.customerOrderManagement.findMany({
      where,
      take,
      orderBy: { id: 'desc' },
      select: {
        id: true,
        invoiceId: true,
        orderDate: true,
        totalAmount: true,
        paymentId: true,
        isPaid: true,
        accountingProvider: true,
        accountingInvoiceId: true,
        accountingSyncError: true,
        accountingApiEndpoint: true,
        customer: {
          select: {
            id: true,
            customerUniqueId: true,
            lead: { select: { firstName: true, lastName: true } },
            connectionUsers: { where: { isDeleted: false }, select: { username: true }, take: 1 }
          }
        }
      }
    });

    const rows = orders.map((o) => ({
      orderId: o.id,
      invoiceId: o.invoiceId || `INV-${o.id}`,
      orderDate: o.orderDate,
      totalAmount: Number(o.totalAmount || 0),
      status: o.isPaid ? 'PAID' : (String(o.paymentId || '').toUpperCase().includes('CREDIT') ? 'CREDIT' : 'PENDING'),
      accountingProvider: o.accountingProvider || 'NEPURIX',
      accountingInvoiceId: o.accountingInvoiceId,
      accountingSyncError: o.accountingSyncError || null,
      accountingApiEndpoint: o.accountingApiEndpoint || null,
      customerName: [o.customer?.lead?.firstName, o.customer?.lead?.lastName].filter(Boolean).join(' ').trim() || o.customer?.customerUniqueId || 'Customer',
      username: o.customer?.connectionUsers?.[0]?.username || o.customer?.customerUniqueId || ''
    }));

    return res.json({ success: true, data: rows });
  } catch (err) {
    return next(err);
  }
}

async function revalidateAccountingInvoices(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can revalidate accounting invoices.' });
    }
    const { revalidateAccountingInvoice } = require('../services/accountingInvoice.service');
    const prisma = req.prisma;
    const ispId = Number(req.ispId);
    const { apiPath, method = 'POST', orderIds, orderId, accountingInvoiceId } = req.body || {};

    const targets = [];
    if (Array.isArray(orderIds) && orderIds.length > 0) {
      for (const id of orderIds) {
        targets.push({ orderId: Number(id) });
      }
    } else if (orderId || accountingInvoiceId) {
      targets.push({ orderId: orderId || null, accountingInvoiceId: accountingInvoiceId || null });
    } else {
      return res.status(400).json({ error: 'Provide orderIds, orderId, or accountingInvoiceId to push update.' });
    }

    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const target of targets) {
      try {
        const result = await revalidateAccountingInvoice(prisma, ispId, {
          ...target,
          apiPath,
          method
        });
        succeeded += 1;
        results.push(result);
      } catch (err) {
        failed += 1;
        results.push({
          orderId: target.orderId || null,
          accountingInvoiceId: target.accountingInvoiceId || null,
          success: false,
          error: err.message || 'Failed to revalidate'
        });
      }
    }

    return res.json({
      success: failed === 0,
      total: targets.length,
      succeeded,
      failed,
      results
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * Temporary route handler: finds all already-synced Nepurix invoices
 * (accountingInvoiceId != null/empty) and pushes updated sales payload
 * to /api/v1/update-sales-invoices without altering local invoice records.
 */
async function tempPushAllSyncedNepurixInvoices(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can run bulk Nepurix update push.' });
    }
    const { revalidateAccountingInvoice } = require('../services/accountingInvoice.service');
    const prisma = req.prisma;
    const ispId = Number(req.ispId);

    const src = { ...(req.query || {}), ...(req.body || {}) };
    const apiPath = String(src.apiPath || '/api/v1/update-sales-invoices').trim();
    const method = String(src.method || 'POST').trim().toUpperCase();
    const dryRun = src.dryRun === true || String(src.dryRun || '').toLowerCase() === 'true';
    const verbose = src.verbose === true || String(src.verbose || '').toLowerCase() === 'true';
    const limit = src.limit ? Math.max(1, parseInt(src.limit, 10)) : undefined;
    const offset = src.offset ? Math.max(0, parseInt(src.offset, 10)) : 0;

    const syncedOrders = await prisma.customerOrderManagement.findMany({
      where: {
        isDeleted: false,
        customer: { ispId },
        AND: [
          { accountingInvoiceId: { not: null } },
          { NOT: { accountingInvoiceId: '' } },
          { NOT: { accountingInvoiceId: 'null' } },
          { NOT: { accountingInvoiceId: 'undefined' } },
          { NOT: { accountingInvoiceId: '0' } },
          { OR: [{ accountingProvider: null }, { accountingProvider: 'NEPURIX' }] }
        ]
      },
      select: {
        id: true,
        invoiceId: true,
        accountingInvoiceId: true,
        accountingProvider: true
      },
      orderBy: { id: 'asc' },
      ...(offset ? { skip: offset } : {}),
      ...(limit ? { take: limit } : {})
    });

    if (dryRun) {
      return res.json({
        success: true,
        dryRun: true,
        total: syncedOrders.length,
        orders: syncedOrders
      });
    }

    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const row of syncedOrders) {
      try {
        const result = await revalidateAccountingInvoice(prisma, ispId, {
          orderId: row.id,
          accountingInvoiceId: row.accountingInvoiceId,
          apiPath,
          method
        });
        succeeded += 1;
        results.push({
          orderId: result.orderId,
          invoiceId: result.invoiceId,
          accountingInvoiceId: result.accountingInvoiceId,
          success: true,
          ...(verbose ? { payload: result.payload, response: result.response } : {})
        });
      } catch (err) {
        failed += 1;
        results.push({
          orderId: row.id,
          invoiceId: row.invoiceId || `INV-${row.id}`,
          accountingInvoiceId: row.accountingInvoiceId,
          success: false,
          error: err.message || 'Failed to push update'
        });
      }
    }

    return res.json({
      success: failed === 0,
      endpoint: `${method} ${apiPath}`,
      total: syncedOrders.length,
      succeeded,
      failed,
      results
    });
  } catch (err) {
    return next(err);
  }
}

async function revalidateAccountingCustomers(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can revalidate accounting customers.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId);
    if (!ispId) {
      return res.status(400).json({ error: 'Missing ISP context' });
    }
    const { revalidateNepurixCustomers } = require('../services/accountingInvoice.service');
    const result = await revalidateNepurixCustomers(req.prisma, ispId, req.body || {});
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function getChangeHistory(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can view change history.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId);
    const { listChangeHistory } = require('../services/changeHistory.service');
    const result = await listChangeHistory(req.prisma, ispId, req.query || {});
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function redoChangeHistoryAction(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can redo requests.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId);
    const { redoChangeHistory } = require('../services/changeHistory.service');
    const result = await redoChangeHistory(req.prisma, ispId, req.params.id, req.user?.id, req.headers || {});
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

async function revertChangeHistoryAction(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can revert changes.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId);
    const { revertChangeHistory } = require('../services/changeHistory.service');
    const result = await revertChangeHistory(req.prisma, ispId, req.params.id, req.user?.id);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
}

const ALLOWED_UI_THEME_TEMPLATES = new Set([
  'kashtrix-default',
  'simul-oss-bss',
  'skote',
  'oneui',
  'isomorphic',
  'materialize',
  'velzon',
  'vuexy',
  'metronic',
]);

function getThemeSettingKey(ispId, suffix) {
  return `isp_${Number(ispId) || 0}_${suffix}`;
}

async function resolvePublicIspId(prisma, req) {
  const queryIspId = Number(req.query?.ispId || req.ispId || req.user?.ispId || 0);
  if (queryIspId > 0) return queryIspId;

  const domain = String(req.query?.domain || req.headers?.['x-forwarded-host'] || req.headers?.host || '')
    .split(':')[0]
    .trim()
    .toLowerCase();

  if (domain && domain !== 'localhost' && domain !== '127.0.0.1') {
    const byDomain = await prisma.iSP.findFirst({
      where: {
        OR: [
          { website: { contains: domain } },
        ],
      },
      select: { id: true },
    }).catch(() => null);
    if (byDomain?.id) return byDomain.id;
  }

  const existingSetting = await prisma.iSPSettings.findFirst({
    where: {
      OR: [
        { key: { endsWith: '_uiThemeTemplate' } },
        { key: 'uiThemeTemplate' },
      ],
    },
    orderBy: { updatedAt: 'desc' },
    select: { ispId: true },
  }).catch(() => null);
  if (existingSetting?.ispId) return existingSetting.ispId;

  const firstIsp = await prisma.iSP.findFirst({
    orderBy: { id: 'asc' },
    select: { id: true },
  }).catch(() => null);
  return firstIsp?.id || null;
}

const DEFAULT_UI_LAYOUT_CONFIG = {
  layoutMode: 'vertical',
  contentWidth: 'fluid',
  fontSize: 'md',
  fontFamily: 'template',
  density: 'comfortable',
  radiusScale: 'template',
  sidebarTone: 'template',
  cardStyle: 'template',
  primaryColor: '',
  accentColor: '',
};

const VALID_HEX = /^#[0-9a-f]{6}$/i;

function sanitizeLayoutConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    layoutMode: ['vertical', 'horizontal', 'compact', 'detached'].includes(src.layoutMode) ? src.layoutMode : DEFAULT_UI_LAYOUT_CONFIG.layoutMode,
    contentWidth: ['fluid', 'boxed', 'compact'].includes(src.contentWidth) ? src.contentWidth : DEFAULT_UI_LAYOUT_CONFIG.contentWidth,
    fontSize: ['sm', 'md', 'lg'].includes(src.fontSize) ? src.fontSize : DEFAULT_UI_LAYOUT_CONFIG.fontSize,
    fontFamily: typeof src.fontFamily === 'string' && src.fontFamily.trim().length <= 80 ? src.fontFamily.trim() || 'template' : 'template',
    density: ['compact', 'comfortable', 'spacious'].includes(src.density) ? src.density : DEFAULT_UI_LAYOUT_CONFIG.density,
    radiusScale: ['template', 'sharp', 'classic', 'rounded', 'pill'].includes(src.radiusScale) ? src.radiusScale : DEFAULT_UI_LAYOUT_CONFIG.radiusScale,
    sidebarTone: ['template', 'light', 'dark', 'brand'].includes(src.sidebarTone) ? src.sidebarTone : DEFAULT_UI_LAYOUT_CONFIG.sidebarTone,
    cardStyle: ['template', 'bordered', 'elevated', 'flat', 'glass'].includes(src.cardStyle) ? src.cardStyle : DEFAULT_UI_LAYOUT_CONFIG.cardStyle,
    primaryColor: VALID_HEX.test(String(src.primaryColor || '').trim()) ? String(src.primaryColor).trim() : '',
    accentColor: VALID_HEX.test(String(src.accentColor || '').trim()) ? String(src.accentColor).trim() : '',
  };
}

async function readThemeSettingsForIsp(prisma, ispId) {
  let templateId = 'kashtrix-default';
  let layoutConfig = { ...DEFAULT_UI_LAYOUT_CONFIG };
  let updatedAt = null;
  if (!ispId) return { templateId, layoutConfig, updatedAt };

  const scopedTplKey = getThemeSettingKey(ispId, 'uiThemeTemplate');
  const scopedCfgKey = getThemeSettingKey(ispId, 'uiThemeConfig');

  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: { in: [scopedTplKey, scopedCfgKey, 'uiThemeTemplate', 'uiThemeConfig'] },
    },
    select: { key: true, value: true, updatedAt: true },
  }).catch(() => []);

  const byKey = new Map(rows.map((r) => [r.key, r]));
  const tplRow = byKey.get(scopedTplKey) || byKey.get('uiThemeTemplate');
  const cfgRow = byKey.get(scopedCfgKey) || byKey.get('uiThemeConfig');

  if (tplRow) {
    const val = String(tplRow.value || '').trim().toLowerCase();
    if (ALLOWED_UI_THEME_TEMPLATES.has(val)) templateId = val;
    if (tplRow.updatedAt) updatedAt = tplRow.updatedAt;
  }
  if (cfgRow && cfgRow.value) {
    try {
      layoutConfig = sanitizeLayoutConfig(JSON.parse(cfgRow.value));
      if (!updatedAt && cfgRow.updatedAt) updatedAt = cfgRow.updatedAt;
    } catch {
      // ignore malformed json
    }
  }
  return { templateId, layoutConfig, updatedAt };
}

async function getPublicThemeTemplate(req, res, next) {
  try {
    const ispId = await resolvePublicIspId(req.prisma, req);
    const { templateId, layoutConfig } = await readThemeSettingsForIsp(req.prisma, ispId);
    return res.json({
      success: true,
      templateId,
      layoutConfig,
      ispId: ispId || null,
    });
  } catch (err) {
    return next(err);
  }
}

async function getThemeTemplate(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only Super Admin can access Secure Settings theme configuration.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId || 0);
    const { templateId, layoutConfig, updatedAt } = await readThemeSettingsForIsp(req.prisma, ispId);
    return res.json({
      success: true,
      templateId,
      layoutConfig,
      updatedAt,
      availableTemplates: Array.from(ALLOWED_UI_THEME_TEMPLATES),
    });
  } catch (err) {
    return next(err);
  }
}

async function saveThemeTemplate(req, res, next) {
  try {
    if (!isSystemAdmin(req)) {
      return res.status(403).json({ error: 'Only system administrators can change the default theme template.' });
    }
    const ispId = Number(req.ispId || req.user?.ispId || 0);
    if (!ispId) {
      return res.status(400).json({ error: 'Missing ISP context' });
    }
    const requested = String(req.body?.templateId || '').trim().toLowerCase();
    if (!ALLOWED_UI_THEME_TEMPLATES.has(requested)) {
      return res.status(400).json({
        error: `Invalid theme template "${requested}". Allowed: ${Array.from(ALLOWED_UI_THEME_TEMPLATES).join(', ')}`,
      });
    }

    const sanitizedConfig = sanitizeLayoutConfig(req.body?.layoutConfig);
    const now = new Date();
    const tplKey = getThemeSettingKey(ispId, 'uiThemeTemplate');
    const cfgKey = getThemeSettingKey(ispId, 'uiThemeConfig');

    const [savedTpl] = await Promise.all([
      req.prisma.iSPSettings.upsert({
        where: { key: tplKey },
        update: {
          ispId,
          value: requested,
          description: 'Default UI theme template',
          updatedAt: now,
        },
        create: {
          ispId,
          key: tplKey,
          value: requested,
          description: 'Default UI theme template',
          updatedAt: now,
        },
      }),
      req.prisma.iSPSettings.upsert({
        where: { key: cfgKey },
        update: {
          ispId,
          value: JSON.stringify(sanitizedConfig),
          description: 'Default UI layout & appearance configuration',
          updatedAt: now,
        },
        create: {
          ispId,
          key: cfgKey,
          value: JSON.stringify(sanitizedConfig),
          description: 'Default UI layout & appearance configuration',
          updatedAt: now,
        },
      }),
    ]);

    return res.json({
      success: true,
      message: 'Default UI theme template and layout saved successfully.',
      templateId: requested,
      layoutConfig: sanitizedConfig,
      updatedAt: savedTpl.updatedAt,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  truncateDatabase,
  downloadBackup,
  getBackupSchedule,
  saveBackupSchedule,
  sendBackupNow,
  listLocalBackups,
  downloadLocalBackup,
  deleteLocalBackup,
  listSyncedAccountingInvoices,
  revalidateAccountingInvoices,
  tempPushAllSyncedNepurixInvoices,
  revalidateAccountingCustomers,
  getChangeHistory,
  redoChangeHistoryAction,
  revertChangeHistoryAction,
  getPublicThemeTemplate,
  getThemeTemplate,
  saveThemeTemplate
};

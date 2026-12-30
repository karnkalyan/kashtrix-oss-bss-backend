const express = require('express');
const fs = require('fs');
const path = require('path');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const {
  BACKUP_DIR,
  listBackupCapableDevices,
  createDeviceBackup
} = require('../services/hardware-backup.service');

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canRead = checkAnyPermission(['olt_read', 'devices_view', 'settings_read', 'services_read']);
  const canManage = checkAnyPermission(['olt_manage', 'services_manage', 'settings_update', 'devices_manage']);

  router.get('/devices', auth, canRead, async (req, res, next) => {
    try {
      const devices = await listBackupCapableDevices(prisma, req.ispId);
      res.json({ success: true, data: devices });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', auth, canRead, async (req, res, next) => {
    try {
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(5, Number.parseInt(req.query.limit, 10) || 20));
      const skip = (page - 1) * limit;

      const where = { ispId: req.ispId };
      if (req.query.deviceSource && req.query.deviceSource !== 'ALL') {
        where.deviceSource = String(req.query.deviceSource).toUpperCase();
      }
      if (req.query.deviceId && Number(req.query.deviceId) > 0) {
        where.deviceId = Number(req.query.deviceId);
      }
      if (req.query.status && req.query.status !== 'ALL') {
        where.status = String(req.query.status).toUpperCase();
      }
      if (req.query.search && String(req.query.search).trim()) {
        const q = String(req.query.search).trim();
        where.OR = [
          { deviceName: { contains: q, mode: 'insensitive' } },
          { vendor: { contains: q, mode: 'insensitive' } },
          { host: { contains: q, mode: 'insensitive' } },
          { filename: { contains: q, mode: 'insensitive' } }
        ];
      }

      const [total, rows] = await Promise.all([
        prisma.deviceConfigBackup.count({ where }),
        prisma.deviceConfigBackup.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take: limit
        })
      ]);

      res.json({
        success: true,
        data: rows,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/trigger', auth, canManage, async (req, res, next) => {
    try {
      const { deviceSource, deviceId, manualConfigText, customLabel } = req.body || {};
      if (!deviceSource || !deviceId) {
        return res.status(400).json({ success: false, error: 'deviceSource and deviceId are required.' });
      }
      const backup = await createDeviceBackup(prisma, {
        ispId: req.ispId,
        userId: req.user?.id,
        deviceSource,
        deviceId,
        manualConfigText,
        customLabel
      });
      res.status(backup.status === 'SUCCESS' ? 201 : 200).json({
        success: backup.status === 'SUCCESS',
        message: backup.status === 'SUCCESS'
          ? `Configuration backup saved (${backup.filename})`
          : backup.errorMessage || 'Backup failed',
        data: backup
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/content', auth, canRead, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const record = await prisma.deviceConfigBackup.findFirst({
        where: { id, ispId: req.ispId }
      });
      if (!record) return res.status(404).json({ success: false, error: 'Backup not found.' });

      const diskPath = path.join(BACKUP_DIR, path.basename(record.filename));
      if (!fs.existsSync(diskPath)) {
        return res.json({ success: true, data: { ...record, content: record.configPreview || '' } });
      }
      const content = fs.readFileSync(diskPath, 'utf8');
      res.json({ success: true, data: { ...record, content } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/download', auth, canRead, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const record = await prisma.deviceConfigBackup.findFirst({
        where: { id, ispId: req.ispId }
      });
      if (!record) return res.status(404).json({ success: false, error: 'Backup not found.' });

      const diskPath = path.join(BACKUP_DIR, path.basename(record.filename));
      if (!fs.existsSync(diskPath)) {
        return res.status(404).json({ success: false, error: 'Backup file not found on disk.' });
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(record.filename)}"`);
      fs.createReadStream(diskPath).pipe(res);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', auth, canManage, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const record = await prisma.deviceConfigBackup.findFirst({
        where: { id, ispId: req.ispId }
      });
      if (!record) return res.status(404).json({ success: false, error: 'Backup not found.' });

      await prisma.deviceConfigBackup.delete({ where: { id } });
      const diskPath = path.join(BACKUP_DIR, path.basename(record.filename));
      if (fs.existsSync(diskPath)) {
        try { fs.unlinkSync(diskPath); } catch {}
      }
      res.json({ success: true, message: 'Backup deleted.' });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

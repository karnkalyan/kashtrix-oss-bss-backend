const express = require('express');
const crypto = require('crypto');
const isAuthenticated = require('../middlewares/isAuthenticated');
const {
  PAIRING_MINUTES,
  MAX_DEVICES,
  MAX_API_KEYS,
  MAX_POLL_WAIT_S,
  MAX_BATCH,
  randomToken,
  sha256,
  safeEqualHex,
  generateApiKey,
  parseApiKey,
  deviceView,
  publicMessage,
  replaceSims,
  queueMessages,
  claimMessages,
} = require('../services/smsGateway.service');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function bearerToken(req) {
  const h = req.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

function adminRouter(prisma) {
  const router = express.Router();
  router.use(isAuthenticated(prisma));

  router.get('/stats', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const since = new Date(Date.now() - 24 * 3600 * 1000);
      const [grouped, devices] = await Promise.all([
        prisma.smsGatewayMessage.groupBy({
          by: ['status'],
          where: { ispId, createdAt: { gte: since } },
          _count: { _all: true },
        }),
        prisma.smsGatewayDevice.findMany({
          where: { ispId, revokedAt: null },
          select: { lastSeenAt: true },
        }),
      ]);
      const last24h = { QUEUED: 0, PROCESSING: 0, SENT: 0, DELIVERED: 0, FAILED: 0 };
      for (const g of grouped) last24h[g.status] = g._count._all;
      const online = devices.filter(
        (d) => d.lastSeenAt && Date.now() - new Date(d.lastSeenAt).getTime() < 60_000
      ).length;
      res.json({ ok: true, last24h, devices: { total: devices.length, online } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/devices', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const devices = await prisma.smsGatewayDevice.findMany({
        where: { ispId, revokedAt: null },
        include: { sims: { orderBy: { slot: 'asc' } } },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ ok: true, devices: devices.map(deviceView) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/devices/pairing', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const userId = req.user?.id ? Number(req.user.id) : null;
      const count = await prisma.smsGatewayDevice.count({ where: { ispId, revokedAt: null } });
      if (count >= MAX_DEVICES) {
        return res.status(400).json({ ok: false, error: `Maximum ${MAX_DEVICES} devices allowed` });
      }

      await prisma.smsGatewayPairingCode.deleteMany({ where: { ispId, usedAt: null } });
      const code = randomToken(24);
      const expiresAt = new Date(Date.now() + PAIRING_MINUTES * 60_000);
      await prisma.smsGatewayPairingCode.create({
        data: {
          id: crypto.randomUUID(),
          ispId,
          userId,
          codeHash: sha256(code),
          expiresAt,
        },
      });

      const requestedUrl = String(req.body?.publicUrl || '').trim();
      const envUrl = String(process.env.SMS_GATEWAY_PUBLIC_URL || '').trim();
      const inferredUrl = `${req.protocol}://${req.get('host')}`;
      const baseUrl = (requestedUrl || envUrl || inferredUrl).replace(/\/+$/, '');
      const qrPayload = JSON.stringify({ v: 1, url: baseUrl, code });
      res.json({ ok: true, qrPayload, expiresAt, url: baseUrl });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/devices/:id', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const id = String(req.params.id);
      const device = await prisma.smsGatewayDevice.findFirst({
        where: { id, ispId, revokedAt: null },
      });
      if (!device) return res.status(404).json({ ok: false, error: 'Device not found' });

      await prisma.$transaction([
        prisma.smsGatewayDevice.update({ where: { id }, data: { revokedAt: new Date() } }),
        prisma.smsGatewayMessage.updateMany({
          where: { deviceId: id, status: 'PROCESSING' },
          data: { status: 'QUEUED', deviceId: null, leaseUntil: null },
        }),
      ]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api-keys', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const keys = await prisma.smsGatewayApiKey.findMany({
        where: { ispId, revokedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { id: true, name: true, prefix: true, lastUsedAt: true, createdAt: true },
      });
      res.json({ ok: true, keys });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api-keys', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const userId = req.user?.id ? Number(req.user.id) : null;
      const name = String(req.body?.name || '').trim();
      if (!name || name.length > 60) {
        return res.status(400).json({ ok: false, error: 'API key name (1-60 chars) is required' });
      }
      const count = await prisma.smsGatewayApiKey.count({ where: { ispId, revokedAt: null } });
      if (count >= MAX_API_KEYS) {
        return res.status(400).json({ ok: false, error: `Maximum ${MAX_API_KEYS} API keys allowed` });
      }
      const { key, prefix, keyHash } = generateApiKey();
      const row = await prisma.smsGatewayApiKey.create({
        data: { id: crypto.randomUUID(), ispId, userId, name, prefix, keyHash },
      });
      res.status(201).json({ ok: true, id: row.id, name, prefix, key });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api-keys/:id', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const updated = await prisma.smsGatewayApiKey.updateMany({
        where: { id: String(req.params.id), ispId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (updated.count === 0) return res.status(404).json({ ok: false, error: 'API key not found' });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/messages', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
      const status = ['QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED'].includes(req.query.status)
        ? req.query.status
        : undefined;
      const deviceId = req.query.deviceId ? String(req.query.deviceId) : undefined;
      const search = req.query.search ? String(req.query.search).trim() : '';

      const where = {
        ispId,
        ...(status ? { status } : {}),
        ...(deviceId ? { deviceId } : {}),
        ...(search
          ? {
              OR: [
                { to: { contains: search, mode: 'insensitive' } },
                { body: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };

      const [total, items] = await Promise.all([
        prisma.smsGatewayMessage.count({ where }),
        prisma.smsGatewayMessage.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
          include: { device: { select: { name: true } } },
        }),
      ]);
      res.json({ ok: true, total, page, limit, items: items.map(publicMessage) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/messages', async (req, res, next) => {
    try {
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const userId = req.user?.id ? Number(req.user.id) : null;
      const { to, message, simSlot, deviceId } = req.body || {};
      const created = await queueMessages(prisma, {
        ispId,
        userId,
        to,
        body: message,
        simSlot: simSlot !== undefined && simSlot !== null ? Number(simSlot) : null,
        deviceId: deviceId || null,
      });
      res.status(201).json({ ok: true, count: created.length, messages: created });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
      next(err);
    }
  });

  return router;
}

function deviceRouter(prisma) {
  const router = express.Router();

  router.post('/register', async (req, res, next) => {
    try {
      const { code, name, model, androidVersion, sims } = req.body || {};
      if (!code || String(code).length < 20 || !name) {
        return res.status(400).json({ ok: false, error: 'Valid pairing code and device name are required' });
      }
      const codeHash = sha256(String(code).trim());
      const used = await prisma.smsGatewayPairingCode.updateMany({
        where: { codeHash, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (used.count !== 1) {
        return res.status(400).json({ ok: false, error: 'Invalid or expired pairing code' });
      }
      const pc = await prisma.smsGatewayPairingCode.findUnique({ where: { codeHash } });
      const deviceToken = randomToken(32);
      const device = await prisma.smsGatewayDevice.create({
        data: {
          id: crypto.randomUUID(),
          ispId: pc.ispId,
          userId: pc.userId,
          name: String(name).trim().slice(0, 80),
          model: model ? String(model).slice(0, 80) : null,
          androidVersion: androidVersion ? String(androidVersion).slice(0, 40) : null,
          tokenHash: sha256(deviceToken),
          lastSeenAt: new Date(),
        },
      });
      if (Array.isArray(sims) && sims.length) {
        await replaceSims(prisma, device.id, sims);
      }
      res.status(201).json({ ok: true, deviceId: device.id, deviceToken });
    } catch (err) {
      next(err);
    }
  });

  const requireDevice = async (req, res, next) => {
    try {
      const raw = bearerToken(req);
      if (!raw || raw.length < 32 || raw.length > 128) {
        return res.status(401).json({ ok: false, error: 'Invalid device token' });
      }
      const device = await prisma.smsGatewayDevice.findUnique({
        where: { tokenHash: sha256(raw) },
      });
      if (!device || device.revokedAt) {
        return res.status(401).json({ ok: false, error: 'Invalid or revoked device token' });
      }
      req.smsDevice = device;
      next();
    } catch (err) {
      next(err);
    }
  };

  router.post('/sims', requireDevice, async (req, res, next) => {
    try {
      await replaceSims(prisma, req.smsDevice.id, req.body?.sims || []);
      await prisma.smsGatewayDevice.update({
        where: { id: req.smsDevice.id },
        data: { lastSeenAt: new Date() },
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/poll', requireDevice, async (req, res, next) => {
    try {
      const wait = Math.min(MAX_POLL_WAIT_S, Math.max(0, Number.parseInt(req.query.wait, 10) || 0));
      let closed = false;
      res.on('close', () => {
        closed = true;
      });

      const deadline = Date.now() + wait * 1000;
      let claimed = [];
      let lastBeat = 0;

      for (;;) {
        if (Date.now() - lastBeat >= 10_000) {
          lastBeat = Date.now();
          await prisma.smsGatewayDevice.update({
            where: { id: req.smsDevice.id },
            data: { lastSeenAt: new Date() },
          });
        }
        claimed = await claimMessages(prisma, req.smsDevice, MAX_BATCH);
        if (claimed.length > 0 || closed || Date.now() >= deadline) break;
        await sleep(1000);
      }
      if (closed) return;

      res.json({
        ok: true,
        messages: claimed.map((m) => ({
          id: m.id,
          to: m.to,
          body: m.body,
          simSlot: m.simSlot ?? null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  const ALLOWED_FROM = {
    SENT: ['PROCESSING'],
    DELIVERED: ['PROCESSING', 'SENT'],
    FAILED: ['PROCESSING', 'SENT'],
  };

  router.post('/report', requireDevice, async (req, res, next) => {
    try {
      const { messageId, status, error } = req.body || {};
      if (!messageId || !ALLOWED_FROM[status]) {
        return res.status(400).json({ ok: false, error: 'Valid messageId and status (SENT|DELIVERED|FAILED) required' });
      }
      const now = new Date();
      const data = { status };
      if (status === 'SENT') data.sentAt = now;
      if (status === 'DELIVERED') data.deliveredAt = now;
      if (status === 'FAILED') data.error = error ? String(error).slice(0, 200) : 'Send failed';
      if (status !== 'FAILED') data.leaseUntil = null;

      const updated = await prisma.smsGatewayMessage.updateMany({
        where: { id: String(messageId), deviceId: req.smsDevice.id, status: { in: ALLOWED_FROM[status] } },
        data,
      });
      res.json({ ok: true, applied: updated.count === 1 });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function publicApiRouter(prisma) {
  const router = express.Router();

  const requireApiKey = async (req, res, next) => {
    try {
      const raw = bearerToken(req) || req.get('x-api-key');
      const parsed = parseApiKey(raw);
      if (!parsed) return res.status(401).json({ ok: false, error: 'Invalid API key' });
      const key = await prisma.smsGatewayApiKey.findUnique({ where: { prefix: parsed.prefix } });
      if (!key || key.revokedAt || !safeEqualHex(key.keyHash, sha256(parsed.raw))) {
        return res.status(401).json({ ok: false, error: 'Invalid API key' });
      }
      prisma.smsGatewayApiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
      req.smsApiKey = key;
      next();
    } catch (err) {
      next(err);
    }
  };

  router.post('/send', requireApiKey, async (req, res, next) => {
    try {
      const { to, message, body, simSlot, deviceId } = req.body || {};
      const created = await queueMessages(prisma, {
        ispId: req.smsApiKey.ispId,
        userId: req.smsApiKey.userId,
        apiKeyId: req.smsApiKey.id,
        to,
        body: message ?? body,
        simSlot: simSlot !== undefined && simSlot !== null ? Number(simSlot) : null,
        deviceId: deviceId || null,
      });
      res.status(201).json({ ok: true, count: created.length, messages: created });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
      next(err);
    }
  });

  router.get('/messages/:id', requireApiKey, async (req, res, next) => {
    try {
      const msg = await prisma.smsGatewayMessage.findFirst({
        where: { id: String(req.params.id), ispId: req.smsApiKey.ispId },
        include: { device: { select: { name: true } } },
      });
      if (!msg) return res.status(404).json({ ok: false, error: 'Message not found' });
      res.json({ ok: true, message: publicMessage(msg) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { adminRouter, deviceRouter, publicApiRouter };

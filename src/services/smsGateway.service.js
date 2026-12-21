const crypto = require('crypto');

const ONLINE_WINDOW_MS = 60_000;
const PAIRING_MINUTES = 10;
const MAX_DEVICES = 20;
const MAX_API_KEYS = 20;
const LEASE_MS = 3 * 60_000;
const MAX_ATTEMPTS = 3;
const MAX_POLL_WAIT_S = 20;
const MAX_BATCH = 5;
const MAX_BODY_LENGTH = 1600;
const MAX_RECIPIENTS_PER_REQUEST = 500;

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function generateApiKey() {
  const prefix = `ktxsms_${crypto.randomBytes(4).toString('hex')}`;
  const secret = crypto.randomBytes(24).toString('hex');
  const key = `${prefix}_${secret}`;
  return { key, prefix, keyHash: sha256(key) };
}

function parseApiKey(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^(ktxsms_[0-9a-f]{8})_([0-9a-f]{48})$/i.exec(raw.trim());
  return m ? { prefix: m[1].toLowerCase(), raw: raw.trim() } : null;
}

function normalizePhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const cleaned = s.replace(/[^\d+]/g, '');
  if (cleaned.length < 5 || cleaned.length > 20) return null;
  return cleaned;
}

function deviceView(d) {
  const lastSeen = d.lastSeenAt ? new Date(d.lastSeenAt) : null;
  return {
    id: d.id,
    ispId: d.ispId,
    name: d.name,
    model: d.model,
    androidVersion: d.androidVersion,
    lastSeenAt: d.lastSeenAt,
    online: Boolean(lastSeen && Date.now() - lastSeen.getTime() < ONLINE_WINDOW_MS),
    createdAt: d.createdAt,
    sims: (d.sims || []).map((s) => ({
      id: s.id,
      slot: s.slot,
      subscriptionId: s.subscriptionId,
      carrier: s.carrier,
      displayName: s.displayName,
      phoneNumber: s.phoneNumber,
    })),
  };
}

function publicMessage(m) {
  return {
    id: m.id,
    to: m.to,
    body: m.body,
    simSlot: m.simSlot ?? null,
    status: m.status,
    error: m.error ?? null,
    attempts: m.attempts,
    deviceId: m.deviceId ?? null,
    deviceName: m.device?.name ?? null,
    targetDeviceId: m.targetDeviceId ?? null,
    createdAt: m.createdAt,
    sentAt: m.sentAt,
    deliveredAt: m.deliveredAt,
  };
}

async function replaceSims(prisma, deviceId, sims = []) {
  const normalized = (Array.isArray(sims) ? sims : []).slice(0, 4).map((s) => ({
    id: crypto.randomUUID(),
    deviceId,
    slot: Number(s.slot) || 1,
    subscriptionId: Number(s.subscriptionId) || 0,
    carrier: s.carrier ? String(s.carrier).slice(0, 80) : null,
    displayName: s.displayName ? String(s.displayName).slice(0, 80) : null,
    phoneNumber: s.phoneNumber ? normalizePhone(s.phoneNumber) : null,
  }));

  await prisma.$transaction([
    prisma.smsGatewayDeviceSim.deleteMany({ where: { deviceId } }),
    ...(normalized.length
      ? [prisma.smsGatewayDeviceSim.createMany({ data: normalized, skipDuplicates: true })]
      : []),
  ]);
}

async function queueMessages(prisma, { ispId, userId = null, apiKeyId = null, to, body, simSlot = null, deviceId = null }) {
  const list = (Array.isArray(to) ? to : String(to || '').split(/[\s,;]+/))
    .map((x) => normalizePhone(x))
    .filter(Boolean)
    .slice(0, MAX_RECIPIENTS_PER_REQUEST);

  if (!list.length) {
    throw Object.assign(new Error('At least one valid recipient phone number is required'), { status: 400 });
  }
  const text = String(body || '').trim();
  if (!text || text.length > MAX_BODY_LENGTH) {
    throw Object.assign(new Error(`Message body must be 1-${MAX_BODY_LENGTH} characters`), { status: 400 });
  }

  const rows = list.map((phone) => ({
    id: crypto.randomUUID(),
    ispId: Number(ispId),
    userId: userId ? Number(userId) : null,
    apiKeyId: apiKeyId || null,
    targetDeviceId: deviceId || null,
    to: phone,
    body: text,
    simSlot: simSlot === 1 || simSlot === 2 ? simSlot : null,
    status: 'QUEUED',
  }));

  await prisma.smsGatewayMessage.createMany({ data: rows });
  return rows.map((r) => ({ id: r.id, to: r.to, status: r.status }));
}

async function claimMessages(prisma, device, limit = MAX_BATCH) {
  const now = new Date();
  await prisma.smsGatewayMessage.updateMany({
    where: {
      ispId: device.ispId,
      status: 'PROCESSING',
      leaseUntil: { lt: now },
      attempts: { gte: MAX_ATTEMPTS },
    },
    data: { status: 'FAILED', error: 'Device did not report delivery result' },
  });

  const candidates = await prisma.smsGatewayMessage.findMany({
    where: {
      ispId: device.ispId,
      attempts: { lt: MAX_ATTEMPTS },
      AND: [
        { OR: [{ status: 'QUEUED' }, { status: 'PROCESSING', leaseUntil: { lt: now } }] },
        { OR: [{ targetDeviceId: null }, { targetDeviceId: device.id }] },
      ],
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  const claimed = [];
  for (const c of candidates) {
    const updated = await prisma.smsGatewayMessage.updateMany({
      where: {
        id: c.id,
        OR: [{ status: 'QUEUED' }, { status: 'PROCESSING', leaseUntil: { lt: now } }],
      },
      data: {
        status: 'PROCESSING',
        deviceId: device.id,
        leaseUntil: new Date(Date.now() + LEASE_MS),
        attempts: { increment: 1 },
      },
    });
    if (updated.count === 1) claimed.push(c);
  }
  return claimed;
}

module.exports = {
  ONLINE_WINDOW_MS,
  PAIRING_MINUTES,
  MAX_DEVICES,
  MAX_API_KEYS,
  MAX_POLL_WAIT_S,
  MAX_BATCH,
  MAX_BODY_LENGTH,
  MAX_RECIPIENTS_PER_REQUEST,
  randomToken,
  sha256,
  safeEqualHex,
  generateApiKey,
  parseApiKey,
  normalizePhone,
  deviceView,
  publicMessage,
  replaceSims,
  queueMessages,
  claimMessages,
};

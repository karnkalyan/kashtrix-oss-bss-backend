const createRateLimit = require('../middlewares/rateLimit');

const IP_WHITELIST_CACHE = new Map();
const IP_WHITELIST_TTL_MS = 10 * 1000;

function ipv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const oct = Number(p);
    if (oct < 0 || oct > 255) return null;
    num = (num << 8) + oct;
  }
  return num >>> 0;
}

function isIpInCidrOrEntry(clientIp, entry) {
  const ip = String(clientIp || '').trim().replace(/^::ffff:/i, '');
  const rule = String(entry || '').trim().replace(/^::ffff:/i, '');
  if (!ip || !rule) return false;
  if (ip === rule) return true;

  if (rule.includes('*')) {
    const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(ip);
  }

  if (rule.includes('/')) {
    const [netIp, prefixStr] = rule.split('/');
    const prefix = parseInt(prefixStr, 10);
    const ipInt = ipv4ToInt(ip);
    const netInt = ipv4ToInt(netIp);
    if (ipInt !== null && netInt !== null && !isNaN(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (ipInt & mask) === (netInt & mask);
    }
  }
  return false;
}

function isIpAllowedByWhitelist(clientIp, whitelistRaw) {
  const entries = String(whitelistRaw || '')
    .split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return false;
  return entries.some(entry => isIpInCidrOrEntry(clientIp, entry));
}

async function getIpWhitelistPolicy(prisma, ispId) {
  if (!ispId) return { enabled: false, whitelist: '' };
  const key = String(ispId);
  const cached = IP_WHITELIST_CACHE.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.value;

  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: { in: ['loginIpWhitelistEnabled', 'loginIpWhitelist'] }
    }
  }).catch(() => []);
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const value = {
    enabled: String(map.loginIpWhitelistEnabled || 'false').toLowerCase() === 'true',
    whitelist: String(map.loginIpWhitelist || '')
  };
  IP_WHITELIST_CACHE.set(key, { value, expiresAt: Date.now() + IP_WHITELIST_TTL_MS });
  return value;
}

function invalidateIpWhitelistCache(ispId) {
  if (ispId) IP_WHITELIST_CACHE.delete(String(ispId));
  else IP_WHITELIST_CACHE.clear();
}

async function checkIspIpWhitelist(prisma, ispId, req) {
  const clientIp = createRateLimit.getClientIp(req);
  const policy = await getIpWhitelistPolicy(prisma, ispId);
  if (!policy.enabled) return { allowed: true, clientIp };
  const allowed = isIpAllowedByWhitelist(clientIp, policy.whitelist);
  return { allowed, clientIp, whitelist: policy.whitelist };
}

module.exports = {
  getClientIp: createRateLimit.getClientIp,
  isIpInCidrOrEntry,
  isIpAllowedByWhitelist,
  getIpWhitelistPolicy,
  invalidateIpWhitelistCache,
  checkIspIpWhitelist
};

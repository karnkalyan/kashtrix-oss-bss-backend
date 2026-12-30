const crypto = require('crypto');
const net = require('net');
const { getOntProxyConfig } = require('../config/ontProxy.config');

// Short-lived, single-use launch tickets kept in memory.
const LAUNCH_TICKETS = new Map();
const MAX_TICKETS = 5000;

// Internal cookies that must NEVER be forwarded to upstream ONTs.
const INTERNAL_COOKIE_NAMES = new Set([
  '__kx_ont_auth',
  'access_token',
  'refresh_token',
  'impersonator_token',
  '__session'
]);

function normalizeIpv4(raw) {
  let value = String(raw || '').trim();
  if (!value) return null;
  // Strip brackets and IPv4-mapped IPv6 prefix
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  if (/^::ffff:/i.test(value)) {
    value = value.slice(7);
  }
  if (net.isIP(value) !== 4) return null;
  return value;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + (parts[3] >>> 0)) >>> 0;
}

function parseIpv4Cidr(cidr) {
  const raw = String(cidr || '').trim();
  const [ipPart, prefixPart] = raw.split('/');
  const ip = normalizeIpv4(ipPart);
  if (!ip) return null;
  const prefix = prefixPart === undefined ? 32 : Number.parseInt(prefixPart, 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return {
    cidr: `${ip}/${prefix}`,
    network: (ipInt & mask) >>> 0,
    mask,
    prefix
  };
}

function isIpInCidr(ip, parsedCidr) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null || !parsedCidr) return false;
  return ((ipInt & parsedCidr.mask) >>> 0) === parsedCidr.network;
}

/**
 * Strictly validates that targetHost is an IPv4 address inside allowed private/management/CGNAT CIDRs.
 * Explicitly blocks loopback (127.0.0.0/8), link-local (169.254.0.0/16), unspecified (0.0.0.0), multicast, and hostnames.
 */
function validateTargetIpAllowed(rawHost, allowedCidrs = null) {
  const ip = normalizeIpv4(rawHost);
  if (!ip) {
    return {
      allowed: false,
      ip: null,
      reason: `Target host "${String(rawHost || '').slice(0, 80)}" is not a valid IPv4 address.`
    };
  }

  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) {
    return { allowed: false, ip: null, reason: 'Invalid IPv4 address.' };
  }

  // Always block loopback, unspecified, link-local, multicast, and reserved broadcast
  const alwaysBlocked = [
    '0.0.0.0/8',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '224.0.0.0/4',
    '240.0.0.0/4'
  ].map(parseIpv4Cidr);

  for (const blocked of alwaysBlocked) {
    if (blocked && isIpInCidr(ip, blocked)) {
      return {
        allowed: false,
        ip,
        reason: `Target IP ${ip} is in a blocked range (${blocked.cidr}).`
      };
    }
  }

  const cidrs = Array.isArray(allowedCidrs) && allowedCidrs.length > 0
    ? allowedCidrs
    : getOntProxyConfig().allowedCidrs;

  const parsedAllowed = cidrs.map(parseIpv4Cidr).filter(Boolean);
  const matched = parsedAllowed.find((entry) => isIpInCidr(ip, entry));

  if (!matched) {
    return {
      allowed: false,
      ip,
      reason: `Target IP ${ip} is outside allowed management/CGNAT CIDRs (${cidrs.join(', ')}).`
    };
  }

  return {
    allowed: true,
    ip,
    matchedCidr: matched.cidr,
    reason: null
  };
}

/**
 * Validates that a proxy server IP configured for TR-069 ACL restriction is a specific, valid IPv4 (never 0.0.0.0/0).
 */
function validateAclProxyIp(rawIp) {
  const cleaned = String(rawIp || '').trim().split('/')[0];
  const ip = normalizeIpv4(cleaned);
  if (!ip) {
    return { valid: false, ip: null, reason: 'Proxy server IP is not a valid IPv4 address.' };
  }
  if (ip === '0.0.0.0' || ip === '255.255.255.255') {
    return { valid: false, ip: null, reason: 'Wildcard ACL IP (0.0.0.0) is forbidden.' };
  }
  if (isIpInCidr(ip, parseIpv4Cidr('127.0.0.0/8'))) {
    return { valid: false, ip: null, reason: 'Loopback IP cannot be used for ONT TR-069 ACL.' };
  }
  return { valid: true, ip, reason: null };
}

function pruneExpiredTickets() {
  const now = Date.now();
  for (const [ticket, entry] of LAUNCH_TICKETS.entries()) {
    if (!entry || now >= entry.expiresAt) {
      LAUNCH_TICKETS.delete(ticket);
    }
  }
  if (LAUNCH_TICKETS.size > MAX_TICKETS) {
    const excess = LAUNCH_TICKETS.size - MAX_TICKETS;
    let removed = 0;
    for (const key of LAUNCH_TICKETS.keys()) {
      LAUNCH_TICKETS.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

/**
 * Issues a short-lived, single-use launch ticket bound to user + ISP + nodeId + ontId.
 */
function issueLaunchTicket({ userId, ispId, role, isPlatformSuperAdmin = false, nodeId, ontId, ttlMs = null }) {
  pruneExpiredTickets();
  const cfg = getOntProxyConfig();
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + (Number(ttlMs) > 0 ? Number(ttlMs) : cfg.ticketTtlMs);

  LAUNCH_TICKETS.set(ticket, {
    userId: Number(userId),
    ispId: Number(ispId),
    role: role || null,
    isPlatformSuperAdmin: Boolean(isPlatformSuperAdmin),
    nodeId: String(nodeId),
    ontId: String(ontId),
    expiresAt,
    createdAt: Date.now()
  });

  return {
    ticket,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

/**
 * Atomically consumes a single-use launch ticket and verifies nodeId/ontId binding.
 */
function consumeLaunchTicket(ticket, nodeId, ontId) {
  pruneExpiredTickets();
  const key = String(ticket || '').trim();
  if (!key) return null;
  const entry = LAUNCH_TICKETS.get(key);
  if (!entry) return null;

  // Single-use: delete immediately on lookup regardless of match result
  LAUNCH_TICKETS.delete(key);

  if (Date.now() >= entry.expiresAt) return null;
  if (String(entry.nodeId) !== String(nodeId) || String(entry.ontId) !== String(ontId)) {
    return null;
  }

  return entry;
}

function getSigningSecret() {
  const cfg = getOntProxyConfig();
  if (!cfg.cookieSecret) {
    throw new Error('ONT_PROXY_COOKIE_SECRET or ACCESS_SECRET must be configured.');
  }
  return cfg.cookieSecret;
}

function signScopeSession({ userId, ispId, isPlatformSuperAdmin = false, nodeId, ontId, ttlMs = null }) {
  const cfg = getOntProxyConfig();
  const secret = getSigningSecret();
  const exp = Date.now() + (Number(ttlMs) > 0 ? Number(ttlMs) : cfg.sessionTtlMs);
  const payload = {
    u: Number(userId),
    i: Number(ispId),
    s: Boolean(isPlatformSuperAdmin) ? 1 : 0,
    n: String(nodeId),
    o: String(ontId),
    e: exp
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return {
    token: `${encoded}.${sig}`,
    expiresAt: exp,
    maxAgeMs: Math.max(1000, exp - Date.now())
  };
}

function verifyScopeSession(token, nodeId, ontId) {
  const raw = String(token || '').trim();
  if (!raw || !raw.includes('.')) return null;

  const [encoded, providedSig] = raw.split('.');
  if (!encoded || !providedSig) return null;

  let secret;
  try {
    secret = getSigningSecret();
  } catch {
    return null;
  }

  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload.e !== 'number' || Date.now() >= payload.e) {
      return null;
    }
    if (String(payload.n) !== String(nodeId) || String(payload.o) !== String(ontId)) {
      return null;
    }
    return {
      userId: Number(payload.u),
      ispId: Number(payload.i),
      isPlatformSuperAdmin: Boolean(payload.s),
      nodeId: String(payload.n),
      ontId: String(payload.o),
      expiresAt: payload.e
    };
  } catch {
    return null;
  }
}

/**
 * Strips internal proxy/CMS cookies from the Cookie header before forwarding to an upstream ONT.
 */
function stripInternalCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  const cfg = getOntProxyConfig();
  const kept = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const name = eqIdx >= 0 ? trimmed.slice(0, eqIdx).trim() : trimmed;
    if (name === cfg.authCookieName || INTERNAL_COOKIE_NAMES.has(name)) continue;
    kept.push(trimmed);
  }
  return kept.join('; ');
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  if (Array.isArray(fwd) && fwd[0]) {
    return String(fwd[0]).trim();
  }
  return req.ip || req.socket?.remoteAddress || '';
}

function isClientHttps(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  return Boolean(req.secure);
}

function sanitizeIdSegment(raw) {
  const val = String(raw || '').trim();
  // Safe URL path segment: alphanumeric, dash, underscore, dot, colon (no slashes or traversal)
  if (!val || val.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(val) || val === '.' || val === '..') {
    return null;
  }
  return val;
}

module.exports = {
  normalizeIpv4,
  parseIpv4Cidr,
  isIpInCidr,
  validateTargetIpAllowed,
  validateAclProxyIp,
  issueLaunchTicket,
  consumeLaunchTicket,
  signScopeSession,
  verifyScopeSession,
  stripInternalCookies,
  getClientIp,
  isClientHttps,
  sanitizeIdSegment
};

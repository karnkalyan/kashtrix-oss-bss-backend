const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');

const PAYMENT_GATEWAY_JWT_SECRET =
  process.env.PAYMENT_GATEWAY_JWT_SECRET ||
  process.env.EXTERNAL_PAYMENT_JWT_SECRET ||
  'KisanNet@PAYMENTGATEWAY2026AUTH';

const RESERVED_GATEWAY_SLUGS = new Set([
  'access-token',
  'token',
  'login',
  'inquiry',
  'initiate',
  'confirm',
  'payment',
  'recharge',
  'renew',
  'validate',
  'status',
  'credential',
  'credentials',
  'transactions',
  'postman'
]);

function normalizeGatewaySlug(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '')
    .slice(0, 80);
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    return String(xff).split(',')[0].trim().replace(/^::ffff:/, '');
  }
  return String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function isIpAllowed(allowedIpsStr, clientIp) {
  if (!allowedIpsStr || !String(allowedIpsStr).trim()) return true;
  const list = String(allowedIpsStr)
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return true;
  if (list.includes('*') || list.includes('0.0.0.0/0')) return true;
  return list.includes(clientIp);
}

function checkGatewaySlugMatch(req, credential) {
  if (!req.params?.gateway) return { ok: true };
  const requestedSlug = normalizeGatewaySlug(req.params.gateway);
  const credentialSlug = normalizeGatewaySlug(credential.gatewaySlug || credential.gatewayName || 'external');
  if (!requestedSlug || requestedSlug !== credentialSlug) {
    return {
      ok: false,
      requestedSlug,
      credentialSlug
    };
  }
  return { ok: true };
}

/**
 * Multi-credential External Payment Gateway Authentication Middleware.
 *
 * Supports:
 * 1. Bearer JWT issued by POST /api/paymentgateway/:gateway/access-token (or /api/paymentgateway/access-token)
 * 2. Basic Auth (username:password) fallback
 *
 * Automatically resolves `req.ispId` from the authenticated credential record!
 * Validates `:gateway` URL param against `credential.gatewaySlug` when present.
 * Re-validates credential active/banned status on EVERY request so banning or
 * deleting a credential immediately revokes access even for unexpired tokens.
 */
async function paymentGatewayAuth(req, res, next) {
  try {
    const prisma = req.prisma;
    await ensureFinanceSchemaOnce(prisma);

    const authHeader = req.headers.authorization || '';
    const clientIp = getClientIp(req);

    // 1. Bearer Token Auth
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7).trim();
      if (!token) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1004',
          response_message: 'UNAUTHORIZED',
          error: 'Bearer access token is required'
        });
      }

      let decoded;
      try {
        decoded = jwt.verify(token, PAYMENT_GATEWAY_JWT_SECRET);
      } catch (err) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'INVALID_TOKEN',
          error: `Invalid or expired access token: ${err.message}`
        });
      }

      if (decoded.service !== 'PAYMENT_GATEWAY' || decoded.type !== 'access') {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'INVALID_TOKEN',
          error: 'Invalid token type for payment gateway'
        });
      }

      const tokenRows = await prisma.$queryRawUnsafe(
        'SELECT "id", "credentialId", "ispId", "expiresAt", "isRevoked" FROM "payment_gateway_tokens" WHERE "token" = $1 LIMIT 1',
        token
      );
      const tokenRecord = tokenRows?.[0];
      if (!tokenRecord || Boolean(tokenRecord.isRevoked)) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1006',
          response_message: 'TOKEN_REVOKED',
          error: 'Access token has been revoked'
        });
      }
      if (new Date(tokenRecord.expiresAt) < new Date()) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1005',
          response_message: 'TOKEN_EXPIRED',
          error: 'Access token has expired'
        });
      }

      const credRows = await prisma.$queryRawUnsafe(
        'SELECT * FROM "payment_gateway_credentials" WHERE "id" = $1 LIMIT 1',
        Number(tokenRecord.credentialId)
      );
      const credential = credRows?.[0];
      if (!credential) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'CREDENTIAL_NOT_FOUND',
          error: 'Gateway credential no longer exists'
        });
      }

      const slugCheck = checkGatewaySlugMatch(req, credential);
      if (!slugCheck.ok) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1008',
          response_message: 'GATEWAY_MISMATCH',
          error: `Credential "${credential.username}" is assigned to gateway "${slugCheck.credentialSlug}", not "${slugCheck.requestedSlug}".`
        });
      }

      if (Boolean(credential.isBanned)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1002',
          response_message: 'CREDENTIAL_BANNED',
          error: credential.banReason
            ? `Gateway credential is banned: ${credential.banReason}`
            : 'Gateway credential is banned'
        });
      }

      if (!Boolean(credential.isActive)) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1003',
          response_message: 'CREDENTIAL_DISABLED',
          error: 'Gateway credential is disabled'
        });
      }

      if (!isIpAllowed(credential.allowedIps, clientIp)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1007',
          response_message: 'IP_NOT_ALLOWED',
          error: `Request IP (${clientIp}) is not allowed for this gateway credential`
        });
      }

      req.ispId = Number(credential.ispId);
      req.gatewayCredential = {
        id: Number(credential.id),
        ispId: Number(credential.ispId),
        gatewaySlug: normalizeGatewaySlug(credential.gatewaySlug || credential.gatewayName || 'external'),
        gatewayName: credential.gatewayName,
        paymentMode: credential.paymentMode || 'EXTERNAL',
        username: credential.username
      };
      req.externalPaymentConfig = {
        ispId: Number(credential.ispId),
        username: credential.username,
        defaultPaymentMode: credential.paymentMode || 'EXTERNAL',
        isActive: true
      };

      prisma
        .$executeRawUnsafe(
          'UPDATE "payment_gateway_credentials" SET "lastUsedAt" = NOW() WHERE "id" = $1',
          Number(credential.id)
        )
        .catch(() => {});

      return next();
    }

    // 2. Basic Auth Fallback (username:password)
    if (authHeader.startsWith('Basic ')) {
      let decodedBasic = '';
      try {
        decodedBasic = Buffer.from(authHeader.substring(6).trim(), 'base64').toString('utf8');
      } catch {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1004',
          response_message: 'INVALID_AUTH',
          error: 'Invalid Basic auth header'
        });
      }
      const colonIdx = decodedBasic.indexOf(':');
      if (colonIdx <= 0) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1004',
          response_message: 'INVALID_AUTH',
          error: 'Invalid Basic credentials format'
        });
      }
      const username = decodedBasic.slice(0, colonIdx).trim();
      const password = decodedBasic.slice(colonIdx + 1);

      const credRows = await prisma.$queryRawUnsafe(
        'SELECT * FROM "payment_gateway_credentials" WHERE "username" = $1 LIMIT 1',
        username
      );
      const credential = credRows?.[0];
      if (!credential) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'INVALID_CREDENTIALS',
          error: 'Invalid username or password'
        });
      }

      const slugCheck = checkGatewaySlugMatch(req, credential);
      if (!slugCheck.ok) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1008',
          response_message: 'GATEWAY_MISMATCH',
          error: `Credential "${credential.username}" is assigned to gateway "${slugCheck.credentialSlug}", not "${slugCheck.requestedSlug}".`
        });
      }

      if (Boolean(credential.isBanned)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1002',
          response_message: 'CREDENTIAL_BANNED',
          error: credential.banReason
            ? `Gateway credential is banned: ${credential.banReason}`
            : 'Gateway credential is banned'
        });
      }

      if (!Boolean(credential.isActive)) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1003',
          response_message: 'CREDENTIAL_DISABLED',
          error: 'Gateway credential is disabled'
        });
      }

      const validPass = await bcrypt.compare(password, credential.passwordHash);
      if (!validPass) {
        return res.status(401).json({
          response_code: 1,
          error_code: 'PG_1001',
          response_message: 'INVALID_CREDENTIALS',
          error: 'Invalid username or password'
        });
      }

      if (!isIpAllowed(credential.allowedIps, clientIp)) {
        return res.status(403).json({
          response_code: 1,
          error_code: 'PG_1007',
          response_message: 'IP_NOT_ALLOWED',
          error: `Request IP (${clientIp}) is not allowed for this gateway credential`
        });
      }

      req.ispId = Number(credential.ispId);
      req.gatewayCredential = {
        id: Number(credential.id),
        ispId: Number(credential.ispId),
        gatewaySlug: normalizeGatewaySlug(credential.gatewaySlug || credential.gatewayName || 'external'),
        gatewayName: credential.gatewayName,
        paymentMode: credential.paymentMode || 'EXTERNAL',
        username: credential.username
      };
      req.externalPaymentConfig = {
        ispId: Number(credential.ispId),
        username: credential.username,
        defaultPaymentMode: credential.paymentMode || 'EXTERNAL',
        isActive: true
      };

      prisma
        .$executeRawUnsafe(
          'UPDATE "payment_gateway_credentials" SET "lastUsedAt" = NOW() WHERE "id" = $1',
          Number(credential.id)
        )
        .catch(() => {});

      return next();
    }

    return res.status(401).json({
      response_code: 1,
      error_code: 'PG_1004',
      response_message: 'UNAUTHORIZED',
      error: 'Authorization header required (Bearer token from /api/paymentgateway/:gateway/access-token or Basic Auth)'
    });
  } catch (err) {
    console.error('[paymentGatewayAuth] Error:', err);
    return res.status(500).json({
      response_code: 1,
      error_code: 'PG_5000',
      response_message: 'AUTH_ERROR',
      error: 'Authentication failed'
    });
  }
}

module.exports = {
  paymentGatewayAuth,
  PAYMENT_GATEWAY_JWT_SECRET,
  RESERVED_GATEWAY_SLUGS,
  normalizeGatewaySlug,
  checkGatewaySlugMatch,
  getClientIp,
  isIpAllowed
};

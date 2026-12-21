const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const OAUTH_JWT_SECRET = process.env.JWT_SECRET || process.env.ACCESS_TOKEN_SECRET || 'kashtrix-oauth-secret-change-me';

let oauthTablesEnsured = false;
async function ensureOAuthTables(prisma) {
  if (oauthTablesEnsured) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id SERIAL PRIMARY KEY,
      client_id VARCHAR(64) UNIQUE NOT NULL,
      client_secret_hash VARCHAR(128) NOT NULL,
      name VARCHAR(120) NOT NULL,
      description TEXT,
      redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb,
      scopes JSONB NOT NULL DEFAULT '["openid","profile","email"]'::jsonb,
      isp_id INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code VARCHAR(128) PRIMARY KEY,
      client_id VARCHAR(64) NOT NULL,
      user_id INTEGER NOT NULL,
      isp_id INTEGER NOT NULL DEFAULT 1,
      redirect_uri TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'openid profile email',
      code_challenge TEXT,
      code_challenge_method VARCHAR(16),
      expires_at TIMESTAMP NOT NULL,
      used BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  oauthTablesEnsured = true;
}

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function buildDiscoveryDoc(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3200';
  const issuer = `${proto}://${host}`;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    userinfo_endpoint: `${issuer}/oauth/userinfo`,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['HS256'],
    scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    code_challenge_methods_supported: ['S256', 'plain'],
  };
}

module.exports = (prisma) => {
  const router = express.Router();
  const isAuthenticated = require('../middlewares/isAuthenticated')(prisma);

  // Discovery
  router.get('/.well-known/openid-configuration', (req, res) => {
    res.json(buildDiscoveryDoc(req));
  });

  // Manage OAuth Clients (for admins)
  router.get('/clients', isAuthenticated, async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const rows = await prisma.$queryRawUnsafe(
        `SELECT id, client_id, name, description, redirect_uris, scopes, is_active, created_at
         FROM oauth_clients WHERE isp_id = $1 ORDER BY id DESC`,
        ispId
      );
      res.json({ success: true, data: rows });
    } catch (e) { next(e); }
  });

  router.post('/clients', isAuthenticated, async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const userId = Number(req.user?.id || 0) || null;
      const name = String(req.body?.name || '').trim();
      const description = req.body?.description ? String(req.body.description).trim() : null;
      const rawRedirects = Array.isArray(req.body?.redirectUris)
        ? req.body.redirectUris
        : String(req.body?.redirectUris || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      const scopes = Array.isArray(req.body?.scopes) && req.body.scopes.length
        ? req.body.scopes
        : ['openid', 'profile', 'email'];

      if (!name) return res.status(400).json({ error: 'Application name is required' });
      if (!rawRedirects.length) return res.status(400).json({ error: 'At least one redirect URI is required' });

      const clientId = `ktx_${crypto.randomBytes(12).toString('hex')}`;
      const clientSecret = `ktx_sec_${crypto.randomBytes(24).toString('hex')}`;
      const secretHash = sha256Hex(clientSecret);

      const inserted = await prisma.$queryRawUnsafe(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, name, description, redirect_uris, scopes, isp_id, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
         RETURNING id, client_id, name, description, redirect_uris, scopes, is_active, created_at`,
        clientId, secretHash, name, description, JSON.stringify(rawRedirects), JSON.stringify(scopes), ispId, userId
      );

      res.status(201).json({
        success: true,
        data: { ...inserted[0], clientSecret },
        message: 'OAuth application created. Copy the Client Secret now — it will not be shown again.'
      });
    } catch (e) { next(e); }
  });

  router.delete('/clients/:id', isAuthenticated, async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      const ispId = Number(req.ispId || req.user?.ispId || 1);
      const id = Number(req.params.id);
      await prisma.$executeRawUnsafe(`DELETE FROM oauth_clients WHERE id = $1 AND isp_id = $2`, id, ispId);
      res.json({ success: true, message: 'OAuth application deleted' });
    } catch (e) { next(e); }
  });

  // Public metadata for consent screen
  router.get('/client-info', async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      const clientId = String(req.query.client_id || '').trim();
      const redirectUri = String(req.query.redirect_uri || '').trim();
      if (!clientId) return res.status(400).json({ error: 'client_id is required' });
      const rows = await prisma.$queryRawUnsafe(
        `SELECT client_id, name, description, redirect_uris, scopes, is_active FROM oauth_clients WHERE client_id = $1 LIMIT 1`,
        clientId
      );
      const client = rows?.[0];
      if (!client || !client.is_active) return res.status(404).json({ error: 'Unknown or inactive OAuth client' });
      const allowed = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
      if (redirectUri && !allowed.includes(redirectUri)) {
        return res.status(400).json({ error: 'Invalid redirect_uri for this OAuth client' });
      }
      res.json({ success: true, data: { clientId: client.client_id, name: client.name, description: client.description, scopes: client.scopes, redirectUris: allowed } });
    } catch (e) { next(e); }
  });

  // Browser redirect helper if hit directly on backend /oauth/authorize
  router.get('/authorize', (req, res) => {
    const frontendOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:3000';
    const qs = new URLSearchParams(req.query).toString();
    res.redirect(`${frontendOrigin}/oauth/authorize${qs ? `?${qs}` : ''}`);
  });

  // Consent approval endpoint
  router.post('/authorize', isAuthenticated, async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      const { client_id, redirect_uri, scope, state, code_challenge, code_challenge_method, approve } = req.body || {};
      const clientId = String(client_id || '').trim();
      const redirectUri = String(redirect_uri || '').trim();
      if (!clientId || !redirectUri) return res.status(400).json({ error: 'client_id and redirect_uri are required' });

      const rows = await prisma.$queryRawUnsafe(
        `SELECT client_id, redirect_uris, isp_id, is_active FROM oauth_clients WHERE client_id = $1 LIMIT 1`,
        clientId
      );
      const client = rows?.[0];
      if (!client || !client.is_active) return res.status(404).json({ error: 'Unknown or inactive OAuth client' });
      const allowed = Array.isArray(client.redirect_uris) ? client.redirect_uris : [];
      if (!allowed.includes(redirectUri)) return res.status(400).json({ error: 'redirect_uri mismatch' });

      const target = new URL(redirectUri);
      if (approve === false) {
        target.searchParams.set('error', 'access_denied');
        if (state) target.searchParams.set('state', String(state));
        return res.json({ success: true, redirectTo: target.toString() });
      }

      const code = `ktx_code_${crypto.randomBytes(24).toString('hex')}`;
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      await prisma.$executeRawUnsafe(
        `INSERT INTO oauth_codes (code, client_id, user_id, isp_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        code,
        clientId,
        Number(req.user.id),
        Number(req.ispId || req.user?.ispId || client.isp_id || 1),
        redirectUri,
        String(scope || 'openid profile email'),
        code_challenge ? String(code_challenge) : null,
        code_challenge_method ? String(code_challenge_method) : null,
        expiresAt
      );

      target.searchParams.set('code', code);
      if (state) target.searchParams.set('state', String(state));
      return res.json({ success: true, code, redirectTo: target.toString() });
    } catch (e) { next(e); }
  });

  // Token Exchange Endpoint
  router.post('/token', async (req, res, next) => {
    try {
      await ensureOAuthTables(prisma);
      let { grant_type, code, redirect_uri, client_id, client_secret, code_verifier, refresh_token } = req.body || {};

      // Support HTTP Basic Auth for client_id:client_secret
      const authHeader = String(req.headers.authorization || '');
      if (authHeader.startsWith('Basic ')) {
        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx > 0) {
          client_id = client_id || decoded.slice(0, idx);
          client_secret = client_secret || decoded.slice(idx + 1);
        }
      }

      if (grant_type === 'refresh_token') {
        if (!refresh_token) return res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token is required' });
        let decoded;
        try {
          decoded = jwt.verify(String(refresh_token), OAUTH_JWT_SECRET);
        } catch {
          return res.status(401).json({ error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' });
        }
        if (decoded?.typ !== 'oauth_refresh') return res.status(401).json({ error: 'invalid_grant' });
        const accessToken = jwt.sign(
          { sub: decoded.sub, ispId: decoded.ispId, clientId: decoded.clientId, scope: decoded.scope, typ: 'oauth_access' },
          OAUTH_JWT_SECRET,
          { expiresIn: '1h' }
        );
        return res.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: decoded.scope });
      }

      if (grant_type !== 'authorization_code') {
        return res.status(400).json({ error: 'unsupported_grant_type' });
      }
      if (!code || !client_id) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'code and client_id are required' });
      }

      const codeRows = await prisma.$queryRawUnsafe(`SELECT * FROM oauth_codes WHERE code = $1 LIMIT 1`, String(code));
      const codeRow = codeRows?.[0];
      if (!codeRow || codeRow.used || new Date(codeRow.expires_at).getTime() < Date.now()) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' });
      }
      if (codeRow.client_id !== String(client_id)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch' });
      }
      if (redirect_uri && codeRow.redirect_uri !== String(redirect_uri)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }

      const clientRows = await prisma.$queryRawUnsafe(`SELECT * FROM oauth_clients WHERE client_id = $1 LIMIT 1`, String(client_id));
      const client = clientRows?.[0];
      if (!client || !client.is_active) return res.status(401).json({ error: 'invalid_client' });

      // Validate either PKCE code_verifier or client_secret
      if (codeRow.code_challenge) {
        if (!code_verifier) return res.status(400).json({ error: 'invalid_grant', error_description: 'code_verifier is required' });
        const expected = codeRow.code_challenge_method === 'S256'
          ? base64Url(crypto.createHash('sha256').update(String(code_verifier)).digest())
          : String(code_verifier);
        if (expected !== codeRow.code_challenge) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
        }
      } else {
        if (!client_secret || sha256Hex(client_secret) !== client.client_secret_hash) {
          return res.status(401).json({ error: 'invalid_client', error_description: 'Invalid client_secret' });
        }
      }

      await prisma.$executeRawUnsafe(`UPDATE oauth_codes SET used = TRUE WHERE code = $1`, String(code));

      const user = await prisma.user.findUnique({
        where: { id: Number(codeRow.user_id) },
        select: { id: true, name: true, email: true, profilePicture: true, ispId: true, branchId: true, role: { select: { name: true } } }
      });
      if (!user) return res.status(400).json({ error: 'invalid_grant', error_description: 'User not found' });

      const payload = {
        sub: String(user.id),
        name: user.name,
        email: user.email,
        role: user.role?.name || 'User',
        ispId: user.ispId || codeRow.isp_id,
        branchId: user.branchId || null,
        clientId: client.client_id,
        scope: codeRow.scope,
      };
      const accessToken = jwt.sign({ ...payload, typ: 'oauth_access' }, OAUTH_JWT_SECRET, { expiresIn: '1h' });
      const idToken = jwt.sign({ ...payload, aud: client.client_id }, OAUTH_JWT_SECRET, { expiresIn: '1h' });
      const refreshToken = jwt.sign({ sub: payload.sub, ispId: payload.ispId, clientId: client.client_id, scope: codeRow.scope, typ: 'oauth_refresh' }, OAUTH_JWT_SECRET, { expiresIn: '30d' });

      return res.json({
        access_token: accessToken,
        id_token: idToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: codeRow.scope,
      });
    } catch (e) { next(e); }
  });

  // OIDC UserInfo Endpoint
  router.get('/userinfo', async (req, res, next) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) return res.status(401).json({ error: 'invalid_token' });

      let decoded;
      try {
        decoded = jwt.verify(token, OAUTH_JWT_SECRET);
      } catch {
        return res.status(401).json({ error: 'invalid_token' });
      }

      const user = await prisma.user.findUnique({
        where: { id: Number(decoded.sub) },
        select: { id: true, name: true, email: true, profilePicture: true, ispId: true, branchId: true, yeastarExt: true, role: { select: { name: true } }, branch: { select: { id: true, name: true } } }
      });
      if (!user) return res.status(404).json({ error: 'user_not_found' });

      return res.json({
        sub: String(user.id),
        id: user.id,
        name: user.name,
        email: user.email,
        picture: user.profilePicture || null,
        role: user.role?.name || 'User',
        ispId: user.ispId,
        branchId: user.branchId,
        branch: user.branch || null,
        extension: user.yeastarExt || null,
      });
    } catch (e) { next(e); }
  });

  return router;
};

module.exports.buildDiscoveryDoc = buildDiscoveryDoc;

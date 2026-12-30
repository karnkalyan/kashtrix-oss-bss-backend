const os = require('os');

const DEFAULT_ALLOWED_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10'
];

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'enabled'].includes(String(value).trim().toLowerCase());
}

function parseIntClamped(value, fallback, min, max) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function parseCidrs(raw) {
  const list = String(raw || '')
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [...DEFAULT_ALLOWED_CIDRS];
}

function detectLocalPrivateIp() {
  try {
    const interfaces = os.networkInterfaces();
    const candidates = [];
    for (const entries of Object.values(interfaces)) {
      for (const info of entries || []) {
        if (info.family !== 'IPv4' || info.internal) continue;
        if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(info.address)) {
          candidates.push(info.address);
        }
      }
    }
    return candidates[0] || '';
  } catch {
    return '';
  }
}

function getOntProxyConfig() {
  const mode = String(process.env.ONT_PROXY_MODE || 'subpath').trim().toLowerCase() === 'subdomain'
    ? 'subdomain'
    : 'subpath';

  const rawBasePath = String(process.env.ONT_PROXY_BASE_PATH || '/router-proxy').trim();
  const basePath = `/${rawBasePath.replace(/^\/+|\/+$/g, '')}`;

  const cookieSecret =
    process.env.ONT_PROXY_COOKIE_SECRET ||
    process.env.ACCESS_SECRET ||
    '';

  const configuredServerIp = String(process.env.ONT_PROXY_SERVER_IP || '').trim();
  const proxyServerIp = configuredServerIp || detectLocalPrivateIp();

  return {
    mode,
    basePath,
    subdomainBase: String(process.env.ONT_PROXY_SUBDOMAIN_BASE || '').trim().toLowerCase().replace(/^\.+|\.+$/g, ''),
    publicBaseUrl: String(process.env.ONT_PROXY_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    allowedCidrs: parseCidrs(process.env.ONT_PROXY_ALLOWED_CIDRS),
    targetTimeoutMs: parseIntClamped(process.env.ONT_PROXY_TARGET_TIMEOUT_MS, 10000, 2000, 60000),
    cacheTtlMs: parseIntClamped(process.env.ONT_PROXY_CACHE_TTL_MS, 30000, 5000, 300000),
    ticketTtlMs: parseIntClamped(process.env.ONT_PROXY_TICKET_TTL_MS, 60000, 10000, 300000),
    sessionTtlMs: parseIntClamped(process.env.ONT_PROXY_SESSION_TTL_MS, 3600000, 60000, 86400000),
    allowIframe: parseBool(process.env.ONT_PROXY_ALLOW_IFRAME, false),
    verifyTls: parseBool(process.env.ONT_PROXY_VERIFY_TLS, false),
    tr069AutoWrite: parseBool(process.env.ONT_PROXY_TR069_AUTO_WRITE, false),
    tr069AutoDisableMs: parseIntClamped(process.env.ONT_PROXY_TR069_AUTO_DISABLE_MS, 1800000, 0, 86400000),
    proxyServerIp,
    cookieSecret,
    authCookieName: '__kx_ont_auth',
    maxResponseBytes: parseIntClamped(process.env.ONT_PROXY_MAX_REWRITE_BYTES, 8 * 1024 * 1024, 256 * 1024, 32 * 1024 * 1024)
  };
}

module.exports = {
  DEFAULT_ALLOWED_CIDRS,
  getOntProxyConfig
};

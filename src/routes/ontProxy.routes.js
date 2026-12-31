const express = require('express');
const http = require('http');
const https = require('https');
const cookieParser = require('cookie-parser');

const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { getOntProxyConfig } = require('../config/ontProxy.config');
const {
  validateTargetIpAllowed,
  issueLaunchTicket,
  consumeLaunchTicket,
  signScopeSession,
  verifyScopeSession,
  stripInternalCookies,
  getClientIp,
  isClientHttps,
  sanitizeIdSegment
} = require('../services/ont-proxy-security.service');
const {
  resolveOntTarget,
  invalidateTargetCache,
  withTimeout
} = require('../services/ont-proxy-resolver.service');
const {
  buildProxyRouteContext,
  parseSubdomainTarget,
  rewriteLocationHeader,
  rewriteSetCookieHeaders,
  classifyContentType,
  rewriteResponseBody,
  rewriteRefererHeader
} = require('../services/ont-proxy-rewriter.service');
const {
  recordOntProxyAudit,
  queryOntProxyAuditLogs
} = require('../services/ont-proxy-audit.service');
const {
  getHttpAccessStatus,
  enableHttpRemoteAccess,
  disableHttpRemoteAccess
} = require('../services/ont-proxy-tr069.service');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Hop-by-hop headers that should not be blindly copied between proxy legs
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRelativeAgo(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  const secs = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function diagnoseOntUnreachable(target, tr069Status, fallbackError = null) {
  const statusStr = String(target?.status || 'unknown').toLowerCase();
  const isOffline = statusStr === 'offline' || statusStr === 'down';
  const isOnline = statusStr === 'online' || statusStr === 'up';
  const ip = target?.host || '—';
  const port = target?.port || 80;
  const probes = Array.isArray(target?.portProbes) ? target.portProbes : [];
  const cwmpOpen = Boolean(target?.cwmpOpen || probes.some((p) => p.port === 7547 && p.state === 'OPEN'));
  const hasRefusedWeb = probes.some((p) => p.port !== 7547 && p.state === 'REFUSED');
  const httpDisabled = tr069Status?.enabled === false;
  const canAutoEnable = Boolean(tr069Status?.supported && httpDisabled);

  if (isOffline) {
    return {
      code: 'ONT_OFFLINE',
      statusCode: 503,
      tone: 'rose',
      title: 'ONT is Currently Offline',
      summary: `ACS reports ${target?.serialNumber || 'this device'} is OFFLINE (last seen ${formatRelativeAgo(target?.lastContact)}). Web UI cannot be reached until the ONT reconnects.`,
      actionHint: 'Wait for the subscriber ONT to power on and check back into ACS, then click Retry.',
      canAutoEnable: false
    };
  }

  if (httpDisabled) {
    return {
      code: 'HTTP_ACCESS_DISABLED',
      statusCode: 503,
      tone: 'amber',
      title: 'HTTP Remote Management is Disabled on ONT',
      summary: `The ONT is ${isOnline ? 'ONLINE in ACS' : 'registered'} at ${ip}, but TR-069 reports its WAN HTTP remote access flag is OFF.`,
      actionHint: canAutoEnable
        ? 'Click "Enable HTTP Remote Access via TR-069 & Retry" below to turn it on (ACL-restricted to the proxy server IP).'
        : 'Enable WAN HTTP remote management on the ONT or via OLT template, then retry.',
      canAutoEnable
    };
  }

  if (cwmpOpen && !target?.reachable) {
    return {
      code: 'CWMP_OPEN_WEB_CLOSED',
      statusCode: 502,
      tone: 'amber',
      title: 'ONT Reachable on CWMP — Web UI Port Closed',
      summary: `Network routing to ${ip} works (port 7547 CWMP is OPEN), but Web UI ports (80/8080/443/8443) are ${hasRefusedWeb ? 'refused' : 'not responding'}.`,
      actionHint: tr069Status?.supported
        ? 'Try enabling HTTP remote access via TR-069 below, or check the ONT local HTTP/HTTPS WAN access ACL.'
        : 'This ONT model has its Web UI bound to LAN-only or blocked by ACL; enable remote HTTP management in the OLT/ACS profile.',
      canAutoEnable: Boolean(tr069Status?.supported)
    };
  }

  if (!target?.reachable) {
    return {
      code: 'ROUTE_OR_ACL_BLOCKED',
      statusCode: 504,
      tone: 'amber',
      title: isOnline ? 'ONT Online in ACS, Unreachable from Proxy Server' : 'ONT Unreachable from Proxy Server',
      summary: `ACS shows ${target?.serialNumber || 'this device'} as ${isOnline ? 'ONLINE' : statusStr.toUpperCase()} (${ip}), but TCP probes to ports 80, 8080, 443, 8443, and 7547 all timed out from the Kashtrix proxy server.`,
      actionHint: `Verify that this server has a route/VPN to ${ip} (CGNAT/management subnet) and that the ONT WAN firewall allows HTTP access from the proxy IP${tr069Status?.proxyServerIp ? ` (${tr069Status.proxyServerIp})` : ''}.`,
      canAutoEnable: Boolean(tr069Status?.supported)
    };
  }

  return {
    code: 'UPSTREAM_ERROR',
    statusCode: 502,
    tone: 'amber',
    title: 'ONT Web UI Did Not Respond Properly',
    summary: `TCP port ${ip}:${port} accepted a connection, but HTTP request failed${fallbackError ? ` (${fallbackError})` : ''}.`,
    actionHint: 'The ONT web server may be busy, resetting, or speaking HTTPS on a non-standard certificate. Try retrying.',
    canAutoEnable: false
  };
}

function renderProxyDiagnosticHtml({ statusCode, title, message, target = null, tr069Status = null, diagnosis = null, nodeId = '', ontId = '' }) {
  const safeStatus = String(target?.status || 'unknown').toUpperCase();
  const isOnline = safeStatus === 'ONLINE' || safeStatus === 'UP';
  const lastSeen = target?.lastContact ? `${new Date(target.lastContact).toLocaleString()} (${formatRelativeAgo(target.lastContact)})` : 'Unknown';
  const probes = Array.isArray(target?.portProbes) ? target.portProbes : [];
  const badgeColor = diagnosis?.tone === 'rose' || statusCode === 403 || statusCode === 401
    ? 'background:#ffe4e6;color:#be123c;border:1px solid #fecdd3;'
    : 'background:#fef3c7;color:#b45309;border:1px solid #fde68a;';
  const deviceHref = nodeId?.toLowerCase() === 'tr069' && ontId
    ? `/tr069/device/${encodeURIComponent(ontId)}`
    : '/tr069';

  const probeRows = probes
    .map((p) => {
      const stateBadge =
        p.state === 'OPEN'
          ? 'background:#d1fae5;color:#047857;'
          : p.state === 'REFUSED'
            ? 'background:#fef3c7;color:#b45309;'
            : 'background:#f1f5f9;color:#475569;';
      return `<tr>
        <td style="font-family:ui-monospace,monospace;font-weight:700;">:${p.port}</td>
        <td>${escapeHtml(p.label)}</td>
        <td><span class="pill" style="${stateBadge}">${escapeHtml(p.state)}</span></td>
        <td style="text-align:right;font-family:ui-monospace,monospace;color:#64748b;">${p.latencyMs != null ? `${p.latencyMs} ms` : '—'}</td>
      </tr>`;
    })
    .join('');

  const showEnableBtn = Boolean(diagnosis?.canAutoEnable && nodeId && ontId);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${statusCode} — ${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
    .card { max-width: 620px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 28px; box-shadow: 0 18px 45px -20px rgba(79,46,229,0.22); }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
    .code { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; ${badgeColor} }
    .acs-pill { font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; ${isOnline ? 'background:#d1fae5;color:#047857;border:1px solid #a7f3d0;' : 'background:#ffe4e6;color:#be123c;border:1px solid #fecdd3;'} }
    h1 { font-size: 20px; margin: 0 0 8px; letter-spacing: -0.01em; }
    p.lead { font-size: 13.5px; line-height: 1.55; color: #475569; margin: 0 0 18px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
    .kv { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px 12px; }
    .kv label { display: block; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; }
    .kv div { margin-top: 3px; font-size: 12.5px; font-weight: 600; word-break: break-word; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0 16px; font-size: 12px; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; }
    th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; background: #f8fafc; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; }
    td { padding: 7px 10px; border-bottom: 1px solid #f1f5f9; }
    tr:last-child td { border-bottom: none; }
    .pill { display: inline-block; font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 999px; }
    .hint { background: #f5f3ff; border: 1px solid #ddd6fe; color: #4c1d95; border-radius: 12px; padding: 11px 13px; font-size: 12.5px; line-height: 1.5; margin-bottom: 18px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .btn { appearance: none; border-radius: 10px; padding: 9px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; }
    .btn-primary { background: #7c3aed; border-color: #7c3aed; color: #fff; }
    .btn-primary:hover { background: #6d28d9; }
    .btn:hover { opacity: 0.94; }
    #actionMsg { font-size: 12px; margin-top: 10px; color: #475569; }
  </style>
</head>
<body>
  <div class="card">
    <div class="top">
      <span class="code">HTTP ${statusCode}${diagnosis?.code ? ` · ${escapeHtml(diagnosis.code)}` : ''}</span>
      ${target ? `<span class="acs-pill">● ACS: ${escapeHtml(safeStatus)}</span>` : ''}
    </div>
    <h1>${escapeHtml(title)}</h1>
    <p class="lead">${escapeHtml(message)}</p>
    ${target ? `
    <div class="grid">
      <div class="kv"><label>Device / Model</label><div class="mono">${escapeHtml(target.serialNumber || ontId)} ${target.model ? `· ${escapeHtml(target.model)}` : ''}</div></div>
      <div class="kv"><label>Target Endpoint</label><div class="mono">${escapeHtml(target.host || '—')}:${escapeHtml(target.port || 80)} (${escapeHtml(target.source || 'db')})</div></div>
      <div class="kv"><label>Last ACS Inform</label><div>${escapeHtml(lastSeen)}</div></div>
      <div class="kv"><label>TR-069 HTTP Access</label><div>${
        tr069Status?.enabled === true
          ? 'Enabled'
          : tr069Status?.enabled === false
            ? 'Disabled'
            : tr069Status?.supported
              ? 'Supported (unknown state)'
              : 'Not exposed by CPE'
      }</div></div>
    </div>` : ''}
    ${probeRows ? `
    <table>
      <thead><tr><th>Port</th><th>Service</th><th>Live TCP Status</th><th style="text-align:right;">Time</th></tr></thead>
      <tbody>${probeRows}</tbody>
    </table>` : ''}
    ${diagnosis?.actionHint ? `<div class="hint"><strong>Next Step:</strong> ${escapeHtml(diagnosis.actionHint)}</div>` : ''}
    <div class="actions">
      <button class="btn btn-primary" onclick="const u=new URL(location.href);u.searchParams.set('retry','1');location.href=u.toString();">Retry Connection</button>
      ${showEnableBtn ? `<button class="btn" id="enableBtn" onclick="enableHttp()">Enable HTTP Access (TR-069) &amp; Retry</button>` : ''}
      <a class="btn" href="${escapeHtml(deviceHref)}">Open Device Page</a>
    </div>
    <div id="actionMsg"></div>
  </div>
  ${showEnableBtn ? `<script>
    async function enableHttp() {
      const btn = document.getElementById('enableBtn');
      const msg = document.getElementById('actionMsg');
      btn.disabled = true;
      msg.textContent = 'Sending TR-069 Enable HTTP Remote Access command...';
      try {
        const res = await fetch('/api/ont-proxy/${encodeURIComponent(nodeId)}/${encodeURIComponent(ontId)}/tr069/enable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({})
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          msg.style.color = '#be123c';
          msg.textContent = data.error || data.message || 'TR-069 could not enable HTTP access.';
          btn.disabled = false;
          return;
        }
        msg.style.color = '#047857';
        msg.textContent = 'HTTP remote access queued! Retrying in 2s...';
        setTimeout(() => {
          const u = new URL(location.href);
          u.searchParams.set('retry', '1');
          location.href = u.toString();
        }, 2000);
      } catch (e) {
        msg.style.color = '#be123c';
        msg.textContent = 'Request failed: ' + (e && e.message ? e.message : 'network error');
        btn.disabled = false;
      }
    }
  </script>` : ''}
</body>
</html>`;
}

function sendProxyError(res, statusCode, title, message, req, extra = {}) {
  if (res.headersSent) return;
  const accept = String(req?.headers?.accept || '');
  if (accept.includes('application/json') && !accept.includes('text/html')) {
    return res.status(statusCode).json({
      success: false,
      error: title,
      message,
      ...(extra.diagnosis ? { diagnosis: extra.diagnosis } : {}),
      ...(extra.target ? { status: extra.target.status, lastContact: extra.target.lastContact, portProbes: extra.target.portProbes } : {})
    });
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.status(statusCode).send(
    renderProxyDiagnosticHtml({
      statusCode,
      title,
      message,
      ...extra
    })
  );
}

function buildTargetHeaderHost(target) {
  const defaultPort = target.protocol === 'https' ? 443 : 80;
  return Number(target.port) !== defaultPort ? `${target.host}:${target.port}` : target.host;
}

function stripTicketFromQuery(rawQuery) {
  if (!rawQuery) return '';
  const params = new URLSearchParams(rawQuery);
  params.delete('ticket');
  const next = params.toString();
  return next ? `?${next}` : '';
}

function detectResponseCharset(contentTypeHeader) {
  const match = String(contentTypeHeader || '').match(/charset\s*=\s*["']?([A-Za-z0-9_-]+)/i);
  if (!match) return 'utf8';
  const cs = match[1].toLowerCase();
  if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'latin-1') return 'latin1';
  return 'utf8';
}

/**
 * Core dynamic reverse proxy handler shared by subpath mode (`/router-proxy/:nodeId/:ontId/...`)
 * and optional wildcard subdomain mode (`2-1238.ont.yourdomain.com`).
 */
async function handleOntProxyRequest(prisma, req, res, nodeIdRaw, ontIdRaw, upstreamPathRaw) {
  const cfg = getOntProxyConfig();
  const nodeId = sanitizeIdSegment(nodeIdRaw);
  const ontId = sanitizeIdSegment(ontIdRaw);
  const clientIp = getClientIp(req);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 500);
  const httpsClient = isClientHttps(req);

  if (!nodeId || !ontId) {
    return sendProxyError(res, 400, 'Invalid Target Identifier', 'Malformed nodeId or ontId in proxy URL.', req);
  }

  const routeCtx = buildProxyRouteContext(req, nodeId, ontId);

  // 1) Enforce trailing slash on subpath root so relative ONT assets resolve properly
  if (routeCtx.mode === 'subpath') {
    const rawOriginal = String(req.originalUrl || req.url || '');
    const qIndex = rawOriginal.indexOf('?');
    const pathnameOnly = qIndex >= 0 ? rawOriginal.slice(0, qIndex) : rawOriginal;
    const rawQuery = qIndex >= 0 ? rawOriginal.slice(qIndex) : '';
    if (pathnameOnly === routeCtx.proxyPrefix) {
      return res.redirect(302, `${routeCtx.baseHref}${rawQuery}`);
    }
  }

  // 2) Single-use launch ticket exchange -> scoped HttpOnly auth cookie + redirect stripping ?ticket=
  const rawQueryStr = String(req.originalUrl || req.url || '').includes('?')
    ? String(req.originalUrl || req.url || '').split('?').slice(1).join('?')
    : '';
  const queryParams = new URLSearchParams(rawQueryStr);
  const launchTicket = queryParams.get('ticket');

  if (launchTicket) {
    const ticketData = consumeLaunchTicket(launchTicket, nodeId, ontId);
    if (!ticketData) {
      if (req.ispId) {
        await recordOntProxyAudit(prisma, {
          ispId: req.ispId,
          nodeId,
          ontId,
          action: 'BLOCKED',
          statusCode: 403,
          clientIp,
          userAgent,
          requestPath: req.originalUrl,
          method: req.method,
          reason: 'Invalid, expired, or already-used launch ticket'
        });
      }
      return sendProxyError(
        res,
        403,
        'Launch Ticket Invalid or Expired',
        'This ONT Web UI launch ticket has expired or was already used. Please click "Open Web UI" again from Kashtrix.',
        req
      );
    }

    const session = signScopeSession({
      userId: ticketData.userId,
      ispId: ticketData.ispId,
      isPlatformSuperAdmin: ticketData.isPlatformSuperAdmin,
      nodeId,
      ontId
    });

    res.cookie(cfg.authCookieName, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: httpsClient,
      path: routeCtx.cookiePath,
      maxAge: session.maxAgeMs
    });

    const cleanQuery = stripTicketFromQuery(rawQueryStr);
    const cleanSubPath = upstreamPathRaw && upstreamPathRaw.startsWith('/') ? upstreamPathRaw : `/${upstreamPathRaw || ''}`;
    const redirectTarget = routeCtx.mode === 'subdomain'
      ? `${cleanSubPath}${cleanQuery}`
      : `${routeCtx.proxyPrefix}${cleanSubPath}${cleanQuery}`;

    return res.redirect(302, redirectTarget);
  }

  // 3) Verify scoped HttpOnly session cookie for this exact nodeId/ontId
  const cookieToken = req.cookies?.[cfg.authCookieName];
  const session = verifyScopeSession(cookieToken, nodeId, ontId);
  if (!session) {
    return sendProxyError(
      res,
      401,
      'Proxy Session Required',
      'Your scoped ONT proxy session is missing or expired. Please reopen this device from Kashtrix OSS/BSS.',
      req
    );
  }

  // 4) Resolve target strictly from DB or TR-069 ACS (never from query/body)
  const forceRefresh = queryParams.get('retry') === '1';
  let target;
  try {
    target = await resolveOntTarget(prisma, {
      nodeId,
      ontId,
      ispId: session.ispId,
      isPlatformSuperAdmin: session.isPlatformSuperAdmin,
      skipCache: forceRefresh
    });
  } catch (err) {
    return sendProxyError(res, 502, 'Target Resolution Failed', err.message || 'Unable to resolve ONT target.', req, { nodeId, ontId });
  }

  if (!target || !target.found) {
    return sendProxyError(
      res,
      404,
      'ONT Target Not Found',
      target?.reason || 'No matching ONT/CPE target found for this ID.',
      req,
      { nodeId, ontId }
    );
  }

  // 5) SSRF Guard: strictly allow configured private/management/CGNAT CIDRs only
  const ssrfCheck = validateTargetIpAllowed(target.host, cfg.allowedCidrs);
  if (!ssrfCheck.allowed) {
    await recordOntProxyAudit(prisma, {
      ispId: session.ispId,
      userId: session.userId,
      nodeId,
      ontId,
      targetHost: target.host,
      targetPort: target.port,
      protocol: target.protocol,
      action: 'BLOCKED',
      statusCode: 403,
      clientIp,
      userAgent,
      requestPath: upstreamPathRaw || '/',
      method: req.method,
      reason: ssrfCheck.reason
    });
    return sendProxyError(res, 403, 'Target Blocked by Security Policy', ssrfCheck.reason, req, { target, nodeId, ontId });
  }

  // 5b) Fast-fail with real-time ACS + TCP port diagnostics instead of hanging 10s+ and causing Next.js 500
  if (target.reachable === false && Array.isArray(target.portProbes) && target.portProbes.length > 0) {
    const tr069Status = target.serialNumber
      ? await withTimeout(getHttpAccessStatus({ ispId: target.ispId || session.ispId, serialNumber: target.serialNumber }), 2200, null)
      : null;
    const diagnosis = diagnoseOntUnreachable(target, tr069Status);
    recordOntProxyAudit(prisma, {
      ispId: session.ispId,
      userId: session.userId,
      nodeId,
      ontId,
      targetHost: ssrfCheck.ip,
      targetPort: target.port,
      protocol: target.protocol,
      action: 'ACCESS',
      statusCode: diagnosis.statusCode,
      clientIp,
      userAgent,
      requestPath: upstreamPathRaw || '/',
      method: req.method,
      reason: `${diagnosis.code}: ${diagnosis.summary}`
    }).catch(() => {});
    return sendProxyError(res, diagnosis.statusCode, diagnosis.title, diagnosis.summary, req, {
      target,
      tr069Status,
      diagnosis,
      nodeId,
      ontId
    });
  }

  // 6) Build upstream URL & headers (mounted BEFORE body parsers so POST login streams raw bytes)
  const sanitizedSubPath = upstreamPathRaw && upstreamPathRaw.startsWith('/') ? upstreamPathRaw : `/${upstreamPathRaw || ''}`;
  const upstreamPathWithQuery = `${sanitizedSubPath}${rawQueryStr ? `?${rawQueryStr}` : ''}`;

  const upstreamHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === 'host' || lower === 'origin' || lower === 'referer' || lower === 'accept-encoding' || lower === 'cookie' || lower === 'authorization') {
      continue;
    }
    if (v !== undefined) upstreamHeaders[lower] = v;
  }

  // Rewrite Host, Origin, Referer for router anti-CSRF checks (Huawei, ZTE, Nokia, BDCOM)
  const headerHost = buildTargetHeaderHost(target);
  upstreamHeaders['host'] = headerHost;
  upstreamHeaders['origin'] = target.origin;
  upstreamHeaders['referer'] = rewriteRefererHeader(req.headers['referer'], routeCtx.proxyPrefix, target.origin);
  // Disable upstream compression so HTML/CSS/JS arrive uncompressed for rewriting
  upstreamHeaders['accept-encoding'] = '';

  // Strip internal auth cookies before forwarding upstream ONT cookies
  const cleanedCookies = stripInternalCookies(req.headers['cookie']);
  if (cleanedCookies) {
    upstreamHeaders['cookie'] = cleanedCookies;
  }

  const transport = target.protocol === 'https' ? https : http;
  const reqOptions = {
    protocol: `${target.protocol}:`,
    hostname: ssrfCheck.ip,
    port: target.port,
    path: upstreamPathWithQuery,
    method: req.method,
    headers: upstreamHeaders,
    timeout: cfg.targetTimeoutMs,
    rejectUnauthorized: target.protocol === 'https' ? cfg.verifyTls : undefined
  };

  let responseHandled = false;
  const upstreamReq = transport.request(reqOptions, (upstreamRes) => {
    const statusCode = upstreamRes.statusCode || 502;
    const rawContentType = upstreamRes.headers['content-type'] || '';
    const kind = classifyContentType(rawContentType);
    const isRedirect = REDIRECT_STATUSES.has(statusCode);

    // Copy safe response headers (sanitize malformed CPE headers like trailing semicolons on CDTC/BDCOM)
    for (const [headerName, headerVal] of Object.entries(upstreamRes.headers || {})) {
      const lower = headerName.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (lower === 'set-cookie' || lower === 'location') continue;
      if (lower === 'content-length' || lower === 'content-encoding') continue;
      if (!httpsClient && lower === 'strict-transport-security') continue;
      if (cfg.allowIframe && (lower === 'x-frame-options' || lower === 'content-security-policy' || lower === 'content-security-policy-report-only')) {
        continue;
      }
      if (headerVal !== undefined) {
        try {
          const cleanedVal =
            lower === 'content-type' && typeof headerVal === 'string'
              ? headerVal.replace(/;\s*$/, '').trim()
              : headerVal;
          res.setHeader(headerName, cleanedVal);
        } catch {
          // Ignore malformed upstream CPE headers instead of crashing with 500
        }
      }
    }

    res.setHeader('X-Robots-Tag', 'noindex, nofollow');

    // Rewrite Location header on redirects
    if (isRedirect && upstreamRes.headers['location']) {
      try {
        const rewrittenLoc = rewriteLocationHeader(upstreamRes.headers['location'], routeCtx.proxyPrefix, target);
        res.setHeader('Location', rewrittenLoc);
      } catch {}
    }

    // Rewrite Set-Cookie headers (strip Domain, strip Secure on HTTP, scope Path, do NOT force HttpOnly)
    if (upstreamRes.headers['set-cookie']) {
      try {
        const rewrittenCookies = rewriteSetCookieHeaders(
          upstreamRes.headers['set-cookie'],
          routeCtx.cookiePath,
          httpsClient
        );
        if (rewrittenCookies.length > 0) {
          res.setHeader('Set-Cookie', rewrittenCookies);
        }
      } catch {}
    }

    // Audit meaningful accesses (root/HTML navigation, POST actions, redirects, errors)
    const shouldAudit =
      kind === 'html' ||
      isRedirect ||
      req.method !== 'GET' ||
      sanitizedSubPath === '/' ||
      statusCode >= 400;

    if (shouldAudit) {
      recordOntProxyAudit(prisma, {
        ispId: session.ispId,
        userId: session.userId,
        nodeId,
        ontId,
        targetHost: ssrfCheck.ip,
        targetPort: target.port,
        protocol: target.protocol,
        action: 'ACCESS',
        statusCode,
        clientIp,
        userAgent,
        requestPath: sanitizedSubPath,
        method: req.method
      });
    }

    // Pass binary assets (images, fonts, icons, etc.) and redirects through untouched
    if (kind === 'binary' || isRedirect || req.method === 'HEAD') {
      if (upstreamRes.headers['content-length'] !== undefined) {
        res.setHeader('Content-Length', upstreamRes.headers['content-length']);
      }
      if (upstreamRes.headers['content-encoding'] !== undefined) {
        res.setHeader('Content-Encoding', upstreamRes.headers['content-encoding']);
      }
      res.status(statusCode);
      responseHandled = true;
      upstreamRes.pipe(res);
      return;
    }

    // Buffer text assets (HTML, CSS, JS) up to maxResponseBytes and rewrite paths
    const chunks = [];
    let totalBytes = 0;
    let overflow = false;

    upstreamRes.on('data', (chunk) => {
      if (overflow) {
        res.write(chunk);
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > cfg.maxResponseBytes) {
        overflow = true;
        res.status(statusCode);
        for (const prev of chunks) res.write(prev);
        chunks.length = 0;
        res.write(chunk);
        return;
      }
      chunks.push(chunk);
    });

    upstreamRes.on('end', () => {
      responseHandled = true;
      if (overflow) {
        res.end();
        return;
      }
      try {
        const charset = detectResponseCharset(rawContentType);
        const bodyText = Buffer.concat(chunks).toString(charset);
        const rewritten = rewriteResponseBody(kind, bodyText, routeCtx.proxyPrefix, target.origin);
        const outBuf = Buffer.from(rewritten, charset);
        if (kind === 'html') {
          res.setHeader('Cache-Control', 'private, no-store');
        }
        res.setHeader('Content-Length', String(outBuf.length));
        res.status(statusCode).end(outBuf);
      } catch (err) {
        if (!res.headersSent) {
          sendProxyError(res, 502, 'Proxy Rewrite Failed', err.message, req);
        } else {
          res.end();
        }
      }
    });

    upstreamRes.on('error', (err) => {
      if (!responseHandled && !res.headersSent) {
        sendProxyError(res, 502, 'Upstream Stream Error', err.message, req);
      } else {
        res.end();
      }
    });
  });

  upstreamReq.on('timeout', async () => {
    if (responseHandled || res.headersSent) {
      upstreamReq.destroy();
      return;
    }
    responseHandled = true;
    upstreamReq.destroy();
    recordOntProxyAudit(prisma, {
      ispId: session.ispId,
      userId: session.userId,
      nodeId,
      ontId,
      targetHost: ssrfCheck.ip,
      targetPort: target.port,
      protocol: target.protocol,
      action: 'ACCESS',
      statusCode: 504,
      clientIp,
      userAgent,
      requestPath: sanitizedSubPath,
      method: req.method,
      reason: `Upstream ONT timed out after ${cfg.targetTimeoutMs}ms`
    }).catch(() => {});
    const tr069Status = target.serialNumber
      ? await withTimeout(getHttpAccessStatus({ ispId: target.ispId || session.ispId, serialNumber: target.serialNumber }), 2000, null)
      : null;
    const diagnosis = diagnoseOntUnreachable({ ...target, reachable: false }, tr069Status, `HTTP timeout after ${Math.round(cfg.targetTimeoutMs / 1000)}s`);
    sendProxyError(res, diagnosis.statusCode, diagnosis.title, diagnosis.summary, req, {
      target,
      tr069Status,
      diagnosis,
      nodeId,
      ontId
    });
  });

  upstreamReq.on('error', async (err) => {
    if (responseHandled || res.headersSent) return;
    responseHandled = true;
    const code = err.code === 'ETIMEDOUT' ? 504 : 502;
    recordOntProxyAudit(prisma, {
      ispId: session.ispId,
      userId: session.userId,
      nodeId,
      ontId,
      targetHost: ssrfCheck.ip,
      targetPort: target.port,
      protocol: target.protocol,
      action: 'ACCESS',
      statusCode: code,
      clientIp,
      userAgent,
      requestPath: sanitizedSubPath,
      method: req.method,
      reason: err.message
    }).catch(() => {});
    const tr069Status = target.serialNumber
      ? await withTimeout(getHttpAccessStatus({ ispId: target.ispId || session.ispId, serialNumber: target.serialNumber }), 2000, null)
      : null;
    const diagnosis = diagnoseOntUnreachable(target, tr069Status, err.code || err.message);
    sendProxyError(res, code, diagnosis.title, diagnosis.summary, req, {
      target,
      tr069Status,
      diagnosis,
      nodeId,
      ontId
    });
  });

  // Stream raw request body only for methods with a body; end immediately on GET/HEAD/DELETE to avoid pipe hangs
  const upperMethod = String(req.method || 'GET').toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    upstreamReq.end();
  } else {
    req.pipe(upstreamReq);
  }
}

/**
 * Raw reverse proxy router — MUST be mounted BEFORE express.json() / express.urlencoded().
 */
function proxyRouter(prisma) {
  const router = express.Router();
  router.use(cookieParser());

  // Enforce trailing slash when subpath has no trailing slash: /router-proxy/:nodeId/:ontId
  router.all('/:nodeId/:ontId', (req, res) => {
    Promise.resolve(handleOntProxyRequest(prisma, req, res, req.params.nodeId, req.params.ontId, '/')).catch((err) => {
      console.error('[ONT Proxy] Unhandled route error:', err);
      sendProxyError(res, 502, 'ONT Proxy Error', err?.message || 'Unexpected error while proxying ONT Web UI.', req);
    });
  });

  // Main proxy route: /router-proxy/:nodeId/:ontId/*
  router.all('/:nodeId/:ontId/*', (req, res) => {
    const subPath = `/${req.params[0] || ''}`;
    Promise.resolve(handleOntProxyRequest(prisma, req, res, req.params.nodeId, req.params.ontId, subPath)).catch((err) => {
      console.error('[ONT Proxy] Unhandled route error:', err);
      sendProxyError(res, 502, 'ONT Proxy Error', err?.message || 'Unexpected error while proxying ONT Web UI.', req);
    });
  });

  return router;
}

/**
 * Optional wildcard subdomain middleware (e.g., `2-1238.ont.yourdomain.com`).
 * Active only when `ONT_PROXY_MODE=subdomain` and `ONT_PROXY_SUBDOMAIN_BASE` is set.
 */
function subdomainProxyMiddleware(prisma) {
  const parseCookies = cookieParser();
  return (req, res, next) => {
    const target = parseSubdomainTarget(req.headers.host);
    if (!target) return next();
    parseCookies(req, res, () => {
      const qIdx = String(req.originalUrl || req.url || '').indexOf('?');
      const rawPath = qIdx >= 0 ? String(req.originalUrl || req.url).slice(0, qIdx) : String(req.originalUrl || req.url || '/');
      handleOntProxyRequest(prisma, req, res, target.nodeId, target.ontId, rawPath || '/');
    });
  };
}

/**
 * Authenticated CMS control API router mounted at `/ont-proxy` and `/api/ont-proxy`.
 */
function apiRouter(prisma) {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canAccess = checkAnyPermission(['services_read', 'services_manage', 'nav_tr069', 'olt_read']);
  const canManage = checkAnyPermission(['services_manage', 'olt_manage', 'settings_update']);
  const canViewLogs = checkAnyPermission(['services_read', 'services_manage', 'audit_log_read']);

  // GET /api/ont-proxy/logs — paginated audit logs
  router.get('/logs', auth, canViewLogs, async (req, res, next) => {
    try {
      const result = await queryOntProxyAuditLogs(prisma, {
        ispId: req.ispId,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin),
        nodeId: req.query.nodeId,
        ontId: req.query.ontId,
        action: req.query.action,
        userId: req.query.userId,
        search: req.query.search,
        from: req.query.from,
        to: req.query.to,
        page: req.query.page,
        limit: req.query.limit
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/ont-proxy/:nodeId/:ontId/status — HTTP management & proxy status
  router.get('/:nodeId/:ontId/status', auth, canAccess, async (req, res, next) => {
    try {
      const cfg = getOntProxyConfig();
      const nodeId = sanitizeIdSegment(req.params.nodeId);
      const ontId = sanitizeIdSegment(req.params.ontId);
      if (!nodeId || !ontId) {
        return res.status(400).json({ success: false, error: 'Invalid nodeId or ontId.' });
      }

      const target = await resolveOntTarget(prisma, {
        nodeId,
        ontId,
        ispId: req.ispId,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin),
        skipCache: req.query.refresh === 'true'
      });

      const ssrf = target.found ? validateTargetIpAllowed(target.host, cfg.allowedCidrs) : { allowed: false, reason: target.reason };
      const tr069Status = target.serialNumber
        ? await withTimeout(getHttpAccessStatus({ ispId: target.ispId || req.ispId, serialNumber: target.serialNumber }), 2500, {
            supported: false,
            enabled: null,
            autoWriteEnabled: cfg.tr069AutoWrite,
            proxyServerIp: cfg.proxyServerIp || null,
            timerActive: false,
            disableAt: null,
            note: 'ACS check timed out'
          })
        : {
            supported: false,
            enabled: null,
            autoWriteEnabled: cfg.tr069AutoWrite,
            proxyServerIp: cfg.proxyServerIp || null,
            timerActive: false,
            disableAt: null
          };
      const diagnosis = target.found && !target.reachable ? diagnoseOntUnreachable(target, tr069Status) : null;

      return res.json({
        success: true,
        data: {
          nodeId,
          ontId,
          proxyMode: cfg.mode,
          allowIframe: cfg.allowIframe,
          targetFound: Boolean(target.found),
          allowedByPolicy: Boolean(ssrf.allowed),
          blockedReason: ssrf.allowed ? null : ssrf.reason,
          reachable: Boolean(target.found && target.reachable),
          diagnosis,
          target: target.found
            ? {
                protocol: target.protocol,
                port: target.port,
                serialNumber: target.serialNumber,
                vendor: target.vendor,
                model: target.model,
                status: target.status,
                lastContact: target.lastContact || null,
                reachable: Boolean(target.reachable),
                cwmpOpen: Boolean(target.cwmpOpen),
                portProbes: target.portProbes || [],
                source: target.source
              }
            : null,
          tr069: tr069Status
        }
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/ont-proxy/:nodeId/:ontId/launch — issue single-use launch ticket
  router.post('/:nodeId/:ontId/launch', auth, canAccess, async (req, res, next) => {
    try {
      const cfg = getOntProxyConfig();
      const nodeId = sanitizeIdSegment(req.params.nodeId);
      const ontId = sanitizeIdSegment(req.params.ontId);
      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 500);

      if (!nodeId || !ontId) {
        return res.status(400).json({ success: false, error: 'Invalid nodeId or ontId.' });
      }

      // Strictly ignore any IP/host/port sent in body or query
      const target = await resolveOntTarget(prisma, {
        nodeId,
        ontId,
        ispId: req.ispId,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin),
        skipCache: Boolean(req.body?.refresh)
      });

      if (!target || !target.found) {
        return res.status(404).json({
          success: false,
          error: target?.reason || 'ONT/CPE device not found or has no management IP.'
        });
      }

      // SSRF validation before issuing a ticket
      const ssrfCheck = validateTargetIpAllowed(target.host, cfg.allowedCidrs);
      if (!ssrfCheck.allowed) {
        await recordOntProxyAudit(prisma, {
          ispId: req.ispId,
          userId: req.user.id,
          nodeId,
          ontId,
          targetHost: target.host,
          targetPort: target.port,
          protocol: target.protocol,
          action: 'BLOCKED',
          statusCode: 403,
          clientIp,
          userAgent,
          requestPath: req.originalUrl,
          method: req.method,
          reason: ssrfCheck.reason
        });
        return res.status(403).json({
          success: false,
          error: 'Target blocked by SSRF security policy.',
          reason: ssrfCheck.reason
        });
      }

      // Optionally trigger automatic TR-069 HTTP remote access enable ONLY if ONT_PROXY_TR069_AUTO_WRITE=true
      let tr069Result = null;
      if (cfg.tr069AutoWrite && target.serialNumber) {
        tr069Result = await enableHttpRemoteAccess({
          prisma,
          ispId: target.ispId || req.ispId,
          serialNumber: target.serialNumber,
          userId: req.user.id,
          nodeId,
          ontId,
          clientIp,
          userAgent,
          trigger: 'auto'
        }).catch((err) => ({ success: false, error: err.message }));
      }

      const { ticket, expiresAt } = issueLaunchTicket({
        userId: req.user.id,
        ispId: req.ispId,
        role: req.user.role,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin),
        nodeId,
        ontId
      });

      const routeCtx = buildProxyRouteContext(req, nodeId, ontId);
      const separator = routeCtx.launchUrl.includes('?') ? '&' : '?';
      const proxyUrl = `${routeCtx.launchUrl}${separator}ticket=${encodeURIComponent(ticket)}`;

      await recordOntProxyAudit(prisma, {
        ispId: req.ispId,
        userId: req.user.id,
        nodeId,
        ontId,
        targetHost: ssrfCheck.ip,
        targetPort: target.port,
        protocol: target.protocol,
        action: 'LAUNCH',
        statusCode: 200,
        clientIp,
        userAgent,
        requestPath: routeCtx.baseHref,
        method: req.method,
        metadata: {
          mode: routeCtx.mode,
          source: target.source,
          tr069AutoWrite: cfg.tr069AutoWrite
        }
      });

      return res.json({
        success: true,
        proxyUrl,
        basePath: routeCtx.baseHref,
        mode: routeCtx.mode,
        ticketExpiresAt: expiresAt,
        target: {
          protocol: target.protocol,
          port: target.port,
          serialNumber: target.serialNumber,
          vendor: target.vendor,
          model: target.model,
          status: target.status,
          source: target.source
        },
        tr069: tr069Result
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/ont-proxy/:nodeId/:ontId/tr069/enable — enable HTTP remote access (ACL restricted to proxy server IP)
  router.post('/:nodeId/:ontId/tr069/enable', auth, canManage, async (req, res, next) => {
    try {
      const nodeId = sanitizeIdSegment(req.params.nodeId);
      const ontId = sanitizeIdSegment(req.params.ontId);
      if (!nodeId || !ontId) {
        return res.status(400).json({ success: false, error: 'Invalid nodeId or ontId.' });
      }

      const target = await resolveOntTarget(prisma, {
        nodeId,
        ontId,
        ispId: req.ispId,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin)
      });
      const serial = target?.serialNumber || ontId;

      const result = await enableHttpRemoteAccess({
        prisma,
        ispId: target?.ispId || req.ispId,
        serialNumber: serial,
        proxyServerIp: req.body?.proxyServerIp || null,
        port: req.body?.port || null,
        autoDisableMs: req.body?.autoDisableMs !== undefined ? Number(req.body.autoDisableMs) : null,
        userId: req.user.id,
        nodeId,
        ontId,
        clientIp: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
        trigger: 'manual'
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      invalidateTargetCache(nodeId, ontId, req.ispId);
      return res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // POST /api/ont-proxy/:nodeId/:ontId/tr069/disable — disable HTTP remote access
  router.post('/:nodeId/:ontId/tr069/disable', auth, canManage, async (req, res, next) => {
    try {
      const nodeId = sanitizeIdSegment(req.params.nodeId);
      const ontId = sanitizeIdSegment(req.params.ontId);
      if (!nodeId || !ontId) {
        return res.status(400).json({ success: false, error: 'Invalid nodeId or ontId.' });
      }

      const target = await resolveOntTarget(prisma, {
        nodeId,
        ontId,
        ispId: req.ispId,
        isPlatformSuperAdmin: Boolean(req.user?.isPlatformSuperAdmin)
      });
      const serial = target?.serialNumber || ontId;

      const result = await disableHttpRemoteAccess({
        prisma,
        ispId: target?.ispId || req.ispId,
        serialNumber: serial,
        userId: req.user.id,
        nodeId,
        ontId,
        clientIp: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
        reason: req.body?.reason || 'Manual disable from CMS'
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      invalidateTargetCache(nodeId, ontId, req.ispId);
      return res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = {
  proxyRouter,
  subdomainProxyMiddleware,
  apiRouter,
  handleOntProxyRequest
};

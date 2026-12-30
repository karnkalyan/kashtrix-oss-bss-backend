const { getOntProxyConfig } = require('../config/ontProxy.config');

// Common ONT/CPE JavaScript & CGI paths (Huawei HS8145C5, ZTE, Nokia/ALU, BDCOM, Boa/GoAhead)
const ONT_JS_ENDPOINT_PATTERN =
  /(["'])(\/(?:login\.cgi|logout\.cgi|asp\/|html\/|resource\/|CustomApp\/|boaform\/|cgi-bin\/|goform\/)[^"'\\\r\n]*)/g;

const HTML_ATTR_PATTERN =
  /(\b(?:href|src|action|data-src|formaction|poster)\s*=\s*)(["'])(\/[^"'<>]*)\2/gi;

const HTML_META_REFRESH_PATTERN =
  /(http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["']?\d+\s*;\s*url=)(\/[^"'\s>]*)/gi;

const CSS_URL_PATTERN =
  /url\(\s*(["']?)(\/[^)"'\s]+)\1\s*\)/gi;

const CSS_IMPORT_PATTERN =
  /(@import\s+)(["'])(\/[^"']+)\2/gi;

/**
 * Builds routing context for subpath mode (default) or future wildcard subdomain mode.
 * Example subdomain pattern: `2-1238.ont.yourdomain.com`
 */
function buildProxyRouteContext(req, nodeId, ontId) {
  const cfg = getOntProxyConfig();
  const safeNode = encodeURIComponent(String(nodeId));
  const safeOnt = encodeURIComponent(String(ontId));

  if (cfg.mode === 'subdomain' && cfg.subdomainBase) {
    const label = `${String(nodeId)}-${String(ontId)}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const host = `${label}.${cfg.subdomainBase}`;
    const scheme = req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').startsWith('https')
      ? 'https'
      : 'http';
    return {
      mode: 'subdomain',
      proxyPrefix: '',
      baseHref: '/',
      cookiePath: '/',
      launchUrl: `${scheme}://${host}/`
    };
  }

  const proxyPrefix = `${cfg.basePath}/${safeNode}/${safeOnt}`;
  const baseHref = `${proxyPrefix}/`;
  const launchUrl = cfg.publicBaseUrl ? `${cfg.publicBaseUrl}${baseHref}` : baseHref;

  return {
    mode: 'subpath',
    proxyPrefix,
    baseHref,
    cookiePath: baseHref,
    launchUrl
  };
}

/**
 * Parses wildcard subdomain host (e.g. `2-1238.ont.yourdomain.com`) when subdomain mode is active.
 */
function parseSubdomainTarget(hostHeader) {
  const cfg = getOntProxyConfig();
  if (cfg.mode !== 'subdomain' || !cfg.subdomainBase) return null;
  const host = String(hostHeader || '').split(':')[0].trim().toLowerCase();
  const suffix = `.${cfg.subdomainBase}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!label || label.includes('.')) return null;
  const dashIdx = label.indexOf('-');
  if (dashIdx <= 0 || dashIdx === label.length - 1) return null;
  return {
    nodeId: label.slice(0, dashIdx),
    ontId: label.slice(dashIdx + 1)
  };
}

function shouldSkipPathRewrite(pathValue, proxyPrefix) {
  if (!pathValue || !pathValue.startsWith('/')) return true;
  // Do not touch protocol-relative URLs like //cdn.example.com
  if (pathValue.startsWith('//')) return true;
  // Avoid double prefixing
  if (proxyPrefix && (pathValue === proxyPrefix || pathValue.startsWith(`${proxyPrefix}/`))) {
    return true;
  }
  return false;
}

function prefixRootPath(pathValue, proxyPrefix) {
  if (!proxyPrefix || shouldSkipPathRewrite(pathValue, proxyPrefix)) {
    return pathValue;
  }
  return `${proxyPrefix}${pathValue}`;
}

function rewriteJsContent(js, proxyPrefix) {
  if (!proxyPrefix || !js) return js;
  return js.replace(ONT_JS_ENDPOINT_PATTERN, (match, quote, pathValue) => {
    if (shouldSkipPathRewrite(pathValue, proxyPrefix)) return match;
    return `${quote}${proxyPrefix}${pathValue}`;
  });
}

function rewriteCssContent(css, proxyPrefix) {
  if (!proxyPrefix || !css) return css;
  let out = css.replace(CSS_URL_PATTERN, (match, quote, pathValue) => {
    if (shouldSkipPathRewrite(pathValue, proxyPrefix)) return match;
    return `url(${quote}${proxyPrefix}${pathValue}${quote})`;
  });
  out = out.replace(CSS_IMPORT_PATTERN, (match, prefix, quote, pathValue) => {
    if (shouldSkipPathRewrite(pathValue, proxyPrefix)) return match;
    return `${prefix}${quote}${proxyPrefix}${pathValue}${quote}`;
  });
  return out;
}

/**
 * Tiny client-side interceptor injected into proxied HTML so dynamic XHR/fetch/redirects
 * initiated by router JS stay scoped under `/router-proxy/:nodeId/:ontId/`.
 */
function buildClientInterceptorScript(proxyPrefix) {
  if (!proxyPrefix) return '';
  const escaped = JSON.stringify(proxyPrefix);
  return `<script data-kx-ont-proxy="1">(function(){var P=${escaped};function rw(u){if(typeof u!=="string")return u;if(!u||u[0]!=="/"||u[1]==="/")return u;if(u===P||u.indexOf(P+"/")===0)return u;return P+u;}if(window.fetch){var _f=window.fetch;window.fetch=function(i,n){try{if(typeof i==="string"){i=rw(i);}else if(i&&typeof i.url==="string"){var nu=rw(i.url);if(nu!==i.url){i=new Request(nu,i);}}}catch(e){}return _f.call(this,i,n);};}if(window.XMLHttpRequest){var _o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){try{if(typeof u==="string"){arguments[1]=rw(u);}}catch(e){}return _o.apply(this,arguments);};}})();</script>`;
}

function rewriteHtmlContent(html, proxyPrefix, targetOrigin = '') {
  if (!proxyPrefix || !html) return html;

  let out = html;

  // Rewrite absolute URLs pointing directly at the target ONT origin
  if (targetOrigin) {
    const escapedOrigin = targetOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const originRe = new RegExp(`(["'])${escapedOrigin}(\\/[^"'<>\\s]*)`, 'gi');
    out = out.replace(originRe, (match, quote, relPath) => {
      if (shouldSkipPathRewrite(relPath, proxyPrefix)) return match;
      return `${quote}${proxyPrefix}${relPath}`;
    });
  }

  // Rewrite HTML attributes (href, src, action, etc.)
  out = out.replace(HTML_ATTR_PATTERN, (match, attrStart, quote, pathValue) => {
    if (shouldSkipPathRewrite(pathValue, proxyPrefix)) return match;
    return `${attrStart}${quote}${proxyPrefix}${pathValue}${quote}`;
  });

  // Rewrite meta refresh root-relative URLs
  out = out.replace(HTML_META_REFRESH_PATTERN, (match, start, pathValue) => {
    if (shouldSkipPathRewrite(pathValue, proxyPrefix)) return match;
    return `${start}${proxyPrefix}${pathValue}`;
  });

  // Rewrite inline CSS url(/...) and @import "/..."
  out = rewriteCssContent(out, proxyPrefix);

  // Rewrite common ONT JS endpoint literals inside inline <script> blocks / attributes
  out = rewriteJsContent(out, proxyPrefix);

  // Inject lightweight client-side XHR/fetch interceptor right after <head>
  const interceptor = buildClientInterceptorScript(proxyPrefix);
  if (interceptor && !out.includes('data-kx-ont-proxy="1"')) {
    if (/<head(\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${interceptor}`);
    } else {
      out = `${interceptor}${out}`;
    }
  }

  return out;
}

/**
 * Rewrites upstream redirect Location header for 301/302/303/307/308 responses.
 */
function rewriteLocationHeader(locationValue, proxyPrefix, target) {
  if (!locationValue || !proxyPrefix) return locationValue;
  const raw = String(locationValue).trim();
  if (!raw) return raw;

  // Root-relative path
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return prefixRootPath(raw, proxyPrefix);
  }

  // Absolute URL matching target ONT origin (or same host with default port)
  try {
    const parsed = new URL(raw);
    const sameHost = parsed.hostname.toLowerCase() === String(target.host || '').toLowerCase();
    const targetDefaultPort = target.protocol === 'https' ? 443 : 80;
    const parsedDefaultPort = parsed.protocol === 'https:' ? 443 : 80;
    const parsedPort = parsed.port ? Number(parsed.port) : parsedDefaultPort;
    const targetPort = target.port ? Number(target.port) : targetDefaultPort;

    if (sameHost && parsedPort === targetPort) {
      const rel = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
      return prefixRootPath(rel, proxyPrefix);
    }
  } catch {
    // Non-URL relative redirect (e.g. "login.asp") — leave untouched so trailing slash resolves it
  }

  return raw;
}

/**
 * Rewrites Set-Cookie headers:
 * - Removes Domain attribute
 * - Removes Secure attribute when client is accessing over HTTP
 * - Scopes Path to `/router-proxy/:nodeId/:ontId/`
 * - Does NOT force HttpOnly on upstream ONT cookies
 */
function rewriteSetCookieHeaders(setCookieHeader, cookiePath, isClientOverHttps) {
  if (!setCookieHeader) return [];
  const rawList = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const targetPath = cookiePath || '/';

  return rawList
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((cookieStr) => {
      const parts = cookieStr.split(';').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) return '';
      const nameValue = parts[0];
      const attrs = [];
      let hasPath = false;

      for (let i = 1; i < parts.length; i += 1) {
        const attr = parts[i];
        const lower = attr.toLowerCase();
        if (lower.startsWith('domain=')) {
          continue;
        }
        if (lower === 'secure' && !isClientOverHttps) {
          continue;
        }
        if (lower.startsWith('path=')) {
          attrs.push(`Path=${targetPath}`);
          hasPath = true;
          continue;
        }
        attrs.push(attr);
      }

      if (!hasPath) {
        attrs.push(`Path=${targetPath}`);
      }

      return [nameValue, ...attrs].join('; ');
    })
    .filter(Boolean);
}

/**
 * Determines which text content types should be rewritten vs passed through untouched.
 */
function classifyContentType(contentTypeHeader) {
  const ct = String(contentTypeHeader || '').split(';')[0].trim().toLowerCase();
  if (!ct) return 'binary';
  if (ct === 'text/html' || ct === 'application/xhtml+xml') return 'html';
  if (ct === 'text/css') return 'css';
  if (
    ct === 'application/javascript' ||
    ct === 'text/javascript' ||
    ct === 'application/x-javascript' ||
    ct === 'application/ecmascript'
  ) {
    return 'js';
  }
  return 'binary';
}

function rewriteResponseBody(kind, bodyText, proxyPrefix, targetOrigin) {
  if (kind === 'html') return rewriteHtmlContent(bodyText, proxyPrefix, targetOrigin);
  if (kind === 'css') return rewriteCssContent(bodyText, proxyPrefix);
  if (kind === 'js') return rewriteJsContent(bodyText, proxyPrefix);
  return bodyText;
}

/**
 * Rewrites upstream Referer header to match the target ONT origin (anti-CSRF compliance).
 */
function rewriteRefererHeader(refererHeader, proxyPrefix, targetOrigin) {
  if (!refererHeader) return targetOrigin ? `${targetOrigin}/` : undefined;
  try {
    const parsed = new URL(String(refererHeader));
    let pathname = parsed.pathname || '/';
    if (proxyPrefix && pathname.startsWith(proxyPrefix)) {
      pathname = pathname.slice(proxyPrefix.length) || '/';
      if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    }
    return `${targetOrigin}${pathname}${parsed.search || ''}`;
  } catch {
    return `${targetOrigin}/`;
  }
}

module.exports = {
  buildProxyRouteContext,
  parseSubdomainTarget,
  rewriteHtmlContent,
  rewriteCssContent,
  rewriteJsContent,
  rewriteLocationHeader,
  rewriteSetCookieHeaders,
  classifyContentType,
  rewriteResponseBody,
  rewriteRefererHeader
};

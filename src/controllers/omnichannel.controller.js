const omnichannel = require('../services/kashtrix-ai-omnichannel.service');
const connectors = require('../services/omnichannel-connectors.service');

async function getSettings(req, res, next) {
  try {
    const data = await omnichannel.getOmnichannelSettings(req.ispId, { includeSecrets: false });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function updateSettings(req, res, next) {
  try {
    const data = await omnichannel.saveOmnichannelSettings(req.ispId, req.body || {});
    if (req.body?.telegram) {
      await connectors.syncTelegramPolling(req.ispId).catch(() => null);
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function getSessions(req, res, next) {
  try {
    res.json({ success: true, data: omnichannel.listActiveSessions(req.ispId) });
  } catch (err) {
    next(err);
  }
}

async function resetChannelSession(req, res, next) {
  try {
    const { channel = 'PORTAL', senderKey = '' } = req.body || {};
    const ok = omnichannel.resetSession(req.ispId, channel, senderKey);
    res.json({ success: true, removed: ok });
  } catch (err) {
    next(err);
  }
}

async function registerViberWebhook(req, res, next) {
  try {
    const origin = req.body?.baseUrl || `${req.protocol}://${req.get('host')}`;
    const webhookUrl = req.body?.webhookUrl || `${origin.replace(/\/+$/, '')}/omnichannel/webhook/viber/${req.ispId}`;
    const data = await connectors.setViberWebhook(req.ispId, webhookUrl);
    res.json({ success: true, webhookUrl, data });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
}

async function registerTelegramWebhook(req, res, next) {
  try {
    const origin = req.body?.baseUrl || `${req.protocol}://${req.get('host')}`;
    const webhookUrl = req.body?.webhookUrl || `${origin.replace(/\/+$/, '')}/omnichannel/webhook/telegram/${req.ispId}`;
    const data = await connectors.setTelegramWebhook(req.ispId, webhookUrl);
    res.json({ success: true, webhookUrl, data });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
}

async function getFacebookOauthUrl(req, res, next) {
  try {
    const origin = req.query.baseUrl || `${req.protocol}://${req.get('host')}`;
    const redirectUri = req.query.redirectUri || `${String(origin).replace(/\/+$/, '')}/omnichannel/facebook/callback`;
    const clientOrigin = req.query.clientOrigin || process.env.CLIENT_URL || 'http://localhost:3000';
    const mode = req.query.mode === 'whatsapp' ? 'whatsapp' : 'page';
    const url = await connectors.buildFacebookLoginUrl(req.ispId, redirectUri, { mode, clientOrigin });
    res.json({ success: true, url, redirectUri, mode });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
}

async function exchangeFacebookToken(req, res, next) {
  try {
    const data = await connectors.completeFacebookConnection(req.ispId, req.body || {});
    res.json({ success: true, data });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
}

async function facebookOauthCallback(req, res) {
  const { code, state, error, error_description } = req.query || {};
  let clientOrigin = process.env.CLIENT_URL || 'http://localhost:3000';
  let decoded = {};
  try {
    decoded = JSON.parse(Buffer.from(String(state || ''), 'base64url').toString('utf8'));
    if (decoded.clientOrigin) clientOrigin = decoded.clientOrigin;
  } catch {}
  const returnUrl = `${String(clientOrigin).replace(/\/+$/, '')}/master-settings`;

  const renderResultPage = ({ ok, title, subtitle, payload }) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;background:#f8fafc;margin:0;color:#0f172a}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;max-width:460px;width:90%;box-shadow:0 10px 30px rgba(0,0,0,.06);text-align:center}
h2{margin:0 0 8px;font-size:18px;color:${ok ? '#059669' : '#dc2626'}}p{margin:0 0 18px;font-size:14px;color:#475569;line-height:1.5}
.btn{display:inline-block;padding:10px 18px;border-radius:10px;background:#1877F2;color:#fff;text-decoration:none;font-size:13px;font-weight:600;border:0;cursor:pointer}</style>
</head><body><div class="card"><h2>${title}</h2><p>${subtitle}</p>
<button class="btn" onclick="window.close();location.href=${JSON.stringify(returnUrl)}">Back to Kashtrix Settings</button></div>
<script>
try { if (window.opener) { window.opener.postMessage(${JSON.stringify(payload)}, '*'); setTimeout(() => window.close(), 600); } } catch (e) {}
</script></body></html>`;

  if (error) {
    return res.status(400).send(renderResultPage({
      ok: false,
      title: 'Facebook Authorization Cancelled / Error',
      subtitle: String(error_description || error),
      payload: { type: 'kashtrix-fb-oauth', success: false, error: String(error_description || error) }
    }));
  }
  try {
    const mode = decoded.mode === 'whatsapp' ? 'whatsapp' : 'page';
    const data = await connectors.completeFacebookConnection(decoded.ispId, {
      code: String(code || ''),
      redirectUri: decoded.redirectUri,
      mode
    });
    const waSafe = data.whatsapp ? {
      wabaId: data.whatsapp.wabaId,
      phoneNumberId: data.whatsapp.phoneNumberId,
      displayPhoneNumber: data.whatsapp.displayPhoneNumber,
      isSandbox: Boolean(data.whatsapp.isSandbox),
      availableNumbers: data.whatsapp.availableNumbers || []
    } : null;
    const summaryText = mode === 'whatsapp'
      ? `Connected WhatsApp: ${waSafe?.displayPhoneNumber || waSafe?.phoneNumberId}. Available numbers: ${(waSafe?.availableNumbers || []).map(n => n.displayPhoneNumber).join(', ') || '1'}.`
      : `Connected Facebook Page: ${data.selectedPage?.name || 'Page'}${data.selectedPage?.igUsername ? ` & Instagram @${data.selectedPage.igUsername}` : ''}.`;
    return res.send(renderResultPage({
      ok: true,
      title: 'Meta Account Connected!',
      subtitle: `${summaryText} You can close this window and return to Kashtrix Settings.`,
      payload: { type: 'kashtrix-fb-oauth', mode, success: true, selectedPage: data.selectedPage || null, whatsapp: waSafe }
    }));
  } catch (err) {
    return res.status(400).send(renderResultPage({
      ok: false,
      title: 'Meta Connection Failed',
      subtitle: String(err.message),
      payload: { type: 'kashtrix-fb-oauth', success: false, error: String(err.message) }
    }));
  }
}

async function portalChat(req, res, next) {
  try {
    const { message, customerId = null, username = '' } = req.body || {};
    if (!String(message || '').trim()) {
      return res.status(400).json({ success: false, message: 'Message is required' });
    }
    const senderKey = `portal_u${req.user.id}`;
    if (username) {
      omnichannel.selectSessionUsername(req.ispId, 'PORTAL', senderKey, username);
    }
    const outcome = await omnichannel.handleIncomingMessage({
      ispId: req.ispId,
      channel: 'PORTAL',
      senderKey,
      senderName: req.user?.name || '',
      phone: req.user?.phone || '',
      email: req.user?.email || '',
      customerId: customerId || req.user?.customerId || null,
      portalUserId: req.user.id,
      text: String(message),
      bypassGreetingMenu: true
    });
    res.json({ success: true, data: outcome });
  } catch (err) {
    next(err);
  }
}

async function testInboundSimulation(req, res, next) {
  try {
    const { channel = 'WHATSAPP', senderKey = '9800000000', phone = '', text = 'Hi', senderName = '' } = req.body || {};
    const outcome = await omnichannel.handleIncomingMessage({
      ispId: req.ispId,
      channel: String(channel).toUpperCase(),
      senderKey,
      phone: phone || senderKey,
      senderName,
      text,
      bypassGreetingMenu: true
    });
    res.json({ success: true, data: outcome });
  } catch (err) {
    next(err);
  }
}

async function viberWebhook(req, res) {
  try {
    const result = await connectors.handleViberWebhook(req.params.ispId, req.body || {});
    res.status(200).json({ status: 0, status_message: 'ok', result });
  } catch (err) {
    res.status(200).json({ status: 0, status_message: err.message });
  }
}

async function telegramWebhook(req, res) {
  try {
    await connectors.handleTelegramUpdate(req.params.ispId, req.body || {});
    res.status(200).json({ ok: true });
  } catch (err) {
    res.status(200).json({ ok: false, error: err.message });
  }
}

async function verifyMetaWebhook(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token) {
    const expected = process.env.META_VERIFY_TOKEN || 'kashtrix_meta_verify';
    if (token === expected) {
      return res.status(200).send(challenge);
    }
    const rows = await req.prisma.iSPSettings.findMany({ where: { key: 'kashtrixOmnichannelConfig' } }).catch(() => []);
    for (const r of rows) {
      try {
        const cfg = JSON.parse(r.value || '{}');
        if (cfg?.facebook?.verifyToken === token) {
          return res.status(200).send(challenge);
        }
      } catch {}
    }
  }
  return res.sendStatus(403);
}

async function receiveMetaWebhook(req, res) {
  try {
    await connectors.handleMetaWebhook(req.body || {});
    res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    res.status(200).send('EVENT_RECEIVED');
  }
}

module.exports = {
  getSettings,
  updateSettings,
  getSessions,
  resetChannelSession,
  registerViberWebhook,
  registerTelegramWebhook,
  getFacebookOauthUrl,
  exchangeFacebookToken,
  facebookOauthCallback,
  portalChat,
  testInboundSimulation,
  viberWebhook,
  telegramWebhook,
  verifyMetaWebhook,
  receiveMetaWebhook
};

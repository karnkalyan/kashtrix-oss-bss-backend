const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const omnichannel = require('./kashtrix-ai-omnichannel.service');

const prisma = new PrismaClient();
const GRAPH_API = 'https://graph.facebook.com/v21.0';
const TELEGRAM_POLLING_HANDLES = new Map();

/**
 * Resolve ISP ID matching a Meta Page ID or Instagram Business Account ID.
 */
async function findIspByMetaTarget(targetId) {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) return null;
  const rows = await prisma.iSPSettings.findMany({
    where: { key: 'kashtrixOmnichannelConfig' }
  }).catch(() => []);
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.value || '{}');
      if (String(cfg?.facebook?.pageId || '') === cleanId || String(cfg?.instagram?.igAccountId || '') === cleanId) {
        return Number(row.ispId);
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return rows[0]?.ispId ? Number(rows[0].ispId) : null;
}

/**
 * Send outbound message over Viber Bot API.
 */
async function sendViberMessage(botToken, receiverId, text, senderName = 'Kashtrix AI') {
  if (!botToken || !receiverId || !text) return null;
  const response = await axios.post(
    'https://chatapi.viber.com/pa/send_message',
    {
      receiver: String(receiverId),
      min_api_version: 1,
      sender: { name: String(senderName || 'Kashtrix AI').slice(0, 28) },
      type: 'text',
      text: String(text).slice(0, 6900)
    },
    {
      headers: { 'X-Viber-Auth-Token': String(botToken).trim(), 'Content-Type': 'application/json' },
      timeout: 15000
    }
  );
  return response.data;
}

async function setViberWebhook(ispId, webhookUrl) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  const token = cfg.viber?.botToken;
  if (!token) throw new Error('Viber Bot Token is required before registering webhook.');
  const response = await axios.post(
    'https://chatapi.viber.com/pa/set_webhook',
    { url: webhookUrl, event_types: ['delivered', 'seen', 'failed', 'subscribed', 'unsubscribed', 'conversation_started'] },
    { headers: { 'X-Viber-Auth-Token': token, 'Content-Type': 'application/json' }, timeout: 15000 }
  );
  if (response.data?.status !== 0) {
    throw new Error(response.data?.status_message || 'Viber rejected set_webhook request');
  }
  await omnichannel.saveOmnichannelSettings(ispId, { viber: { webhookUrl } });
  return response.data;
}

/**
 * Handle inbound Viber webhook payload.
 */
async function handleViberWebhook(ispId, payload = {}) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  if (!cfg.viber?.enabled || !cfg.viber?.botToken) {
    return { handled: false, reason: 'viber_disabled' };
  }
  const event = String(payload.event || '').toLowerCase();
  if (event === 'webhook') {
    return { handled: true, status: 0 };
  }

  let senderId = '';
  let senderName = '';
  let text = '';

  if (event === 'conversation_started') {
    senderId = payload.user?.id || '';
    senderName = payload.user?.name || '';
    text = payload.context || 'Hi';
  } else if (event === 'message') {
    senderId = payload.sender?.id || '';
    senderName = payload.sender?.name || '';
    text = payload.message?.text || payload.message?.type || 'Hi';
  } else {
    return { handled: false, reason: `ignored_event_${event}` };
  }

  if (!senderId) return { handled: false, reason: 'missing_sender' };

  const outcome = await omnichannel.handleIncomingMessage({
    ispId: Number(ispId),
    channel: 'VIBER',
    senderKey: senderId,
    senderName,
    text
  });
  if (outcome?.handled && outcome.reply) {
    await sendViberMessage(cfg.viber.botToken, senderId, outcome.reply, cfg.viber.botName || cfg.brandName);
  }
  return outcome;
}

/**
 * Send outbound message over Telegram Bot API.
 */
async function sendTelegramMessage(botToken, chatId, text) {
  if (!botToken || !chatId || !text) return null;
  const response = await axios.post(
    `https://api.telegram.org/bot${String(botToken).trim()}/sendMessage`,
    { chat_id: chatId, text: String(text).slice(0, 4096) },
    { timeout: 15000 }
  );
  return response.data;
}

async function setTelegramWebhook(ispId, webhookUrl) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  const token = cfg.telegram?.botToken;
  if (!token) throw new Error('Telegram Bot Token is required before registering webhook.');
  const response = await axios.post(
    `https://api.telegram.org/bot${token.trim()}/setWebhook`,
    { url: webhookUrl },
    { timeout: 15000 }
  );
  if (!response.data?.ok) {
    throw new Error(response.data?.description || 'Telegram setWebhook failed');
  }
  await omnichannel.saveOmnichannelSettings(ispId, { telegram: { webhookUrl } });
  return response.data;
}

/**
 * Handle inbound Telegram Update JSON (from webhook or getUpdates polling).
 */
async function handleTelegramUpdate(ispId, update = {}) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  if (!cfg.telegram?.enabled || !cfg.telegram?.botToken) {
    return { handled: false, reason: 'telegram_disabled' };
  }
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat?.id) return { handled: false, reason: 'non_message_update' };

  const chatId = String(msg.chat.id);
  const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() || msg.from?.username || '';
  const sharedPhone = msg.contact?.phone_number || '';
  const rawText = msg.text || (sharedPhone ? sharedPhone : '');
  if (!rawText) return { handled: false, reason: 'empty_text' };

  const outcome = await omnichannel.handleIncomingMessage({
    ispId: Number(ispId),
    channel: 'TELEGRAM',
    senderKey: chatId,
    senderName,
    phone: sharedPhone,
    text: rawText
  });

  if (outcome?.handled && outcome.reply) {
    await sendTelegramMessage(cfg.telegram.botToken, chatId, outcome.reply);
  }
  return outcome;
}

/**
 * Start/stop lightweight Telegram long-polling when webhook isn't reachable on localhost.
 */
async function syncTelegramPolling(ispId) {
  const key = Number(ispId);
  const existing = TELEGRAM_POLLING_HANDLES.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    TELEGRAM_POLLING_HANDLES.delete(key);
  }

  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  if (!cfg.telegram?.enabled || !cfg.telegram?.pollingEnabled || !cfg.telegram?.botToken) {
    return { polling: false };
  }

  const state = { offset: 0, timer: null, stopped: false };
  TELEGRAM_POLLING_HANDLES.set(key, state);

  const poll = async () => {
    if (state.stopped) return;
    try {
      const res = await axios.get(`https://api.telegram.org/bot${cfg.telegram.botToken.trim()}/getUpdates`, {
        params: { offset: state.offset, timeout: 10 },
        timeout: 15000
      });
      const updates = Array.isArray(res.data?.result) ? res.data.result : [];
      for (const upd of updates) {
        state.offset = Math.max(state.offset, Number(upd.update_id || 0) + 1);
        await handleTelegramUpdate(ispId, upd).catch((e) => console.error('[Telegram Poll Handle Error]:', e.message));
      }
    } catch (err) {
      if (err.response?.status === 401 || err.response?.status === 404) {
        state.stopped = true;
        return;
      }
    }
    if (!state.stopped) {
      state.timer = setTimeout(poll, 2500);
      if (typeof state.timer.unref === 'function') state.timer.unref();
    }
  };

  state.timer = setTimeout(poll, 1000);
  if (typeof state.timer.unref === 'function') state.timer.unref();
  return { polling: true };
}

/**
 * Send outbound message to Facebook Messenger or Instagram DM via Graph API v21.
 */
async function sendMetaDirectMessage(pageAccessToken, recipientId, text) {
  if (!pageAccessToken || !recipientId || !text) return null;
  const response = await axios.post(
    `${GRAPH_API}/me/messages`,
    {
      recipient: { id: String(recipientId) },
      messaging_type: 'RESPONSE',
      message: { text: String(text).slice(0, 1950) }
    },
    {
      params: { access_token: pageAccessToken },
      timeout: 15000
    }
  );
  return response.data;
}

/**
 * Build Login with Facebook OAuth URL for connecting Facebook Pages, Instagram Business, or Official WhatsApp Cloud API.
 */
async function buildFacebookLoginUrl(ispId, redirectUri, { mode = 'page', clientOrigin = '' } = {}) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  const appId = cfg.facebook?.appId || process.env.FACEBOOK_APP_ID;
  if (!appId) {
    throw new Error('Please configure your Facebook App ID first before starting Login with Facebook.');
  }
  const cleanMode = mode === 'whatsapp' ? 'whatsapp' : 'page';
  const state = Buffer.from(JSON.stringify({ ispId: Number(ispId), redirectUri, mode: cleanMode, clientOrigin })).toString('base64url');
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    state,
    auth_type: 'rerequest'
  });

  const configId = cleanMode === 'whatsapp'
    ? (cfg.facebook?.whatsappConfigId || process.env.META_WHATSAPP_CONFIG_ID || '')
    : (cfg.facebook?.loginConfigId || process.env.META_LOGIN_CONFIG_ID || '');

  if (configId) {
    params.set('config_id', String(configId).trim());
    params.set('response_type', 'code');
    params.set('override_default_response_type', 'true');
  } else if (cleanMode === 'whatsapp') {
    params.set('scope', 'whatsapp_business_management,whatsapp_business_messaging,business_management');
  } else {
    // Never send deprecated `instagram_basic`; only request `instagram_manage_messages` if explicitly enabled
    const scopes = ['pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'pages_read_engagement', 'business_management', 'public_profile'];
    if (cfg.facebook?.includeInstagramScope) {
      scopes.push('instagram_manage_messages');
    }
    params.set('scope', scopes.join(','));
  }

  return `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`;
}

/**
 * Exchange Facebook OAuth code or short-lived token, inspect managed Pages + linked Instagram Business accounts
 * OR WhatsApp Business Accounts (WABA) + Phone Numbers, subscribe webhooks, and persist credentials per ISP.
 */
async function completeFacebookConnection(ispId, { code = '', redirectUri = '', userAccessToken = '', selectedPageId = '', mode = 'page' } = {}) {
  const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
  const appId = cfg.facebook?.appId || process.env.FACEBOOK_APP_ID;
  const appSecret = cfg.facebook?.appSecret || process.env.FACEBOOK_APP_SECRET;

  let resolvedUserToken = String(userAccessToken || '').trim();
  if (!resolvedUserToken && code) {
    if (!appId || !appSecret) throw new Error('Facebook App ID and App Secret are required to exchange OAuth code.');
    const tokenRes = await axios.get(`${GRAPH_API}/oauth/access_token`, {
      params: {
        client_id: appId,
        redirect_uri: redirectUri,
        client_secret: appSecret,
        code
      },
      timeout: 15000
    });
    resolvedUserToken = tokenRes.data?.access_token;
  }

  if (!resolvedUserToken) {
    throw new Error('No Facebook access token or authorization code received.');
  }

  // Upgrade to long-lived user token when appId + appSecret are configured
  if (appId && appSecret) {
    try {
      const longRes = await axios.get(`${GRAPH_API}/oauth/access_token`, {
        params: {
          grant_type: 'fb_exchange_token',
          client_id: appId,
          client_secret: appSecret,
          fb_exchange_token: resolvedUserToken
        },
        timeout: 15000
      });
      if (longRes.data?.access_token) resolvedUserToken = longRes.data.access_token;
    } catch {
      // proceed with original token if already long-lived
    }
  }

  if (mode === 'whatsapp') {
    const wabaMap = new Map();
    const addWaba = (id, name = '') => {
      const clean = String(id || '').trim();
      if (clean && !wabaMap.has(clean)) wabaMap.set(clean, name || clean);
    };

    // 1) Inspect granular_scopes from debug_token (works directly with Embedded Signup)
    if (appId && appSecret) {
      const dbgRes = await axios.get(`${GRAPH_API}/debug_token`, {
        params: { input_token: resolvedUserToken, access_token: `${appId}|${appSecret}` },
        timeout: 10000
      }).catch(() => null);
      const granular = dbgRes?.data?.data?.granular_scopes || [];
      for (const gs of granular) {
        if (['whatsapp_business_management', 'whatsapp_business_messaging'].includes(gs.scope) && Array.isArray(gs.target_ids)) {
          for (const id of gs.target_ids) addWaba(id);
        }
      }
    }

    // 2) Inspect all Businesses -> owned & client WhatsApp Business Accounts
    const bizRes = await axios.get(`${GRAPH_API}/me/businesses`, {
      params: { access_token: resolvedUserToken },
      timeout: 10000
    }).catch(() => null);
    const businesses = Array.isArray(bizRes?.data?.data) ? bizRes.data.data : [];
    for (const biz of businesses) {
      const [ownedRes, clientRes] = await Promise.all([
        axios.get(`${GRAPH_API}/${biz.id}/owned_whatsapp_business_accounts`, { params: { access_token: resolvedUserToken }, timeout: 10000 }).catch(() => null),
        axios.get(`${GRAPH_API}/${biz.id}/client_whatsapp_business_accounts`, { params: { access_token: resolvedUserToken }, timeout: 10000 }).catch(() => null)
      ]);
      for (const w of [...(ownedRes?.data?.data || []), ...(clientRes?.data?.data || [])]) {
        if (w?.id) addWaba(w.id, w.name || biz.name || w.id);
      }
    }

    if (!wabaMap.size) {
      throw new Error('No WhatsApp Business Account (WABA) was returned. Ensure WhatsApp product & whatsapp_business_management permissions are granted on your Meta App.');
    }

    const availableNumbers = [];
    for (const [wId, wName] of wabaMap.entries()) {
      const phoneRes = await axios.get(`${GRAPH_API}/${wId}/phone_numbers`, {
        params: { access_token: resolvedUserToken },
        timeout: 10000
      }).catch(() => null);
      const list = Array.isArray(phoneRes?.data?.data) ? phoneRes.data.data : [];
      for (const p of list) {
        if (!p?.id) continue;
        const display = p.display_phone_number || p.verified_name || String(p.id);
        const isMetaSandbox = /^\+?1[\s-]?(218|555)\b/.test(String(display)) || /test\s*number/i.test(String(p.verified_name || ''));
        availableNumbers.push({
          wabaId: wId,
          wabaName: wName,
          phoneNumberId: String(p.id),
          displayPhoneNumber: display,
          verifiedName: p.verified_name || '',
          isSandbox: isMetaSandbox
        });
      }
    }

    if (!availableNumbers.length) {
      throw new Error('WABA was connected, but no verified WhatsApp phone number was found under any linked WABA.');
    }

    // Prefer real non-sandbox numbers (e.g. 9844277077) over Meta's +1 218 / +1 555 test number
    const primary = availableNumbers.find((n) => !n.isSandbox) || availableNumbers[0];

    await axios.post(
      `${GRAPH_API}/${primary.wabaId}/subscribed_apps`,
      {},
      { params: { access_token: resolvedUserToken }, timeout: 10000 }
    ).catch(() => null);

    const whatsappService = require('./whatsapp.service');
    await whatsappService.updateSettings(ispId, {
      enabled: true,
      provider: 'META',
      metaAccountId: primary.wabaId,
      metaPhoneId: primary.phoneNumberId,
      metaToken: resolvedUserToken,
      connectedDisplayPhone: primary.displayPhoneNumber,
      verifiedName: primary.verifiedName || '',
      availableNumbers
    });

    return {
      mode: 'whatsapp',
      whatsapp: {
        wabaId: primary.wabaId,
        phoneNumberId: primary.phoneNumberId,
        displayPhoneNumber: primary.displayPhoneNumber,
        isSandbox: primary.isSandbox,
        availableNumbers,
        accessToken: resolvedUserToken
      }
    };
  }

  const pagesRes = await axios.get(`${GRAPH_API}/me/accounts`, {
    params: {
      fields: 'id,name,access_token,instagram_business_account{id,username}',
      access_token: resolvedUserToken
    },
    timeout: 15000
  });
  const pages = Array.isArray(pagesRes.data?.data) ? pagesRes.data.data : [];
  if (!pages.length) {
    const permsRes = await axios.get(`${GRAPH_API}/me/permissions`, {
      params: { access_token: resolvedUserToken },
      timeout: 10000
    }).catch(() => null);
    const granted = (permsRes?.data?.data || []).filter((p) => p.status === 'granted').map((p) => p.permission);
    throw new Error(
      `No Facebook Pages were returned for this account (Granted permissions: ${granted.join(', ') || 'none'}). ` +
      'Make sure your Facebook account has Admin/Full Control on a Page AND in the Facebook login popup click "Edit Access" to select your Page.'
    );
  }

  const chosen = pages.find((p) => String(p.id) === String(selectedPageId)) || pages[0];
  const igAccount = chosen.instagram_business_account || null;

  // Attempt automatic webhook subscription on the chosen Page
  if (chosen.access_token) {
    await axios.post(
      `${GRAPH_API}/${chosen.id}/subscribed_apps`,
      { subscribed_fields: 'messages,messaging_postbacks' },
      { params: { access_token: chosen.access_token }, timeout: 10000 }
    ).catch(() => null);
  }

  const updated = await omnichannel.saveOmnichannelSettings(ispId, {
    facebook: {
      enabled: true,
      pageId: String(chosen.id),
      pageName: String(chosen.name || 'Facebook Page'),
      pageAccessToken: chosen.access_token || '',
      userAccessToken: resolvedUserToken,
      connectedAt: new Date().toISOString()
    },
    instagram: {
      enabled: Boolean(igAccount?.id),
      igAccountId: igAccount?.id ? String(igAccount.id) : '',
      igUsername: igAccount?.username ? String(igAccount.username) : '',
      pageId: String(chosen.id)
    }
  });

  return {
    mode: 'page',
    settings: updated,
    pages: pages.map((p) => ({
      id: p.id,
      name: p.name,
      igAccountId: p.instagram_business_account?.id || null,
      igUsername: p.instagram_business_account?.username || null
    })),
    selectedPage: {
      id: chosen.id,
      name: chosen.name,
      igAccountId: igAccount?.id || null,
      igUsername: igAccount?.username || null
    }
  };
}

/**
 * Resolve ISP ID matching a WhatsApp Phone Number ID or WABA ID.
 */
async function findIspByWhatsAppMeta(phoneNumberId, wabaId) {
  const keys = [];
  if (phoneNumberId) keys.push({ value: String(phoneNumberId).trim(), prefix: 'whatsappPhoneNumberId:' });
  if (wabaId) keys.push({ value: String(wabaId).trim(), prefix: 'whatsappBusinessAccountId:' });
  for (const item of keys) {
    const row = await prisma.iSPSettings.findFirst({
      where: { key: { startsWith: item.prefix }, value: item.value }
    }).catch(() => null);
    if (row?.ispId) return Number(row.ispId);
  }
  return null;
}

/**
 * Unified Meta Webhook handler supporting Facebook Page Messenger (`object === 'page'`),
 * Instagram Direct Messages (`object === 'instagram'`), and Official WhatsApp Cloud API (`object === 'whatsapp_business_account'`).
 */
async function handleMetaWebhook(body = {}) {
  const objectType = String(body.object || '').toLowerCase();
  if (!['page', 'instagram', 'whatsapp_business_account'].includes(objectType)) {
    return { handled: false, reason: `unsupported_meta_object_${objectType}` };
  }
  const entries = Array.isArray(body.entry) ? body.entry : [];
  const results = [];

  if (objectType === 'whatsapp_business_account') {
    const whatsappService = require('./whatsapp.service');
    for (const entry of entries) {
      const wabaId = entry.id;
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const ch of changes) {
        if (ch.field !== 'messages') continue;
        const val = ch.value || {};
        const phoneNumberId = val.metadata?.phone_number_id || '';
        const ispId = await findIspByWhatsAppMeta(phoneNumberId, wabaId);
        if (!ispId) continue;

        const contacts = Array.isArray(val.contacts) ? val.contacts : [];
        const messages = Array.isArray(val.messages) ? val.messages : [];
        for (const m of messages) {
          const fromPhone = String(m.from || '').replace(/[^0-9]/g, '');
          const textBody = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
          if (!fromPhone || !textBody) continue;
          const contact = contacts.find(c => String(c.wa_id || '').replace(/[^0-9]/g, '') === fromPhone);
          const displayName = contact?.profile?.name || '';

          const saved = await whatsappService.recordChatMessage(ispId, {
            phone: fromPhone,
            body: textBody,
            direction: 'INBOUND',
            provider: 'META',
            messageId: m.id || null,
            displayName
          });
          if (saved && global.wsManager?.broadcastToRoom) {
            global.wsManager.broadcastToRoom(`isp_${ispId}`, 'whatsapp.message.received', {
              ...saved,
              phone: fromPhone,
              displayName
            });
          }
          if (saved) {
            await whatsappService.runAutomation(ispId, fromPhone, textBody).catch((err) => {
              console.error('[Meta WhatsApp Automation Error]:', err.message);
            });
          }
          results.push({ channel: 'WHATSAPP', ispId, fromPhone, handled: Boolean(saved) });
        }
      }
    }
    return { handled: results.length > 0, count: results.length, results };
  }

  for (const entry of entries) {
    const targetId = entry.id;
    const ispId = await findIspByMetaTarget(targetId);
    if (!ispId) continue;

    const cfg = await omnichannel.getOmnichannelSettings(ispId, { includeSecrets: true });
    const channel = objectType === 'instagram' ? 'INSTAGRAM' : 'MESSENGER';
    if (channel === 'INSTAGRAM' && !cfg.instagram?.enabled) continue;
    if (channel === 'MESSENGER' && !cfg.facebook?.enabled) continue;

    const messagingList = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const evt of messagingList) {
      if (evt.message?.is_echo) continue;
      const senderId = evt.sender?.id;
      const text = evt.message?.text || evt.postback?.title || evt.postback?.payload || '';
      if (!senderId || !text) continue;

      const outcome = await omnichannel.handleIncomingMessage({
        ispId,
        channel,
        senderKey: senderId,
        text
      });

      if (outcome?.handled && outcome.reply && cfg.facebook?.pageAccessToken) {
        await sendMetaDirectMessage(cfg.facebook.pageAccessToken, senderId, outcome.reply).catch((err) => {
          console.error(`[${channel} Reply Error]:`, err.response?.data || err.message);
        });
      }
      results.push({ channel, ispId, senderId, handled: Boolean(outcome?.handled) });
    }
  }

  return { handled: results.length > 0, count: results.length, results };
}

module.exports = {
  sendViberMessage,
  setViberWebhook,
  handleViberWebhook,
  sendTelegramMessage,
  setTelegramWebhook,
  handleTelegramUpdate,
  syncTelegramPolling,
  sendMetaDirectMessage,
  buildFacebookLoginUrl,
  completeFacebookConnection,
  handleMetaWebhook,
  findIspByMetaTarget
};

const { PrismaClient } = require('@prisma/client');
const { registry } = require('./ai-executable-tool-registry.service');
const { getProvider } = require('./ai-provider.service');

const prisma = new PrismaClient();
const DEFAULT_SESSION_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes idle timeout
const SESSION_CLEANUP_INTERVAL_MS = 60 * 1000;

/** @type {Map<string, any>} */
const activeSessions = new Map();
/** @type {Map<string, any>} */
const runtimeAdapters = new Map();

const CONFIG_SETTING_KEY = 'kashtrixOmnichannelConfig';

const DEFAULT_OMNICHANNEL_CONFIG = {
  autoSupportEnabled: true,
  brandName: 'Kashtrix AI',
  sessionTimeoutMinutes: 5,
  defaultLanguage: 'en',
  languageMode: 'auto', // 'auto' = match subscriber language (fallback defaultLanguage/en), 'fixed' = always defaultLanguage
  viber: {
    enabled: false,
    botToken: '',
    botName: 'Kashtrix AI Support',
    avatarUrl: '',
    webhookUrl: ''
  },
  telegram: {
    enabled: false,
    botToken: '',
    botUsername: '',
    webhookUrl: '',
    pollingEnabled: false
  },
  facebook: {
    enabled: false,
    appId: '',
    appSecret: '',
    verifyToken: 'kashtrix_meta_verify',
    pageId: '',
    pageName: '',
    pageAccessToken: '',
    userAccessToken: '',
    connectedAt: null
  },
  instagram: {
    enabled: false,
    igAccountId: '',
    igUsername: '',
    pageId: ''
  },
  portal: {
    enabled: true,
    aiFirst: true
  }
};

function deepMergeConfig(base, patch = {}) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = { ...base[k], ...v };
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function maskSecret(val) {
  const s = String(val || '');
  if (!s) return '';
  if (s.length <= 8) return '********';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

/**
 * Load per-ISP omnichannel settings stored cleanly in ISPSettings.
 */
async function getOmnichannelSettings(ispId, { includeSecrets = false } = {}) {
  const row = await prisma.iSPSettings.findFirst({
    where: { ispId: Number(ispId), key: CONFIG_SETTING_KEY }
  }).catch(() => null);

  let parsed = {};
  if (row?.value) {
    try {
      parsed = JSON.parse(row.value);
    } catch {
      parsed = {};
    }
  }
  const merged = deepMergeConfig(DEFAULT_OMNICHANNEL_CONFIG, parsed);
  if (includeSecrets) return merged;

  return {
    ...merged,
    viber: {
      ...merged.viber,
      botTokenConfigured: Boolean(merged.viber?.botToken),
      botToken: merged.viber?.botToken ? '********' : ''
    },
    telegram: {
      ...merged.telegram,
      botTokenConfigured: Boolean(merged.telegram?.botToken),
      botToken: merged.telegram?.botToken ? '********' : ''
    },
    facebook: {
      ...merged.facebook,
      appSecretConfigured: Boolean(merged.facebook?.appSecret),
      appSecret: merged.facebook?.appSecret ? '********' : '',
      pageAccessTokenConfigured: Boolean(merged.facebook?.pageAccessToken),
      pageAccessToken: merged.facebook?.pageAccessToken ? '********' : '',
      userAccessToken: merged.facebook?.userAccessToken ? maskSecret(merged.facebook.userAccessToken) : ''
    }
  };
}

/**
 * Save per-ISP omnichannel settings without overwriting masked secrets.
 */
async function saveOmnichannelSettings(ispId, payload = {}) {
  const current = await getOmnichannelSettings(ispId, { includeSecrets: true });
  const cleanPayload = deepMergeConfig({}, payload);

  const preserveIfMasked = (section, field) => {
    if (cleanPayload[section]?.[field] === '********' || (cleanPayload[section]?.[field] && String(cleanPayload[section][field]).includes('****'))) {
      cleanPayload[section][field] = current[section]?.[field] || '';
    }
  };
  preserveIfMasked('viber', 'botToken');
  preserveIfMasked('telegram', 'botToken');
  preserveIfMasked('facebook', 'appSecret');
  preserveIfMasked('facebook', 'pageAccessToken');
  preserveIfMasked('facebook', 'userAccessToken');

  const next = deepMergeConfig(current, cleanPayload);
  const existing = await prisma.iSPSettings.findFirst({
    where: { ispId: Number(ispId), key: CONFIG_SETTING_KEY }
  }).catch(() => null);

  if (existing) {
    await prisma.iSPSettings.update({
      where: { id: existing.id },
      data: { value: JSON.stringify(next), updatedAt: new Date() }
    });
  } else {
    await prisma.iSPSettings.create({
      data: {
        ispId: Number(ispId),
        key: CONFIG_SETTING_KEY,
        value: JSON.stringify(next),
        description: 'Kashtrix AI Omnichannel Auto-Support & Social Connectors',
        updatedAt: new Date()
      }
    });
  }
  return getOmnichannelSettings(ispId, { includeSecrets: false });
}

function buildSessionKey(ispId, channel, senderKey) {
  return `${Number(ispId)}:${String(channel || 'CHAT').toUpperCase()}:${String(senderKey || '').trim()}`;
}

function cleanupExpiredSessions(now = Date.now()) {
  for (const [key, sess] of activeSessions.entries()) {
    const timeout = sess.timeoutMs || DEFAULT_SESSION_TIMEOUT_MS;
    if (now - sess.lastActivityAt >= timeout) {
      activeSessions.delete(key);
    }
  }
}

const cleanupTimer = setInterval(() => cleanupExpiredSessions(), SESSION_CLEANUP_INTERVAL_MS);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

function normalizePhoneTail(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

const CUSTOMER_LOOKUP_INCLUDE = {
  lead: true,
  connectionUsers: { where: { isDeleted: false } },
  subscribedPkg: { include: { packagePlanDetails: true } },
  customerSubscriptions: {
    orderBy: { id: 'desc' },
    take: 2,
    include: { packagePrice: { include: { packagePlanDetails: true } } }
  }
};

/**
 * Look up registered customer(s) & connection usernames by phone/customerId/userId/handle.
 */
async function lookupSenderAccount(ispId, { phone = '', customerId = null, username = '', email = '', senderName = '' } = {}) {
  const normalizedTail = normalizePhoneTail(phone);
  const candidates = [];

  if (customerId) {
    const c = await prisma.customer.findFirst({
      where: { id: Number(customerId), ispId: Number(ispId), isDeleted: false },
      include: CUSTOMER_LOOKUP_INCLUDE
    }).catch(() => null);
    if (c) candidates.push(c);
  }

  if (!candidates.length && (normalizedTail || email || username)) {
    const orFilters = [];
    if (normalizedTail) {
      orFilters.push({ lead: { phoneNumber: { contains: normalizedTail } } });
      orFilters.push({ lead: { secondaryContactNumber: { contains: normalizedTail } } });
    }
    if (email) {
      orFilters.push({ lead: { email: String(email).trim() } });
    }
    if (username) {
      orFilters.push({ customerUniqueId: String(username).trim() });
      orFilters.push({ connectionUsers: { some: { username: String(username).trim(), isDeleted: false } } });
    }
    if (orFilters.length) {
      const matched = await prisma.customer.findMany({
        where: { ispId: Number(ispId), isDeleted: false, OR: orFilters },
        include: CUSTOMER_LOOKUP_INCLUDE,
        take: 10
      }).catch(() => []);
      candidates.push(...matched);
    }
  }

  const accounts = [];
  const seenUsernames = new Set();
  for (const cust of candidates) {
    const fullName = [cust.lead?.firstName, cust.lead?.middleName, cust.lead?.lastName].filter(Boolean).join(' ').trim() || cust.customerUniqueId || senderName || 'Valued Customer';
    const sub = cust.customerSubscriptions?.[0] || null;
    const planName =
      sub?.packagePrice?.packageName ||
      sub?.packagePrice?.packagePlanDetails?.planName ||
      cust.subscribedPkg?.packageName ||
      cust.subscribedPkg?.packagePlanDetails?.planName ||
      'Internet Plan';
    const connUsers = Array.isArray(cust.connectionUsers) && cust.connectionUsers.length
      ? cust.connectionUsers
      : [{ username: cust.customerUniqueId || `CUST-${cust.id}`, isActive: cust.status === 'active' }];

    for (const cu of connUsers) {
      const uname = String(cu.username || cust.customerUniqueId || `CUST-${cust.id}`).trim();
      const dedupeKey = `${cust.id}:${uname.toLowerCase()}`;
      if (seenUsernames.has(dedupeKey)) continue;
      seenUsernames.add(dedupeKey);
      accounts.push({
        customerId: cust.id,
        customerUniqueId: cust.customerUniqueId,
        fullName,
        phone: cust.lead?.phoneNumber || phone || '',
        email: cust.lead?.email || email || '',
        status: cust.status || 'active',
        username: uname,
        packageName: planName,
        planEnd: sub?.planEnd || null,
        customer: cust
      });
    }
  }

  return {
    registered: accounts.length > 0,
    accounts,
    primaryName: accounts[0]?.fullName || (senderName && senderName !== 'there' ? senderName : '')
  };
}

const LANGUAGE_LABELS = {
  en: 'English',
  ne: 'Nepali',
  mai: 'Maithili',
  bho: 'Bhojpuri',
  hi: 'Hindi',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  ar: 'Arabic',
  bn: 'Bengali',
  ur: 'Urdu',
  zh: 'Chinese',
  ja: 'Japanese',
  pt: 'Portuguese',
  ru: 'Russian'
};

function resolveLanguageLabel(code) {
  const clean = String(code || 'en').trim().toLowerCase();
  return LANGUAGE_LABELS[clean] || String(code || 'English').trim();
}

/**
 * Auto-detect subscriber language across Maithili, Bhojpuri, Nepali, Hindi, English & global languages.
 * Falls back to configured defaultLanguage (default 'en' English, NEVER Hindi unless Hindi was detected/configured).
 */
function detectSubscriberLanguage(rawText = '', defaultLanguage = 'en', languageMode = 'auto') {
  const fallback = String(defaultLanguage || 'en').trim().toLowerCase() || 'en';
  if (String(languageMode || 'auto').toLowerCase() === 'fixed') {
    return fallback;
  }
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();
  if (!text) return fallback;

  // Maithili (Romanized + Devanagari)
  if (/अहाँ|छी|हमरा|कथी|गेलै|अछि|केहन/i.test(text) || /\b(aahan|ahan|chhi|chhiah|hamar|hmra|kaaj|ki\s+haal|gelai|aayal|kathi|maithili|achhi|kehan|bhel|nai\s+chhal)\b/i.test(lower)) {
    return 'mai';
  }
  // Bhojpuri (Romanized + Devanagari)
  if (/रउरा|बानी|नइखे|का हो|रउआ|हमनी|कइसन|बोलऽ/i.test(text) || /\b(raura|rauaa|bhojpuri|bani|naikhe|ka\s+ho|kaisan|batawa|humni|tohar|kare\s+ke\s+ba|ka\s+ba)\b/i.test(lower)) {
    return 'bho';
  }
  // Nepali (Devanagari + Romanized Nepali)
  if (/तपाईं|तपाइ|छैन|मेरो|हाम्रो|गर्नु|होला|कति|भएन|चलेन|हजुर|नेपाली|रिस/i.test(text) || /\b(tapai|tapaiko|hajur|mero|hamro|chha|xa|chhaina|xaina|garnu|garna|parcha|huncha|kati|bhayo|bhayena|chalena|chaldaina|dhilo|nepali|kasto|kina|lagauna|chahiyo|chahinx|chaliracha|kura\s+garna)\b/i.test(lower)) {
    return 'ne';
  }
  // Hindi (Devanagari + Romanized Hindi / Hinglish)
  if (/आप|कृपया|नहीं|मेरा|हमारा|कैसे|क्या|बताइए|बताओ|गुस्सा|हिंदी/i.test(text) || /\b(aap|aapka|kripya|mera|humara|nahi|nhi|hain|hai|kaise|kya|btana|batana|batao|bataiye|karo|karna|gussa|samajh|maafi|kyu|bilkul|jaldi|hindi|paisa|chala)\b/i.test(lower)) {
    return 'hi';
  }
  // Major global scripts & European clues
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[\u0980-\u09FF]/.test(text)) return 'bn';
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh';
  if (/[\u3040-\u30FF]/.test(text)) return 'ja';
  if (/\b(hola|gracias|ayuda|necesito|internet\s+no\s+funciona|factura)\b/i.test(lower)) return 'es';
  if (/\b(bonjour|merci|aide|facture|connexion)\b/i.test(lower)) return 'fr';
  if (/\b(hallo|danke|hilfe|rechnung)\b/i.test(lower)) return 'de';
  // Ambiguous short phrases/numbers fall back to defaultLanguage (English by default)
  return fallback;
}

/**
 * Multilingual NLU + Sentiment & Anger Analyzer (EN / NE / MAI / BHO / HI / Global).
 */
function analyzeNlu(rawText = '', defaultLanguage = 'en', languageMode = 'auto') {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();
  const language = detectSubscriberLanguage(text, defaultLanguage, languageMode);

  const angryRegex = /\b(angry|furious|fed up|worst|useless|stupid|idiot|pathetic|horrible|rubbish|garbage|trash|cheat|scam|nonsense|disgusting|ridiculous|unacceptable|terrible|sucks?|shit|fuck|damn|wtf|hell|gussa|risa|dimag kharab|bakwas|bekaar|kasto naramro|kaam gardaina|thug|loot|pagal|harami|ghatiya|fokat|jhoot|cancel kar|band gar|nakara|naraz)\b/i;
  const capsWords = (text.match(/\b[A-Z]{4,}\b/g) || []).length;
  const exclamations = (text.match(/!/g) || []).length;
  const angry = angryRegex.test(lower) || exclamations >= 3 || (text.length >= 10 && capsWords >= 2);

  let intent = 'MENU_OR_GENERAL';
  if (/^\s*(reset|restart|disconnect|bye|end chat|close session|new chat)\s*$/i.test(lower)) {
    intent = 'END_SESSION';
  } else if (/\b(human|representative|agent|operator|person|manager|call me|phone karo|call karo|baat karna|kura garna|staff|support executive)\b/i.test(lower)) {
    intent = 'HUMAN_ESCALATION';
  } else if (/\b(still\s+not|abhi\s+bhi\s+nahi|ajhai\s+bhayena|not\s+fixed|not\s+resolved|didn'?t\s+work|escalate|open\s+ticket)\b/i.test(lower)) {
    intent = 'FEEDBACK_NEGATIVE';
  } else if (/\b(thanks|thank you|dhanyabad|dhanyawad|resolved|working now|fixed|chalyo|chaliracha|thik bhayo|solve|good|great|ok thanks)\b/i.test(lower)) {
    intent = 'FEEDBACK_POSITIVE';
  } else if (/\b(1|troubleshoot|internet|wifi|wi-fi|net|network|router|onu|ont|slow|down|offline|disconnect|red light|los|ping|speed|buffer|chalena|chaldaina|dhilo)\b/i.test(lower)) {
    intent = 'TROUBLESHOOT';
  } else if (/\b(2|nettv|net tv|iptv|stb|set top|tv|channel|television)\b/i.test(lower)) {
    intent = 'NETTV';
  } else if (/\b(3|accounting|account|bill|billing|invoice|due|balance|payment|pay|renew|recharge|expiry|expire|khalti|esewa|nepalpay|paisa)\b/i.test(lower)) {
    intent = 'ACCOUNTING';
  } else if (/\b(4|sales|new connection|package|plan|plans|price|pricing|upgrade|mbps|lagauna|chahiyo|install|offer)\b/i.test(lower)) {
    intent = 'SALES';
  } else if (/^\s*(hi|hello|hey|namaste|namaskar|salam|good morning|good evening|hii+)\b/i.test(lower)) {
    intent = 'GREETING';
  }

  return {
    text,
    lower,
    language,
    languageLabel: resolveLanguageLabel(language),
    angry,
    intent
  };
}

function localizedText(lang, map) {
  return map[lang] || map.en;
}

function buildCoolDownPrefix(name, angry, language, repeated = false) {
  if (!angry) return '';
  const salutation = name && !['there', 'guest'].includes(String(name).trim().toLowerCase()) ? name : '';
  if (repeated) {
    return localizedText(language, {
      ne: `${salutation ? `${salutation} jyu, ` : ''}Ma tapai sangai chhu ra shantipurna tarikale madad gariraheko chhu. `,
      mai: `${salutation ? `${salutation} ji, ` : ''}Ham ahank sang chhi aa shanti se sahayog kair rahal chhi. `,
      bho: `${salutation ? `${salutation} ji, ` : ''}Ham rauaa ke saath bani aa shanti se madad karat bani. `,
      hi: `${salutation ? `${salutation} ji, ` : ''}Main aapke saath hoon aur bilkul shanti se madad kar raha hoon. `,
      en: `${salutation ? `${salutation}, ` : ''}I'm right here with you and taking care of this calmly step by step. `
    });
  }
  return localizedText(language, {
    ne: `${salutation ? `${salutation} jyu` : 'Namaste'}, tapai ko asubidha ra chinta ma bujhna sakchhu — yesko lagi hami dil dekhi maafi magdachhau. 🙏 Kripaya shanta rahanuhos, tapai ko samasya ahile hamro uchcha prathamikta ma chha ra ma turantai samadhan gariraheko chhu.\n\n`,
    mai: `${salutation ? `${salutation} ji` : 'Pranam'}, ham ahank pareshani bujhi sakait chhi — ei asubidha ke lel dil se kshama mangait chhi. 🙏 Kripaya shant rahu, ahank samasya ab hamar prathamikta par aichh aa turant samadhan karait chhi.\n\n`,
    bho: `${salutation ? `${salutation} ji` : 'Pranam'}, ham rauaa ke pareshani samajh sakat bani — e asuvidha khatir dil se maafi chaahat bani. 🙏 Shant rahi, rauaa ke samasya hamra prathamikta par ba aa abhi thik karawat bani.\n\n`,
    hi: `${salutation ? `${salutation} ji` : 'Namaste'}, main aapki frustration aur narazgi bilkul samajh sakta hoon — is asuvidha ke liye dil se maafi chahta hoon. 🙏 Please thoda shaant rahiye, aapka issue abhi hamari top priority par hai aur main ise turant solve kara raha hoon.\n\n`,
    en: `${salutation || 'Hello'}, I completely understand how frustrating this is, and I sincerely apologize for the inconvenience. 🙏 Please stay calm — your issue is on top priority right now and I'm taking care of it immediately.\n\n`
  });
}

function formatServiceMenu(language, ispName = 'Kashtrix AI') {
  return localizedText(language, {
    ne: [
      `Ma **${ispName}** bata boleko hu — kripaya bhannuhos aaja ma tapai lai kasari sahayog garna sakchhu (number wa samasya lekhnuhos):`,
      `1️⃣ **Troubleshoot / Internet & Wi-Fi** (internet nachalne, slow speed, router check)`,
      `2️⃣ **NetTV / IPTV Support** (TV channels, STB, package check)`,
      `3️⃣ **Accounting & Billing** (bill, due balance, renew / recharge)`,
      `4️⃣ **Sales & New Packages** (plan upgrade, pricing & naya connection)`,
      `5️⃣ **Human Support / Callback**`
    ].join('\n'),
    mai: [
      `Ham **${ispName}** se chhi — kripaya batau aai ham ahank ki madad kair sakait chhi (number ya sawal likhu):`,
      `1️⃣ **Troubleshoot / Internet & Wi-Fi** (internet band, slow speed, router check)`,
      `2️⃣ **NetTV / IPTV Support** (TV channels, STB, recharge)`,
      `3️⃣ **Accounting & Billing** (bill, baki balance, renew)`,
      `4️⃣ **Sales & New Packages** (naya connection, plan upgrade)`,
      `5️⃣ **Human Support / Callback**`
    ].join('\n'),
    bho: [
      `Ham **${ispName}** se bani — batawa aaj ham rauaa ke ka madad kair sakat bani (number ya sawal likhi):`,
      `1️⃣ **Troubleshoot / Internet & Wi-Fi** (net na chalat ho, slow speed, router check)`,
      `2️⃣ **NetTV / IPTV Support** (TV channel, STB, recharge)`,
      `3️⃣ **Accounting & Billing** (bill, baki paisa, renew)`,
      `4️⃣ **Sales & New Packages** (naya connection, plan upgrade)`,
      `5️⃣ **Human Support / Callback**`
    ].join('\n'),
    hi: [
      `Main **${ispName}** se hoon — kripya batayein aaj main aapki kis tarah madad kar sakta hoon (number ya apna sawal likhein):`,
      `1️⃣ **Troubleshoot / Internet & Wi-Fi** (slow net, red light, disconnect)`,
      `2️⃣ **NetTV / IPTV Support** (channels, STB, TV recharge)`,
      `3️⃣ **Accounting & Billing** (bill, due balance, renew / recharge)`,
      `4️⃣ **Sales & Packages** (new connection, plan upgrade)`,
      `5️⃣ **Human Support / Callback**`
    ].join('\n'),
    en: [
      `I'm **${ispName}** — please tell me how I can help you today (reply with a number or describe your issue):`,
      `1️⃣ **Troubleshoot / Internet & Wi-Fi** (no internet, slow speed, router check)`,
      `2️⃣ **NetTV / IPTV Support** (TV channels, STB help, package check)`,
      `3️⃣ **Accounting & Billing** (invoices, balance, expiry & renewal)`,
      `4️⃣ **Sales & New Packages** (upgrades, pricing & new fiber connection)`,
      `5️⃣ **Talk to Human Support** (create priority ticket & callback)`
    ].join('\n')
  });
}

/**
 * Escalate an unresolved omnichannel session to a real CRM Ticket + staff notification.
 */
async function escalateToHumanSupport(ispId, session, reasonSummary) {
  const account = session.selectedAccount || session.accounts?.[0] || null;
  const customerId = account?.customerId || null;
  const customerName = account?.fullName || session.senderName || session.senderKey;
  const contactPhone = account?.phone || (session.channel !== 'PORTAL' ? session.senderKey : '') || null;

  // Reuse an open ticket for the same customer if one exists, otherwise create a fresh Ticket.
  let ticket = customerId
    ? await prisma.ticket.findFirst({
        where: {
          ispId: Number(ispId),
          customerId,
          isDeleted: false,
          status: { in: ['OPEN', 'IN_PROGRESS'] }
        },
        orderBy: { id: 'desc' }
      }).catch(() => null)
    : null;

  const historySummary = (session.history || [])
    .slice(-6)
    .map((h) => `[${h.role.toUpperCase()}] ${h.content}`)
    .join('\n');

  if (!ticket) {
    const ticketNumber = `TKT-${Date.now().toString().slice(-6)}`;
    ticket = await prisma.ticket.create({
      data: {
        ticketNumber,
        title: `[${session.channel}] ${session.angry ? 'URGENT ' : ''}Support Escalation: ${account?.username || customerName}`,
        description: `Channel: ${session.channel}\nUsername: ${account?.username || 'Unverified'}\nSentiment: ${session.angry ? 'ANGRY / HIGH PRIORITY' : 'Normal'}\nReason: ${reasonSummary}\n\nRecent Conversation:\n${historySummary}`,
        status: 'OPEN',
        priority: session.angry ? 'URGENT' : 'HIGH',
        category: 'Omnichannel AI Escalation',
        customerId,
        ispId: Number(ispId),
        contactName: customerName,
        contactPhone: contactPhone ? String(contactPhone).slice(0, 40) : null,
        updatedAt: new Date()
      }
    });
  } else {
    ticket = await prisma.ticket.update({
      where: { id: ticket.id },
      data: {
        priority: session.angry ? 'URGENT' : ticket.priority,
        description: `${ticket.description || ''}\n\n[Omnichannel Update ${new Date().toISOString()}]: ${reasonSummary}`,
        updatedAt: new Date()
      }
    });
  }

  // Notify human support/admin users via DB Notification + WebSocket + internal chat message
  const staffUsers = await prisma.user.findMany({
    where: {
      ispId: Number(ispId),
      isDeleted: false,
      status: 'active',
      role: { name: { notIn: ['Customer', 'customer', 'Customers', 'customers'] } }
    },
    select: { id: true, name: true },
    orderBy: { id: 'asc' },
    take: 5
  }).catch(() => []);

  const notifTitle = `${session.angry ? '🚨 URGENT ' : ''}Human Callback Requested · ${ticket.ticketNumber}`;
  const notifDesc = `${customerName} (${account?.username || session.senderKey}) via ${session.channel}: ${reasonSummary}`;

  await Promise.all(
    staffUsers.map((staff) =>
      prisma.notification.create({
        data: {
          ispId: Number(ispId),
          userId: staff.id,
          type: session.angry ? 'error' : 'warning',
          title: notifTitle,
          description: notifDesc,
          link: `/tickets`
        }
      }).catch(() => null)
    )
  );

  if (global.wsManager?.broadcastToRoom) {
    global.wsManager.broadcastToRoom(`isp_${Number(ispId)}`, 'system.notification', {
      type: 'omnichannel_escalation',
      ticketNumber: ticket.ticketNumber,
      channel: session.channel,
      customerName,
      username: account?.username || null,
      angry: Boolean(session.angry),
      summary: reasonSummary
    });
  }

  // Also drop a system/chat escalation alert in portal DB Messages when a customer portal user exists
  if (session.portalUserId && staffUsers[0]?.id) {
    await prisma.message.create({
      data: {
        ispId: Number(ispId),
        senderId: Number(session.portalUserId),
        receiverId: staffUsers[0].id,
        content: `[Kashtrix AI Escalation · ${ticket.ticketNumber}] ${reasonSummary}`,
        updatedAt: new Date()
      }
    }).catch(() => null);
  }

  session.state = 'ESCALATED';
  session.ticketNumber = ticket.ticketNumber;
  return ticket;
}

async function maybePolishWithLlm(ispId, session, nlu, structuredContext, fallbackReply) {
  try {
    const provider = await getProvider(prisma, Number(ispId));
    if (!provider || !provider.dynamicProvider || typeof provider.complete !== 'function') {
      return fallbackReply;
    }
    const prompt = [
      `You are Kashtrix AI, an empathetic, calm ISP customer support assistant talking on ${session.channel}.`,
      nlu.angry
        ? 'CRITICAL: The customer is angry/frustrated. Start by warmly acknowledging their frustration, apologizing calmly to cool them down FIRST, then give the exact factual solution.'
        : 'Be warm, concise, helpful, and natural.',
      `Target Response Language: Reply STRICTLY in ${nlu.languageLabel || resolveLanguageLabel(nlu.language)}. If customer wrote in Nepali, reply in Nepali; if Maithili, reply in Maithili; if Bhojpuri, reply in Bhojpuri; if Hindi, reply in Hindi; if English or another global language (or uncertain), reply in ${resolveLanguageLabel(nlu.language)} (default English — NEVER default to Hindi).`,
      'NEVER invent customer facts, invoices, signal levels, or ticket numbers not in VERIFIED_FACTS.',
      `VERIFIED_FACTS: ${JSON.stringify(structuredContext)}`,
      `Customer Message: ${nlu.text}`,
      `Draft Fact Reply: ${fallbackReply}`,
      'Rewrite cleanly for chat (no JSON, concise bullet points if needed):'
    ].join('\n');

    const res = await provider.complete({
      agent: { name: 'Kashtrix AI', role: 'Omnichannel Support' },
      message: prompt,
      context: {},
      history: (session.history || []).slice(-4)
    });
    const out = String(res?.content || '').trim();
    return out || fallbackReply;
  } catch {
    return fallbackReply;
  }
}

async function runIntentWorkflow(ispId, session, nlu) {
  const account = session.selectedAccount || session.accounts?.[0] || null;
  const lang = nlu.language;
  const isAngryTurn = Boolean(session.angry || nlu.angry);
  const cooldown = buildCoolDownPrefix(account?.fullName || session.senderName || '', isAngryTurn, lang, Boolean(session.cooldownShown));
  if (isAngryTurn) session.cooldownShown = true;

  if (nlu.intent === 'FEEDBACK_POSITIVE') {
    session.feedbackGiven = { satisfied: true, note: nlu.text, at: new Date().toISOString() };
    session.state = 'ACTIVE';
    const reply = localizedText(lang, {
      ne: `Sabai thik chaliraheko sunera dherai khushi lagyo! 😊 Internet, NetTV, Billing wa Sales sambandhi kunai sahayog chahiyema jati bela pani message garnuhos.`,
      mai: `Sun ke bahut khushi bhel ki sab thik chail rahal aichh! 😊 Internet, NetTV, Billing ya Sales ke kono sahayog chahi ta message karu.`,
      bho: `Sun ke bahut khushi bhail ki sab thik chalat ba! 😊 Internet, NetTV, Billing ya Sales khatir kabo message karab.`,
      hi: `Bahut khushi hui jaankar ki sab thik chal raha hai! 😊 Agar kisi bhi aur madad (Internet, NetTV, Billing ya Sales) ki zaroorat ho toh bas message karein.`,
      en: `I'm really glad everything is running smoothly! 😊 Let me know anytime if you need help with Internet, NetTV, Billing, or Sales.`
    });
    return { reply: `${cooldown}${reply}`, agentUsed: 'Support AI Agent' };
  }

  if (nlu.intent === 'HUMAN_ESCALATION' || nlu.intent === 'FEEDBACK_NEGATIVE') {
    const reason = nlu.intent === 'HUMAN_ESCALATION'
      ? `Customer requested live human call/message support: "${nlu.text}"`
      : `Customer reported issue remains unresolved after AI assistance: "${nlu.text}"`;
    const ticket = await escalateToHumanSupport(ispId, session, reason);
    const reply = localizedText(lang, {
      ne: `Maile tapai ko lagi priority **Ticket ${ticket.ticketNumber}** create gareko chhu ra hamro Human Support Specialist lai call/message callback ko lagi turantai alert pathayeko chhu. Chhitai samparka garinechha.`,
      mai: `Ham ahank lel priority **Ticket ${ticket.ticketNumber}** banai delau aa Human Support Specialist ke call/message callback lel turant alert bhej delau. Team jald sampark karat.`,
      bho: `Ham rauaa khatir priority **Ticket ${ticket.ticketNumber}** bana dele bani aa Human Support Specialist ke call/message callback khatir abhi alert bhej dele bani. Team jald sampark kari.`,
      hi: `Mainne aapke liye priority **Ticket ${ticket.ticketNumber}** create kar diya hai aur hamare Human Support Specialist ko call/message callback ke liye turant alert bhej diya hai. Hamari team jald hi aapse sampark karegi.`,
      en: `I've raised priority **Ticket ${ticket.ticketNumber}** and alerted our Human Support Specialist right away to reach out to you by call/message. Thank you for your patience.`
    });
    return {
      reply: `${cooldown}${reply}`,
      ticketNumber: ticket.ticketNumber,
      escalated: true,
      agentUsed: 'Support AI Agent → Human Support'
    };
  }

  if (nlu.intent === 'TROUBLESHOOT') {
    if (!account) {
      const reply = localizedText(lang, {
        ne: `Internet troubleshoot garna ko lagi kripaya afno **registered mobile number** wa **PPPoE username** pathaunuhos.`,
        mai: `Internet check karba ke lel kripaya apan **registered phone number** ya **PPPoE username** bheju.`,
        bho: `Internet check karaawe khatir apan **registered mobile number** ya **PPPoE username** bheji.`,
        hi: `Internet troubleshoot karne ke liye kripya apna **registered mobile number** ya **PPPoE username** share karein.`,
        en: `To run a live Internet & router diagnostic, please reply with your **registered phone number** or **PPPoE username**.`
      });
      return { reply: `${cooldown}${reply}`, agentUsed: 'NOC AI Agent' };
    }

    let diag = null;
    try {
      const res = await registry.execute('resolveCustomerIssue', {
        query: account.username || account.customerUniqueId || account.phone,
        issueDescription: nlu.text || 'Customer reported internet connectivity issue via Kashtrix AI',
        allowRemoteReboot: true
      }, {
        prisma,
        ispId: Number(ispId),
        message: nlu.text,
        agentToolKeys: ['resolveCustomerIssue'],
        user: { id: 0, name: 'Kashtrix AI', role: 'Support AI', permissions: ['customer_read', 'services_manage', 'dashboard_view'] }
      });
      diag = res?.data || null;
    } catch {
      diag = null;
    }

    session.consultedAgents = [...new Set([...(session.consultedAgents || []), 'NOC AI Agent', 'Support AI Agent'])];
    session.state = 'AWAITING_FEEDBACK';

    const ontStatus = String(diag?.primaryOnt?.status || 'UNKNOWN').toUpperCase();
    const ticketNo = diag?.escalationTicket?.ticketNumber || null;
    if (ticketNo) session.ticketNumber = ticketNo;

    let draft;
    if (account.status && String(account.status).toLowerCase() !== 'active') {
      draft = localizedText(lang, {
        ne: `Tapai ko username **${account.username}** ahile **${account.status.toUpperCase()}** dekhiyeko chha (plan: ${account.packageName}). Sewa punah chalauna kripaya account renew garnuhos.`,
        mai: `Ahank username **${account.username}** akhan **${account.status.toUpperCase()}** aichh (plan: ${account.packageName}). Sewa chalu karba lel kripaya renew karu.`,
        bho: `Rauaa ke username **${account.username}** abhi **${account.status.toUpperCase()}** ba (plan: ${account.packageName}). Sewa chalaawe khatir account renew kari.`,
        hi: `Username **${account.username}** abhi **${account.status.toUpperCase()}** dikh raha hai (plan: ${account.packageName}). Kripya account renew/activate karein.`,
        en: `Your username **${account.username}** is currently **${account.status.toUpperCase()}** on **${account.packageName}**. Renewing your subscription will restore service right away — would you like me to check your billing due?`
      });
    } else if (ticketNo) {
      draft = localizedText(lang, {
        ne: `Maile NOC AI sanga **${account.username}** ko router (${diag?.primaryOnt?.serialNumber || 'ONT'}) check gare — device status **${ontStatus}** chha. Priority ticket **${ticketNo}** create gariyeko chha.\n\nKripaya router 10 second off garera on garnuhos. Ke ahile net chalyo?`,
        mai: `Ham NOC AI sang **${account.username}** ke router (${diag?.primaryOnt?.serialNumber || 'ONT'}) check kelau — device status **${ontStatus}** aichh. Priority ticket **${ticketNo}** banai delau.\n\nKripaya router 10 second band kair ke chalu karu. Ki ab net chalal?`,
        bho: `Ham NOC AI se **${account.username}** ke router (${diag?.primaryOnt?.serialNumber || 'ONT'}) check kaili — device status **${ontStatus}** ba. Priority ticket **${ticketNo}** bana dele bani.\n\nRouter 10 second band karke chalu kari. Ka ab net chalal?`,
        hi: `Mainne NOC AI ke saath **${account.username}** ka TR-069 router (${diag?.primaryOnt?.serialNumber || 'ONT'}) check kiya — device status **${ontStatus}** hai. Priority ticket **${ticketNo}** open kar diya gaya hai.\n\nKripya router 10 second off karke on karein. Kya ab net chala?`,
        en: `I checked **${account.username}** with NOC AI and your ONT/router (${diag?.primaryOnt?.serialNumber || 'CPE'}) is currently **${ontStatus}**. I've automatically opened **Ticket ${ticketNo}** for our human engineer to assist.\n\nIn the meantime, please power-cycle your router for 10 seconds and check if any red LOS light is blinking. Did that restore your connection?`
      });
    } else {
      draft = localizedText(lang, {
        ne: `Maile NOC AI bata **${account.username}** (${account.packageName}) check gare — account **ACTIVE** ra router **${ontStatus}** chha. Samasya kayam rahema **"human"** lekhnuhos, ma turantai ticket ra callback milauchhu.`,
        mai: `Ham NOC AI se **${account.username}** (${account.packageName}) check kelau — account **ACTIVE** aa router **${ontStatus}** aichh. Samasya rahi gele **"human"** likhu, ham turant ticket aa callback karab.`,
        bho: `Ham NOC AI se **${account.username}** (${account.packageName}) check kaili — account **ACTIVE** aa router **${ontStatus}** ba. Dikkat rahi jaaye ta **"human"** likhi, ham abhi ticket aa callback karab.`,
        hi: `Mainne NOC AI ke through **${account.username}** (${account.packageName}) check kiya — account **ACTIVE** aur router status **${ontStatus}** hai. Agar problem bani rahe toh **"human"** likhein.`,
        en: `I checked **${account.username}** (${account.packageName}) with NOC AI — your account is **ACTIVE** and router status is **${ontStatus}**. Please restart your router for 10 seconds if speed feels slow. Did this help? Reply **"human"** or **"no"** anytime for a priority ticket and human callback.`
      });
    }

    const polished = await maybePolishWithLlm(ispId, session, nlu, {
      username: account.username,
      packageName: account.packageName,
      accountStatus: account.status,
      ontStatus,
      ticketNumber: ticketNo
    }, draft);

    return {
      reply: `${cooldown}${polished}`,
      ticketNumber: ticketNo,
      agentUsed: 'NOC AI Agent + Support AI Agent'
    };
  }

  if (nlu.intent === 'NETTV') {
    session.consultedAgents = [...new Set([...(session.consultedAgents || []), 'Support AI Agent', 'NOC AI Agent'])];
    session.state = 'AWAITING_FEEDBACK';
    const nettvService = await prisma.iSPService.findFirst({
      where: { ispId: Number(ispId), isDeleted: false, service: { code: { contains: 'nettv', mode: 'insensitive' } } },
      include: { service: true }
    }).catch(() => null);

    const draft = localizedText(lang, {
      ne: `NetTV / IPTV check (${account ? `Username: **${account.username}**` : 'Guest'}): ${nettvService?.isEnabled ? 'NetTV integration active chha.' : ''}\n1. Set-Top Box (STB) ko power 10 second off garera ON garnuhos.\n2. LAN cable / Wi-Fi ra HDMI input thik chha ki check garnuhos.\n3. Samasya rahema **"human"** lekhnuhos, ma NetTV ticket open garchhu.`,
      mai: `NetTV / IPTV check (${account ? `Username: **${account.username}**` : 'Guest'}):\n1. Set-Top Box (STB) ke power 10 second band kair ke chalu karu.\n2. LAN cable / Wi-Fi aa HDMI input check karu.\n3. Problem rahi gele **"human"** likhu, ham ticket banai deb.`,
      bho: `NetTV / IPTV check (${account ? `Username: **${account.username}**` : 'Guest'}):\n1. Set-Top Box (STB) ke 10 second band karke chalu kari.\n2. LAN cable / Wi-Fi aa HDMI check kari.\n3. Dikkat rahe ta **"human"** likhi, ham ticket open karab.`,
      hi: `NetTV / IPTV check (${account ? `Username: **${account.username}**` : 'Guest'}): ${nettvService?.isEnabled ? 'NetTV integration active hai.' : ''}\n1. Set-Top Box (STB) ka power 10 second off karke ON karein.\n2. STB LAN cable / Wi-Fi aur HDMI input verify karein.\n3. Samasya bani rahe toh **"human"** likhein, main ticket open kar dunga.`,
      en: `NetTV / IPTV check (${account ? `Username: **${account.username}**` : 'Guest'}):\n1. Power-cycle your Set-Top Box (unplug 10s & replug).\n2. Verify LAN cable / Wi-Fi connection and HDMI input.\n3. Are channels playing now? Reply **"human"** or **"no"** if the issue continues so I can open a priority NetTV ticket.`
    });

    const polished = await maybePolishWithLlm(ispId, session, nlu, {
      username: account?.username || null,
      nettvEnabled: Boolean(nettvService?.isEnabled)
    }, draft);
    return { reply: `${cooldown}${polished}`, agentUsed: 'NOC AI Agent + NetTV' };
  }

  if (nlu.intent === 'ACCOUNTING') {
    session.consultedAgents = [...new Set([...(session.consultedAgents || []), 'Billing AI Agent'])];
    if (!account) {
      const reply = localizedText(lang, {
        ne: `Billing ra invoice herna ko lagi kripaya afno **registered phone number** wa **username** pathaunuhos.`,
        mai: `Billing aa invoice check karba ke lel kripaya apan **registered phone number** ya **username** share karu.`,
        bho: `Billing aa invoice dekhe khatir apan **registered phone number** ya **username** bheji.`,
        hi: `Billing aur invoice details check karne ke liye kripya apna **registered phone number** ya **username** share karein.`,
        en: `To check your billing, invoices, or renewal balance, please share your **registered phone number** or **username**.`
      });
      return { reply: `${cooldown}${reply}`, agentUsed: 'Billing AI Agent' };
    }

    const orders = await prisma.customerOrderManagement.findMany({
      where: { customerId: account.customerId, isDeleted: false },
      orderBy: { orderDate: 'desc' },
      take: 3
    }).catch(() => []);

    const unpaid = orders.filter((o) => !o.isPaid);
    const unpaidSum = unpaid.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
    const latest = orders[0];
    const expiryStr = account.planEnd ? new Date(account.planEnd).toLocaleDateString() : 'N/A';

    const draft = localizedText(lang, {
      ne: `Billing & Accounting Summary (**${account.username}** · ${account.packageName}):\n• Status: **${account.status.toUpperCase()}** (Expiry: **${expiryStr}**)\n• Unpaid Due: **NPR ${unpaidSum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** (${unpaid.length} baki invoice)\n${latest ? `• Latest Invoice: **${latest.invoiceId || `INV-${latest.id}`}** — NPR ${Number(latest.totalAmount || 0).toFixed(2)} (${latest.isPaid ? 'Paid' : 'Pending'})\n` : ''}\nTapai Customer Portal bata **eSewa / Khalti / NepalPay** marfat renew garna saknuhunchha, wa billing help ko lagi **"human"** lekhnuhos.`,
      mai: `Billing & Accounting Summary (**${account.username}** · ${account.packageName}):\n• Status: **${account.status.toUpperCase()}** (Valid until: **${expiryStr}**)\n• Baki Due: **NPR ${unpaidSum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** (${unpaid.length} unpaid invoice)\n${latest ? `• Latest Invoice: **${latest.invoiceId || `INV-${latest.id}`}** — NPR ${Number(latest.totalAmount || 0).toFixed(2)} (${latest.isPaid ? 'Paid' : 'Pending'})\n` : ''}\nAha Customer Portal se **eSewa / Khalti / NepalPay** dwara renew kair sakait chhi, ya help lel **"human"** likhu.`,
      bho: `Billing & Accounting Summary (**${account.username}** · ${account.packageName}):\n• Status: **${account.status.toUpperCase()}** (Expiry: **${expiryStr}**)\n• Baki Due: **NPR ${unpaidSum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** (${unpaid.length} unpaid invoice)\n${latest ? `• Latest Invoice: **${latest.invoiceId || `INV-${latest.id}`}** — NPR ${Number(latest.totalAmount || 0).toFixed(2)} (${latest.isPaid ? 'Paid' : 'Pending'})\n` : ''}\nCustomer Portal par **eSewa / Khalti / NepalPay** se turant renew kar sakat bani, ya **"human"** likhi.`,
      hi: `Billing & Accounting Summary (**${account.username}** · ${account.packageName}):\n• Account Status: **${account.status.toUpperCase()}** (Expiry: **${expiryStr}**)\n• Unpaid Due: **NPR ${unpaidSum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** (${unpaid.length} pending invoice)\n${latest ? `• Latest Invoice: **${latest.invoiceId || `INV-${latest.id}`}** — NPR ${Number(latest.totalAmount || 0).toFixed(2)} (${latest.isPaid ? 'Paid' : 'Pending'})\n` : ''}\nAap Customer Portal se **eSewa / Khalti / NepalPay** se renew kar sakte hain, ya billing help ke liye **"human"** likhein.`,
      en: `Billing & Accounting Summary (**${account.username}** · ${account.packageName}):\n• Status: **${account.status.toUpperCase()}** (Valid until: **${expiryStr}**)\n• Pending Due: **NPR ${unpaidSum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** (${unpaid.length} unpaid invoice(s))\n${latest ? `• Latest Invoice: **${latest.invoiceId || `INV-${latest.id}`}** — NPR ${Number(latest.totalAmount || 0).toFixed(2)} (${latest.isPaid ? 'Paid' : 'Pending'})\n` : ''}\nYou can renew anytime from your Customer Portal via **eSewa / Khalti / NepalPay**, or reply **"human"** to speak with our billing desk.`
    });

    const polished = await maybePolishWithLlm(ispId, session, nlu, {
      username: account.username,
      packageName: account.packageName,
      status: account.status,
      expiry: expiryStr,
      unpaidDueNpr: unpaidSum
    }, draft);
    session.state = 'AWAITING_FEEDBACK';
    return { reply: `${cooldown}${polished}`, agentUsed: 'Billing AI Agent' };
  }

  if (nlu.intent === 'SALES') {
    session.consultedAgents = [...new Set([...(session.consultedAgents || []), 'Sales AI Agent'])];
    const plans = await prisma.packagePlan.findMany({
      where: { ispId: Number(ispId) },
      take: 5,
      include: { packagePrices: { where: { isDeleted: false }, take: 1, orderBy: { price: 'asc' } } }
    }).catch(() => []);

    const planLines = plans.length
      ? plans.map((p, idx) => {
          const pr = p.packagePrices?.[0];
          const speed = p.downSpeed ? `${p.downSpeed} Mbps` : '';
          const price = pr?.price ? `NPR ${Number(pr.price).toLocaleString('en-US')}` : 'Custom pricing';
          return `${idx + 1}. **${p.planName || 'Fiber Plan'}** ${speed ? `(${speed})` : ''} — ${price}`;
        }).join('\n')
      : 'Fiber Home & Business High-Speed Plans available.';

    const draft = localizedText(lang, {
      ne: `Hamra lokpriya Fiber & NetTV plans:\n${planLines}\n\nNaya connection wa upgrade ko lagi afno **naam ra location** pathaunuhos, hamro Sales team le turantai call garnechha!`,
      mai: `Hamar lokpriya Fiber & NetTV plans:\n${planLines}\n\nNaya connection ya plan upgrade lel apan **naam aa location** bheju, Sales team turant call karat!`,
      bho: `Hamra popular Fiber & NetTV plans:\n${planLines}\n\nNaya connection ya plan upgrade khatir apan **naam aa location** bheji, Sales team turant call kari!`,
      hi: `Hamare popular Fiber & NetTV plans:\n${planLines}\n\nNaya connection ya upgrade ke liye apna **naam aur location/address** bhejein, Sales Team turant callback karegi!`,
      en: `Here are our popular Fiber & NetTV plans:\n${planLines}\n\nShare your **location/address** or reply **"human"** and our Sales Executive will call you right away to set up your connection or upgrade!`
    });

    const polished = await maybePolishWithLlm(ispId, session, nlu, { plansCount: plans.length }, draft);
    session.state = 'ACTIVE';
    return { reply: `${cooldown}${polished}`, agentUsed: 'Sales AI Agent' };
  }

  // Default greeting or general menu fallback
  session.state = 'MENU';
  const menu = formatServiceMenu(lang, 'Kashtrix AI');
  const intro = account
    ? localizedText(lang, {
        ne: `Namaste **${account.fullName}** (${account.username})! `,
        mai: `Pranam **${account.fullName}** (${account.username})! `,
        bho: `Pranam **${account.fullName}** (${account.username})! `,
        hi: `Namaste **${account.fullName}** (${account.username})! `,
        en: `Welcome **${account.fullName}** (${account.username})! `
      })
    : localizedText(lang, { ne: `Namaste! `, mai: `Pranam! `, bho: `Pranam! `, hi: `Namaste! `, en: `Hello! ` });
  const reply = await maybePolishWithLlm(ispId, session, nlu, {
    customerName: account?.fullName || null,
    username: account?.username || null,
    menuOptions: ['Troubleshoot', 'NetTV', 'Accounting', 'Sales', 'Human Support']
  }, `${intro}${menu}`);
  return { reply: `${cooldown}${reply}`, agentUsed: 'Kashtrix AI' };
}

/**
 * Unified omnichannel inbound message handler across WhatsApp, Viber, Telegram, Facebook Messenger, Instagram DM & Portal Chat.
 * Handles:
 *  - 5-minute idle session memory & auto-reset
 *  - Registered phone/user lookup
 *  - Single username auto-selection vs multi-username disambiguation
 *  - Multilingual NLU + Sentiment/Anger cool-down
 *  - Multi-agent consultation, feedback check, Ticket + Human escalation
 */
async function handleIncomingMessage({
  ispId,
  channel = 'PORTAL',
  senderKey,
  senderName = '',
  phone = '',
  email = '',
  customerId = null,
  portalUserId = null,
  text = '',
  bypassGreetingMenu = false
}) {
  const settings = await getOmnichannelSettings(ispId, { includeSecrets: false });
  if (settings.autoSupportEnabled === false && !bypassGreetingMenu) {
    return { handled: false, skippedReason: 'auto_support_disabled' };
  }

  const now = Date.now();
  const timeoutMs = Math.max(1, Number(settings.sessionTimeoutMinutes || 5)) * 60 * 1000;
  const sessionKey = buildSessionKey(ispId, channel, senderKey || phone || portalUserId || 'guest');

  let session = activeSessions.get(sessionKey);
  let sessionExpired = false;
  if (session && (now - session.lastActivityAt >= timeoutMs)) {
    activeSessions.delete(sessionKey);
    session = null;
    sessionExpired = true;
  }

  const nlu = analyzeNlu(text, settings.defaultLanguage || 'en', settings.languageMode || 'auto');
  if (nlu.intent === 'END_SESSION') {
    activeSessions.delete(sessionKey);
    const bye = localizedText(nlu.language, {
      ne: `Tapai ko chat session disconnect gariyeko chha. Feri madad chahiyema "Hi" lekhnuhos — **Kashtrix AI** sadhai hajir chha! 🙏`,
      mai: `Ahank chat session disconnect kair del gel aichh. Fer madad chahi ta "Hi" likhu — **Kashtrix AI** hamesha taiyar aichh! 🙏`,
      bho: `Rauaa ke chat session disconnect kar dihal gayil ba. Phir madad chahi ta "Hi" likhi — **Kashtrix AI** hamesha haazir ba! 🙏`,
      hi: `Aapka chat session disconnect kar diya gaya hai. Jab bhi madad chahiye ho, bas "Hi" likhein — **Kashtrix AI** hamesha hazir hai! 🙏`,
      en: `Your support session has been disconnected and cleared. Message us anytime to start fresh with **Kashtrix AI**!`
    });
    return {
      handled: true,
      reply: bye,
      sessionDisconnected: true,
      sessionState: 'DISCONNECTED',
      agentUsed: 'Kashtrix AI'
    };
  }

  if (!session) {
    const lookup = await lookupSenderAccount(ispId, {
      phone: phone || (['WHATSAPP', 'VIBER'].includes(String(channel).toUpperCase()) ? senderKey : ''),
      customerId,
      email,
      senderName
    });

    session = {
      sessionKey,
      ispId: Number(ispId),
      channel: String(channel).toUpperCase(),
      senderKey: String(senderKey || ''),
      senderName: lookup.primaryName,
      portalUserId,
      startedAt: now,
      lastActivityAt: now,
      timeoutMs,
      registered: lookup.registered,
      accounts: lookup.accounts,
      selectedAccount: lookup.accounts.length === 1 ? lookup.accounts[0] : null,
      state: lookup.accounts.length > 1 ? 'SELECT_USERNAME' : 'NEW',
      angry: nlu.angry,
      history: [],
      consultedAgents: [],
      ticketNumber: null,
      feedbackGiven: null
    };
    activeSessions.set(sessionKey, session);
  } else {
    session.lastActivityAt = now;
    if (nlu.angry) session.angry = true;
  }

  session.history.push({ role: 'user', content: nlu.text, at: new Date(now).toISOString() });
  if (session.history.length > 20) session.history.shift();

  // Multi-username disambiguation step (only runs when SAME number/account has > 1 usernames!)
  if (session.state === 'SELECT_USERNAME' && session.accounts.length > 1) {
    const pickedByIndex = /^\s*(\d+)\s*$/.test(nlu.text)
      ? session.accounts[Number(nlu.text.trim()) - 1]
      : null;
    const pickedByName = session.accounts.find((a) =>
      nlu.lower.includes(a.username.toLowerCase()) ||
      (a.customerUniqueId && nlu.lower.includes(a.customerUniqueId.toLowerCase()))
    );
    const chosen = pickedByIndex || pickedByName || null;

    if (chosen) {
      session.selectedAccount = chosen;
      session.state = 'MENU';
      // If customer also included an issue in the same sentence, handle it immediately; else show service menu
      const hasActionableIntent = !['GREETING', 'MENU_OR_GENERAL'].includes(nlu.intent) && !/^\s*\d+\s*$/.test(nlu.text);
      if (hasActionableIntent) {
        const result = await runIntentWorkflow(ispId, session, nlu);
        session.history.push({ role: 'assistant', content: result.reply, at: new Date().toISOString() });
        return { handled: true, ...result, session, sessionExpired };
      }
      const cooldown = buildCoolDownPrefix(chosen.fullName, session.angry, nlu.language);
      const reply = `${cooldown}Thank you! Selected username **${chosen.username}** (${chosen.packageName}).\n\n${formatServiceMenu(nlu.language, settings.brandName)}`;
      session.history.push({ role: 'assistant', content: reply, at: new Date().toISOString() });
      return { handled: true, reply, session, sessionExpired, agentUsed: 'Kashtrix AI' };
    }

    const cooldown = buildCoolDownPrefix(session.senderName, session.angry, nlu.language);
    const listText = session.accounts
      .map((a, idx) => `${idx + 1}. **${a.username}** (${a.packageName} · ${a.status})`)
      .join('\n');
    const prompt = localizedText(nlu.language, {
      ne: `${sessionExpired ? '*(Pachhillo session 5 minute idle bhayekole disconnect bhayo — naya session suru bho.)*\n\n' : ''}${cooldown}Namaste **${session.senderName}**! **${settings.brandName}** ma swagat chha.\n\nTapai ko number ma dherai usernames registered chhan. Kripaya kun username ma sahayog chahiyo number wa username lekhnuhos:\n${listText}`,
      mai: `${sessionExpired ? '*(Pachhla session 5 minute idle rahlak karan disconnect bh gel — nav session shuru bhel.)*\n\n' : ''}${cooldown}Pranam **${session.senderName}**! **${settings.brandName}** me ahank swagat aichh.\n\nAhank number par ek se beshi usernames registered aichh. Kripaya kon username par madad chahi likhu:\n${listText}`,
      bho: `${sessionExpired ? '*(Pichhla session 5 minute idle rahe ke karan band bhail — naya session shuru bhail.)*\n\n' : ''}${cooldown}Pranam **${session.senderName}**! **${settings.brandName}** me rauaa ke swagat ba.\n\nRauaa ke number par ek se jaada usernames registered ba. Kripaya batai kon username par madad chahi:\n${listText}`,
      hi: `${sessionExpired ? '*(Pichla session 5 minute inactivity ke baad disconnect ho gaya tha — naya session start hua hai.)*\n\n' : ''}${cooldown}Namaste **${session.senderName}**! **${settings.brandName}** mein aapka swagat hai.\n\nAapke number se multiple usernames registered mile hain. Kripya batayein aapko kis username par support chahiye (number ya username likhein):\n${listText}`,
      en: `${sessionExpired ? '*(Previous session timed out after 5 minutes of inactivity — starting fresh.)*\n\n' : ''}${cooldown}Welcome to **${settings.brandName}**, **${session.senderName}**!\n\nWe found multiple usernames on your registered number. Please reply with the number or username you need help with:\n${listText}`
    });

    session.history.push({ role: 'assistant', content: prompt, at: new Date().toISOString() });
    return { handled: true, reply: prompt, session, sessionExpired, requiresUsernameSelection: true, agentUsed: 'Kashtrix AI' };
  }

  // Single default username OR already selected OR unregistered guest:
  // Do NOT ask for username if there is only 1 default username!
  const result = await runIntentWorkflow(ispId, session, nlu);
  const expiredNote = sessionExpired
    ? localizedText(nlu.language, {
        ne: '*(Pachhillo session 5 minute idle rahakole disconnect bhayo — naya session suru bho.)*\n\n',
        mai: '*(Pachhla session 5 minute idle rahlak karan disconnect bh gel — nav session shuru bhel.)*\n\n',
        bho: '*(Pichhla session 5 minute idle rahe ke karan band bhail — naya session shuru bhail.)*\n\n',
        hi: '*(Pichla session 5 minute idle rehne ke kaaran disconnect ho gaya tha — fresh session start hua hai.)*\n\n',
        en: '*(Previous session timed out after 5 min of inactivity — starting a fresh session.)*\n\n'
      })
    : '';
  const finalReply = `${expiredNote}${result.reply}`;

  session.history.push({ role: 'assistant', content: finalReply, at: new Date().toISOString() });
  return {
    handled: true,
    ...result,
    reply: finalReply,
    sessionState: session.state,
    selectedUsername: session.selectedAccount?.username || null,
    accounts: session.accounts.map((a) => ({ username: a.username, packageName: a.packageName, customerId: a.customerId, status: a.status })),
    expiresInMs: Math.max(0, (session.timeoutMs || DEFAULT_SESSION_TIMEOUT_MS) - (Date.now() - session.lastActivityAt)),
    sessionExpired
  };
}

function selectSessionUsername(ispId, channel, senderKey, username) {
  const key = buildSessionKey(ispId, channel, senderKey);
  const sess = activeSessions.get(key);
  if (!sess) return null;
  const match = (sess.accounts || []).find((a) => a.username.toLowerCase() === String(username || '').trim().toLowerCase());
  if (!match) return null;
  sess.selectedAccount = match;
  sess.state = 'MENU';
  sess.lastActivityAt = Date.now();
  return sess;
}

function listActiveSessions(ispId) {
  cleanupExpiredSessions();
  const out = [];
  for (const sess of activeSessions.values()) {
    if (Number(sess.ispId) !== Number(ispId)) continue;
    out.push({
      sessionKey: sess.sessionKey,
      channel: sess.channel,
      senderKey: sess.senderKey,
      senderName: sess.senderName,
      selectedUsername: sess.selectedAccount?.username || null,
      state: sess.state,
      angry: Boolean(sess.angry),
      ticketNumber: sess.ticketNumber || null,
      consultedAgents: sess.consultedAgents || [],
      startedAt: new Date(sess.startedAt).toISOString(),
      lastActivityAt: new Date(sess.lastActivityAt).toISOString(),
      expiresInSeconds: Math.max(0, Math.round(((sess.timeoutMs || DEFAULT_SESSION_TIMEOUT_MS) - (Date.now() - sess.lastActivityAt)) / 1000))
    });
  }
  return out;
}

function resetSession(ispId, channel, senderKey) {
  const key = buildSessionKey(ispId, channel, senderKey);
  return activeSessions.delete(key);
}

/**
 * Exposed purely for deterministic tests to verify 5-minute idle expiration.
 */
function _setSessionLastActivityForTest(ispId, channel, senderKey, timestampMs) {
  const key = buildSessionKey(ispId, channel, senderKey);
  const sess = activeSessions.get(key);
  if (sess) sess.lastActivityAt = timestampMs;
}

module.exports = {
  DEFAULT_SESSION_TIMEOUT_MS,
  getOmnichannelSettings,
  saveOmnichannelSettings,
  handleIncomingMessage,
  selectSessionUsername,
  listActiveSessions,
  resetSession,
  lookupSenderAccount,
  analyzeNlu,
  escalateToHumanSupport,
  cleanupExpiredSessions,
  _setSessionLastActivityForTest
};

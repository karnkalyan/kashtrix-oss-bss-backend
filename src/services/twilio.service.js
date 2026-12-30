const axios = require('axios');
const defaultPrisma = require('../../prisma/client');

/**
 * Twilio Communication Service (3rd-Party Service Integration)
 * Official Twilio REST API 2010-04-01 Integrations for:
 * 1. Twilio Programmable SMS (POST /2010-04-01/Accounts/{AccountSid}/Messages.json)
 * 2. Twilio Programmable Voice Calls (POST /2010-04-01/Accounts/{AccountSid}/Calls.json)
 * 3. Account & Balance Verification (GET /2010-04-01/Accounts/{AccountSid}.json & Balance.json)
 */
class TwilioService {
  #prisma = null;
  #ispId = null;

  constructor(ispId, prisma = defaultPrisma) {
    this.#ispId = Number(ispId) || 1;
    this.#prisma = prisma || defaultPrisma;
  }

  static async create(ispId, prisma = defaultPrisma) {
    return new TwilioService(ispId, prisma || defaultPrisma);
  }

  static async getServiceStatus(ispId, prisma = defaultPrisma) {
    const svc = new TwilioService(ispId, prisma || defaultPrisma);
    const info = await svc.getAccountInfo();
    return {
      enabled: Boolean(info.configured),
      configured: Boolean(info.configured),
      connected: info.status === 'active',
      message: info.configured
        ? `Connected: ${info.friendlyName || info.accountSid} (${info.status})`
        : (info.error || 'Twilio Account SID & Auth Token not configured'),
      ...info
    };
  }

  async getConfig() {
    // 1. Prefer 3rd-party Service Catalog (ISPService code = 'TWILIO')
    let svcCreds = {};
    let svcActive = false;
    try {
      const ispService = await this.#prisma.iSPService.findFirst({
        where: {
          ispId: this.#ispId,
          service: { code: 'TWILIO' },
          isDeleted: false
        },
        include: {
          credentials: { where: { isActive: true, isDeleted: false } }
        }
      });
      if (ispService) {
        svcActive = Boolean(ispService.isActive && ispService.isEnabled);
        for (const c of ispService.credentials || []) {
          svcCreds[c.key] = c.value;
        }
      }
    } catch (_) {}

    // 2. Fallback to legacy branchSetting
    let config = {};
    try {
      const setting = await this.#prisma.branchSetting.findFirst({
        where: { key: 'COMMUNICATION_TWILIO_CONFIG' }
      });
      if (setting && setting.value) {
        config = JSON.parse(setting.value);
      }
    } catch (_) {}

    const accountSid = svcCreds.account_sid || config.accountSid || process.env.TWILIO_ACCOUNT_SID || '';
    const authToken = svcCreds.auth_token || config.authToken || process.env.TWILIO_AUTH_TOKEN || '';
    const fromNumber = svcCreds.from_number || config.fromNumber || process.env.TWILIO_PHONE_NUMBER || '';
    const messagingServiceSid = svcCreds.messaging_service_sid || config.messagingServiceSid || process.env.TWILIO_MESSAGING_SERVICE_SID || '';
    const voiceTwimlUrl = svcCreds.voice_twiml_url || config.voiceTwimlUrl || '';

    return {
      accountSid,
      authToken,
      fromNumber,
      messagingServiceSid,
      voiceTwimlUrl,
      enabled: (svcActive || config.enabled !== false) && Boolean(accountSid && authToken)
    };
  }

  async saveConfig(config) {
    const settingKey = 'COMMUNICATION_TWILIO_CONFIG';
    const existing = await this.#prisma.branchSetting.findFirst({
      where: { key: settingKey }
    });

    const val = JSON.stringify(config);
    if (existing) {
      await this.#prisma.branchSetting.update({
        where: { id: existing.id },
        data: { value: val, updatedAt: new Date() }
      });
    } else {
      await this.#prisma.branchSetting.create({
        data: {
          branchId: 1,
          key: settingKey,
          value: val,
          description: 'Twilio SMS and Voice Call Configuration',
          updatedAt: new Date()
        }
      });
    }

    return { success: true, message: 'Twilio configuration saved successfully' };
  }

  /**
   * Compatible sendSms(to, text) / sendSms({ to, message, from })
   */
  async sendSms(toOrOpts, textArg, extraOpts = {}) {
    const opts = typeof toOrOpts === 'object' && toOrOpts !== null
      ? toOrOpts
      : { to: toOrOpts, message: textArg, ...extraOpts };
    const { to, message, from } = opts;
    const config = await this.getConfig();
    if (!config.accountSid || !config.authToken) {
      throw new Error('Twilio is not configured. Account SID or Auth Token missing.');
    }

    const sender = from || config.fromNumber;
    if (!sender && !config.messagingServiceSid) {
      throw new Error('Twilio From Number or Messaging Service SID is required');
    }

    const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
    const params = new URLSearchParams();
    params.append('To', to);
    params.append('Body', message);

    if (config.messagingServiceSid) {
      params.append('MessagingServiceSid', config.messagingServiceSid);
    } else {
      params.append('From', sender);
    }

    const url = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`;
    const response = await axios.post(url, params.toString(), {
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 12000
    });

    return {
      success: true,
      provider: 'TWILIO',
      messageSid: response.data.sid,
      status: response.data.status,
      to: response.data.to,
      from: response.data.from,
      dateSent: response.data.date_created
    };
  }

  async sendBulkSms(phones = [], text = '') {
    const list = Array.isArray(phones) ? phones : [phones];
    const results = [];
    for (const phone of list) {
      const to = typeof phone === 'string' ? phone.trim() : (phone?.to || phone?.phone || '');
      const body = typeof phone === 'object' ? (phone?.text || phone?.message || text) : text;
      if (!to || !body) continue;
      results.push(await this.sendSms({ to, message: body }));
    }
    return {
      success: true,
      provider: 'TWILIO',
      count: results.length,
      messages: results
    };
  }

  async testConnection() {
    const info = await this.getAccountInfo();
    if (!info.configured || info.status === 'error') {
      throw new Error(info.error || 'Twilio credentials invalid or not configured');
    }
    return { success: true, ...info };
  }

  async getCredit() {
    const config = await this.getConfig();
    if (!config.accountSid || !config.authToken) {
      return { provider: 'TWILIO', available_credit: 0, balance: 0, configured: false };
    }
    const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
    const res = await axios.get(
      `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Balance.json`,
      { headers: { Authorization: `Basic ${auth}` }, timeout: 8000 }
    );
    return {
      provider: 'TWILIO',
      available_credit: Number(res.data?.balance || 0),
      balance: Number(res.data?.balance || 0),
      currency: res.data?.currency || 'USD',
      credit: `${res.data?.balance || '0'} ${res.data?.currency || 'USD'}`
    };
  }

  /**
   * Originate Voice Call via Twilio Calls API
   */
  async makeCall({ to, from, twiml, url }) {
    const config = await this.getConfig();
    if (!config.accountSid || !config.authToken) {
      throw new Error('Twilio is not configured. Account SID or Auth Token missing.');
    }

    const sender = from || config.fromNumber;
    if (!sender) {
      throw new Error('Twilio From Number is required for outbound voice calls');
    }

    const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
    const params = new URLSearchParams();
    params.append('To', to);
    params.append('From', sender);

    if (twiml) {
      params.append('Twiml', twiml);
    } else if (url) {
      params.append('Url', url);
    } else {
      params.append('Twiml', '<Response><Say voice="alice">This is an automated call from Kashtrix ISP Support.</Say></Response>');
    }

    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls.json`;
    const response = await axios.post(endpoint, params.toString(), {
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      timeout: 10000
    });

    return {
      success: true,
      callSid: response.data.sid,
      status: response.data.status,
      to: response.data.to,
      from: response.data.from,
      startTime: response.data.start_time
    };
  }

  /**
   * Send OTP Verification code
   */
  async sendOtp({ to, code, appName = 'Kashtrix ISP' }) {
    const message = `Your verification code for ${appName} is ${code}. Valid for 10 minutes. Do not share this code.`;
    return this.sendSms({ to, message });
  }

  /**
   * Verify Twilio Account Status & Balance
   */
  async getAccountInfo() {
    const config = await this.getConfig();
    if (!config.accountSid || !config.authToken) {
      return { configured: false, status: 'unconfigured' };
    }

    try {
      const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
      const response = await axios.get(
        `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}.json`,
        {
          headers: { 'Authorization': `Basic ${auth}` },
          timeout: 5000
        }
      );

      return {
        configured: true,
        accountSid: config.accountSid,
        friendlyName: response.data.friendly_name,
        status: response.data.status,
        type: response.data.type,
        fromNumber: config.fromNumber
      };
    } catch (err) {
      return {
        configured: false,
        status: 'error',
        error: err.message
      };
    }
  }
}

module.exports = TwilioService;

const prisma = require('../../prisma/client');
const { queueMessages } = require('./smsGateway.service');

class KashtrixSmsGatewayClient {
  constructor(ispId, config = {}) {
    this.ispId = Number(ispId);
    this.config = config;
  }

  static async create(ispId) {
    const ispService = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        service: { code: 'KASHTRIX_SMS_GATEWAY' },
        isActive: true,
        isEnabled: true,
        isDeleted: false,
      },
      include: {
        credentials: { where: { isActive: true, isDeleted: false } },
      },
    });
    if (!ispService) {
      throw new Error(`Kashtrix SMS Gateway service is not configured or enabled for ISP ID: ${ispId}`);
    }
    const creds = {};
    for (const c of ispService.credentials || []) {
      creds[c.key] = c.value;
    }
    const cfg = ispService.config && typeof ispService.config === 'object' ? ispService.config : {};
    return new KashtrixSmsGatewayClient(ispId, { ...cfg, ...creds });
  }

  static async getServiceStatus(ispId) {
    try {
      const devices = await prisma.smsGatewayDevice.findMany({
        where: { ispId: Number(ispId), revokedAt: null },
        select: { lastSeenAt: true },
      });
      const online = devices.filter(
        (d) => d.lastSeenAt && Date.now() - new Date(d.lastSeenAt).getTime() < 60_000
      ).length;
      return {
        enabled: true,
        configured: true,
        connected: online > 0,
        onlineDevices: online,
        totalDevices: devices.length,
        message: online > 0
          ? `${online} Android gateway device(s) online`
          : devices.length > 0
            ? `${devices.length} paired device(s) offline`
            : 'Ready — pair an Android device via QR',
      };
    } catch (err) {
      return { enabled: false, configured: false, message: err.message };
    }
  }

  async testConnection() {
    const status = await KashtrixSmsGatewayClient.getServiceStatus(this.ispId);
    return { success: true, ...status };
  }

  async getCredit() {
    const status = await KashtrixSmsGatewayClient.getServiceStatus(this.ispId);
    return {
      provider: 'KASHTRIX_SMS_GATEWAY',
      available_credit: status.onlineDevices > 0 ? 'Unlimited' : 0,
      balance: status.onlineDevices,
      credit: `${status.onlineDevices} Online Device(s)`,
      unlimited: true,
      ...status,
    };
  }

  async resolveActiveDeviceId(preferredDeviceId) {
    if (!preferredDeviceId) return null;
    try {
      const dev = await prisma.smsGatewayDevice.findFirst({
        where: { id: String(preferredDeviceId), ispId: this.ispId, revokedAt: null },
        select: { id: true },
      });
      // If the configured device was revoked or removed, fall back to auto-routing (null)
      return dev ? dev.id : null;
    } catch {
      return null;
    }
  }

  async sendSms(to, text, options = {}) {
    const simSlot = options.simSlot || (this.config.sim_slot ? Number(this.config.sim_slot) : null);
    const rawDeviceId = options.deviceId || this.config.device_id || null;
    const deviceId = await this.resolveActiveDeviceId(rawDeviceId);
    const queued = await queueMessages(prisma, {
      ispId: this.ispId,
      to,
      body: text,
      simSlot,
      deviceId,
    });
    return {
      success: true,
      provider: 'KASHTRIX_SMS_GATEWAY',
      queued: true,
      count: queued.length,
      messages: queued,
    };
  }

  async sendBulkSms(messagesOrPhones = [], textArg = null, options = {}) {
    const list = Array.isArray(messagesOrPhones) ? messagesOrPhones : [messagesOrPhones];
    const results = [];
    for (const item of list) {
      if (typeof item === 'string') {
        const to = item.trim();
        const body = textArg;
        if (!to || !body) continue;
        const res = await this.sendSms(to, body, options);
        results.push(...(res.messages || []));
      } else if (item && typeof item === 'object') {
        const to = item.to || item.phone || item.recipient;
        const body = item.text || item.message || item.body || textArg;
        if (!to || !body) continue;
        const res = await this.sendSms(to, body, item);
        results.push(...(res.messages || []));
      }
    }
    if (list.length > 0 && results.length === 0) {
      throw new Error('No valid SMS messages were queued for Kashtrix SMS Gateway');
    }
    return {
      success: true,
      provider: 'KASHTRIX_SMS_GATEWAY',
      count: results.length,
      messages: results,
    };
  }
}

module.exports = { KashtrixSmsGatewayClient };

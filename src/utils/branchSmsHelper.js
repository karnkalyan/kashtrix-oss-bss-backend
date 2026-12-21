const { SERVICE_CODES } = require('../lib/serviceConstants');
const { AakashSmsClient } = require('../services/akashsms.service');
const { SparrowSmsClient } = require('../services/sparrowsms.service');

const EVENT_KEY_ALIASES = {
  customer_welcome: ['customer_welcome', 'new_customer'],
  new_customer: ['new_customer', 'customer_welcome'],
  recharge_success: ['recharge_success', 'on_renew'],
  on_renew: ['on_renew', 'recharge_success'],
  before_expiry: ['before_expiry', 'expiry_reminder'],
  expiry_reminder: ['expiry_reminder', 'before_expiry'],
  on_expiry: ['on_expiry', 'account_expired'],
  account_expired: ['account_expired', 'on_expiry'],
  after_expiry: ['after_expiry'],
  grace_period: ['grace_period'],
  invoice_generated: ['invoice_generated'],
  payment_received: ['payment_received', 'invoice_paid'],
  invoice_paid: ['invoice_paid', 'payment_received'],
};

const DEFAULT_BRANCH_SMS_EVENTS = {
  customer_welcome: {
    enabled: true,
    label: 'New Customer Welcome',
    template: 'Welcome {customerName}! Your internet account (ID: {customerUniqueId}, Username: {username}) is active.',
  },
  recharge_success: {
    enabled: true,
    label: 'Package Recharge / Renewal',
    template: 'Dear {customerName}, your {packageName} recharge of NPR {amount} is successful. Valid until {expiryDate}.',
  },
  before_expiry: {
    enabled: true,
    label: 'Before Expiry Reminder',
    template: 'Dear {customerName}, your {planName} internet package expires on {expiryDate}. Please renew on time.',
  },
  on_expiry: {
    enabled: true,
    label: 'On Subscription Expiry',
    template: 'Dear {customerName}, your {planName} internet subscription expired on {expiryDate}. Renew now to restore service.',
  },
  after_expiry: {
    enabled: false,
    label: 'After Expiry Follow-up',
    template: 'Dear {customerName}, your {planName} internet subscription expired on {expiryDate}. Please recharge to reconnect.',
  },
  grace_period: {
    enabled: true,
    label: 'Grace Period Activated',
    template: 'Dear {customerName}, a grace period has been applied. Your internet is active until {expiryDate}.',
  },
  invoice_generated: {
    enabled: false,
    label: 'Invoice Generated',
    template: 'Dear {customerName}, an invoice (#{invoiceId}) of NPR {amount} has been generated for your account.',
  },
  payment_received: {
    enabled: true,
    label: 'Invoice Payment Received',
    template: 'Dear {customerName}, payment of NPR {amount} has been received. Thank you!',
  },
};

function renderSmsPlaceholders(template, rawData = {}) {
  const vars = {
    ...rawData,
    customerName: rawData.customerName || rawData.name || 'Customer',
    customerUniqueId: rawData.customerUniqueId || rawData.customerId || '',
    customerId: rawData.customerId || rawData.customerUniqueId || '',
    packageName: rawData.packageName || rawData.planName || 'Internet Package',
    planName: rawData.planName || rawData.packageName || 'Internet Package',
    expiryDate: rawData.expiryDate || rawData.planEnd || '',
    planEnd: rawData.planEnd || rawData.expiryDate || '',
  };

  let out = String(template || '');
  out = out.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );
  out = out.replace(/\{(\w+)\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );
  return out;
}

async function resolveRecipientBranchId(prisma, {
  ispId,
  branchId = null,
  subBranchId = null,
  customerId = null,
  leadId = null,
  customerUniqueId = null,
  phone = null,
} = {}) {
  if (subBranchId) return Number(subBranchId);
  if (branchId) return Number(branchId);

  if (customerId) {
    const cust = await prisma.customer.findFirst({
      where: { id: Number(customerId), ...(ispId ? { ispId: Number(ispId) } : {}) },
      select: { subBranchId: true, branchId: true, lead: { select: { subBranchId: true, branchId: true } } },
    }).catch(() => null);
    const resolved = cust?.subBranchId || cust?.lead?.subBranchId || cust?.branchId || cust?.lead?.branchId || null;
    if (resolved) return Number(resolved);
  }

  if (leadId) {
    const lead = await prisma.lead.findFirst({
      where: { id: Number(leadId), ...(ispId ? { ispId: Number(ispId) } : {}) },
      select: { subBranchId: true, branchId: true },
    }).catch(() => null);
    const resolved = lead?.subBranchId || lead?.branchId || null;
    if (resolved) return Number(resolved);
  }

  if (customerUniqueId && ispId) {
    const cust = await prisma.customer.findFirst({
      where: { ispId: Number(ispId), customerUniqueId: String(customerUniqueId).trim(), isDeleted: false },
      select: { subBranchId: true, branchId: true, lead: { select: { subBranchId: true, branchId: true } } },
    }).catch(() => null);
    const resolved = cust?.subBranchId || cust?.lead?.subBranchId || cust?.branchId || cust?.lead?.branchId || null;
    if (resolved) return Number(resolved);
  }

  if (phone && ispId) {
    const digits = String(phone).replace(/\D/g, '').slice(-10);
    if (digits.length >= 7) {
      const lead = await prisma.lead.findFirst({
        where: {
          ispId: Number(ispId),
          isDeleted: false,
          OR: [
            { phoneNumber: { contains: digits } },
            { secondaryContactNumber: { contains: digits } },
          ],
        },
        select: {
          subBranchId: true,
          branchId: true,
          customers: {
            where: { isDeleted: false },
            take: 1,
            select: { subBranchId: true, branchId: true },
          },
        },
      }).catch(() => null);
      const cust = lead?.customers?.[0];
      const resolved = cust?.subBranchId || lead?.subBranchId || cust?.branchId || lead?.branchId || null;
      if (resolved) return Number(resolved);
    }
  }

  return null;
}

async function resolveBranchSmsPolicyAndClient(prisma, {
  ispId,
  branchId = null,
  eventKey = null,
  requestedProvider = null,
} = {}) {
  if (!branchId) {
    return {
      allowed: true,
      hasBranch: false,
      useOwnGateway: false,
      providerCode: requestedProvider || null,
      client: null,
      eventOverride: null,
    };
  }

  const hierarchy = [];
  const visited = new Set();
  let cursorId = Number(branchId);
  while (cursorId && !visited.has(cursorId) && hierarchy.length < 5) {
    visited.add(cursorId);
    const node = await prisma.branch.findFirst({
      where: { id: cursorId, ispId: Number(ispId), isDeleted: false },
      select: {
        id: true,
        name: true,
        parentId: true,
        smsEnabled: true,
        smsUseParentProvider: true,
        smsProviderCode: true,
      },
    });
    if (!node) break;
    hierarchy.push(node);
    cursorId = node.parentId ? Number(node.parentId) : null;
  }

  if (hierarchy.length === 0) {
    return {
      allowed: false,
      hasBranch: false,
      useOwnGateway: false,
      reason: 'SMS branch policy was not found.',
    };
  }

  // Immediate branch SMS toggle check
  if (hierarchy[0].smsEnabled === false) {
    return {
      allowed: false,
      hasBranch: true,
      useOwnGateway: false,
      branchName: hierarchy[0].name,
      reason: `SMS sending is disabled for branch "${hierarchy[0].name}".`,
    };
  }

  // If inheriting parent SMS policy/gateway, verify parent organization hasn't disabled SMS
  for (let i = 0; i < hierarchy.length - 1; i++) {
    if (hierarchy[i].smsUseParentProvider !== false && hierarchy[i + 1].smsEnabled === false) {
      return {
        allowed: false,
        hasBranch: true,
        useOwnGateway: false,
        branchName: hierarchy[i + 1].name,
        reason: `SMS sending is disabled by parent organization "${hierarchy[i + 1].name}".`,
      };
    }
    if (hierarchy[i].smsUseParentProvider === false) break;
  }

  const branchIds = hierarchy.map((b) => b.id);
  const settingRows = await prisma.branchSetting.findMany({
    where: {
      branchId: { in: branchIds },
      key: { in: ['smsApiKey', 'smsSenderId', 'smsUseCustomTemplates', 'smsEventsJson'] },
    },
  }).catch(() => []);

  const settingsByBranch = new Map();
  for (const row of settingRows) {
    const map = settingsByBranch.get(row.branchId) || {};
    map[row.key] = row.value;
    settingsByBranch.set(row.branchId, map);
  }

  // Per-branch / per-organization event toggle & message template override
  let eventOverride = null;
  if (eventKey) {
    const candidateKeys = EVENT_KEY_ALIASES[eventKey] || [eventKey];
    for (const node of hierarchy) {
      const bSettings = settingsByBranch.get(node.id) || {};
      if (bSettings.smsUseCustomTemplates !== 'true' || !bSettings.smsEventsJson) continue;
      let parsedEvents = null;
      try {
        parsedEvents = JSON.parse(bSettings.smsEventsJson);
      } catch {
        parsedEvents = null;
      }
      if (!parsedEvents || typeof parsedEvents !== 'object') continue;

      const matchedKey = candidateKeys.find((k) => parsedEvents[k] !== undefined);
      if (matchedKey) {
        const entry = parsedEvents[matchedKey];
        if (entry && entry.enabled === false) {
          return {
            allowed: false,
            hasBranch: true,
            branchName: node.name,
            reason: `SMS event "${eventKey}" is disabled in "${node.name}" SMS settings.`,
          };
        }
        if (entry && typeof entry.template === 'string' && entry.template.trim()) {
          eventOverride = {
            enabled: true,
            template: entry.template.trim(),
            branchId: node.id,
            branchName: node.name,
          };
          break;
        }
      }
    }
  }

  // Resolve Own SMS Gateway vs ISP / Parent SMS Gateway
  const ownGatewayNode = hierarchy.find((node) => node.smsUseParentProvider === false) || null;
  if (ownGatewayNode) {
    const ownSettings = settingsByBranch.get(ownGatewayNode.id) || {};
    const apiKey = String(ownSettings.smsApiKey || '').trim();
    const senderId = String(ownSettings.smsSenderId || '').trim();
    const providerCode = String(ownGatewayNode.smsProviderCode || SERVICE_CODES.AAKASHSMS).trim().toUpperCase();

    if (!apiKey) {
      return {
        allowed: false,
        hasBranch: true,
        useOwnGateway: true,
        branchName: ownGatewayNode.name,
        providerCode,
        reason: `Own SMS gateway API Key / Token is not configured for "${ownGatewayNode.name}".`,
      };
    }

    const client =
      providerCode === SERVICE_CODES.SPARROWSMS
        ? new SparrowSmsClient({
            authToken: apiKey,
            senderId: senderId || 'InfoSMS',
            apiVersion: 'v2',
            ispId: Number(ispId),
          })
        : new AakashSmsClient({
            authToken: apiKey,
            senderId: senderId || undefined,
            apiVersion: 'v4',
            ispId: Number(ispId),
          });

    return {
      allowed: true,
      hasBranch: true,
      useOwnGateway: true,
      gatewayBranchId: ownGatewayNode.id,
      gatewayBranchName: ownGatewayNode.name,
      providerCode,
      client,
      eventOverride,
    };
  }

  const preferredProviderCode =
    hierarchy.find((b) => b.smsProviderCode)?.smsProviderCode || requestedProvider || null;

  return {
    allowed: true,
    hasBranch: true,
    useOwnGateway: false,
    providerCode: preferredProviderCode,
    client: null,
    eventOverride,
  };
}

async function getAccessibleSmsBranchScope(prisma, req) {
  const allBranches = await prisma.branch.findMany({
    where: { ispId: Number(req.ispId), isDeleted: false },
    select: { id: true, name: true, parentId: true, smsEnabled: true, smsUseParentProvider: true },
  });

  const branchById = new Map(allBranches.map((b) => [b.id, b]));
  const isBranchSmsAllowed = (b) => {
    if (!b || b.smsEnabled === false) return false;
    let cur = b;
    const seen = new Set([b.id]);
    while (cur && cur.smsUseParentProvider !== false && cur.parentId && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      const parent = branchById.get(cur.parentId);
      if (!parent) break;
      if (parent.smsEnabled === false) return false;
      cur = parent;
    }
    return true;
  };

  const smsDisabledBranchIds = allBranches.filter((b) => !isBranchSmsAllowed(b)).map((b) => b.id);

  if (!req.branchId) {
    return {
      unrestricted: true,
      accessibleBranchIds: null,
      smsDisabledBranchIds,
    };
  }

  const assigned = new Set([Number(req.branchId)]);
  let added = false;
  do {
    added = false;
    for (const b of allBranches) {
      if (b.parentId && assigned.has(b.parentId) && !assigned.has(b.id)) {
        assigned.add(b.id);
        added = true;
      }
    }
  } while (added);

  const allowedIds = Array.from(assigned).filter((id) => isBranchSmsAllowed(branchById.get(id)));

  return {
    unrestricted: false,
    accessibleBranchIds: allowedIds,
    allAssignedBranchIds: Array.from(assigned),
    smsDisabledBranchIds,
  };
}

module.exports = {
  DEFAULT_BRANCH_SMS_EVENTS,
  EVENT_KEY_ALIASES,
  renderSmsPlaceholders,
  resolveRecipientBranchId,
  resolveBranchSmsPolicyAndClient,
  getAccessibleSmsBranchScope,
};

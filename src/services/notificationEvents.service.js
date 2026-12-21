const crypto = require('crypto');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const {
  resolveRecipientBranchId,
  resolveBranchSmsPolicyAndClient,
  renderSmsPlaceholders
} = require('../utils/branchSmsHelper');

const DEFAULT_RULES = [
  {
    name: '3 Days Before Expiry',
    eventKey: 'before_expiry',
    daysOffset: 3,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet package expires on {{expiryDate}} (in 3 days). Please renew to avoid interruption.',
    emailSubject: 'Reminder: Your Internet Plan Expires in 3 Days',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription (ID: {{customerId}}) will expire on {{expiryDate}}. Please renew on time to enjoy uninterrupted service.',
    isActive: false
  },
  {
    name: '1 Day Before Expiry',
    eventKey: 'before_expiry',
    daysOffset: 1,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet expires tomorrow ({{expiryDate}}). Renew today to stay connected.',
    emailSubject: 'Urgent: Your Internet Plan Expires Tomorrow',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription expires tomorrow ({{expiryDate}}).',
    isActive: false
  },
  {
    name: 'On Subscription Expiry',
    eventKey: 'on_expiry',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet subscription expired on {{expiryDate}}. Renew now to restore service.',
    emailSubject: 'Your Internet Subscription Has Expired',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription expired on {{expiryDate}}. Please renew to restore your internet connection.',
    isActive: false
  },
  {
    name: 'Package Renewed',
    eventKey: 'on_renew',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} has been renewed successfully. New expiry: {{expiryDate}}. Thank you!',
    emailSubject: 'Internet Package Renewed Successfully',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} has been renewed. New expiry date: {{expiryDate}}.',
    isActive: false
  },
  {
    name: 'New Customer Welcome',
    eventKey: 'new_customer',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Welcome {{customerName}}! Your internet account (ID: {{customerId}}, Username: {{username}}) is ready.',
    emailSubject: 'Welcome to Our Internet Service',
    emailTemplate: 'Dear {{customerName}},\n\nWelcome! Your account ID is {{customerId}} and username is {{username}}.',
    isActive: false
  },
  {
    name: 'Grace Period Activated',
    eventKey: 'grace_period',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, a grace period has been applied. Your service is active until {{expiryDate}}.',
    emailSubject: 'Grace Period Applied to Your Account',
    emailTemplate: 'Dear {{customerName}},\n\nA grace period has been applied. Your service is active until {{expiryDate}}.',
    isActive: false
  },
  {
    name: 'Ticket Created',
    eventKey: 'ticket_creation',
    daysOffset: 0,
    sendSms: false,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, support ticket {{ticketNumber}} has been created for your account. Our team will contact you shortly.',
    emailSubject: 'Support Ticket {{ticketNumber}} Created',
    emailTemplate: 'Dear {{customerName}},\n\nSupport ticket {{ticketNumber}} has been created for your account.',
    isActive: false
  },
  {
    name: '1 Day Before Trial Expiry',
    eventKey: 'trial_before_expiry',
    daysOffset: 1,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your trial internet package expires on {{expiryDate}} (in {{daysRemaining}} day). Please subscribe to continue uninterrupted service.',
    emailSubject: 'Your Internet Trial Expires Soon',
    emailTemplate: 'Dear {{customerName}},\n\nYour trial internet service expires on {{expiryDate}}. Please activate a package to continue.',
    isActive: true
  }
];

async function ensureNotificationEventSchema() {
  // Managed declaratively via prisma/schema.prisma (NotificationEventRule & CustomerNotificationLog)
}

async function seedDefaultRulesIfEmpty(prisma, ispId) {
  const numericIspId = Number(ispId);
  const existing = await prisma.notificationEventRule.findMany({
    where: { ispId: numericIspId },
    select: { eventKey: true }
  });
  if (existing.length === 0) {
    await prisma.notificationEventRule.createMany({
      data: DEFAULT_RULES.map((r) => ({
        ispId: numericIspId,
        name: r.name,
        eventKey: r.eventKey,
        daysOffset: r.daysOffset,
        sendSms: Boolean(r.sendSms),
        sendEmail: Boolean(r.sendEmail),
        smsTemplate: r.smsTemplate,
        emailSubject: r.emailSubject,
        emailTemplate: r.emailTemplate,
        isActive: Boolean(r.isActive)
      }))
    });
    return;
  }

  // Ensure newer default event keys (like ticket_creation, trial_before_expiry) appear in existing ISPs
  const existingKeys = new Set(existing.map((r) => r.eventKey));
  const missingDefaults = DEFAULT_RULES.filter((r) => ['ticket_creation', 'trial_before_expiry'].includes(r.eventKey) && !existingKeys.has(r.eventKey));
  if (missingDefaults.length > 0) {
    await prisma.notificationEventRule.createMany({
      data: missingDefaults.map((r) => ({
        ispId: numericIspId,
        name: r.name,
        eventKey: r.eventKey,
        daysOffset: r.daysOffset,
        sendSms: Boolean(r.sendSms),
        sendEmail: Boolean(r.sendEmail),
        smsTemplate: r.smsTemplate,
        emailSubject: r.emailSubject,
        emailTemplate: r.emailTemplate,
        isActive: Boolean(r.isActive)
      }))
    });
  }
}

function renderVars(template, vars = {}) {
  return String(template || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const val = vars[key];
    return val !== undefined && val !== null ? String(val) : '';
  });
}

async function resolveActiveSmsClient(prisma, ispId) {
  const services = await prisma.iSPService.findMany({
    where: {
      ispId: Number(ispId),
      service: { code: { in: [SERVICE_CODES.SPARROWSMS, SERVICE_CODES.AAKASHSMS] } },
      isActive: true,
      isEnabled: true,
      isDeleted: false
    },
    include: { service: true }
  });
  if (!services.length) return null;
  const preferred = services.find((s) => s.config && s.config.isDefault === true) || services[0];
  return ServiceFactory.getClient(preferred.service.code, Number(ispId));
}

async function getNotificationChannelFlags(prisma, ispId) {
  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: { in: ['enableSmsService', 'smsNotifications', 'enableEmailService', 'emailNotifications'] }
    }
  });
  const map = rows.reduce((acc, r) => {
    acc[r.key] = String(r.value || '').trim().toLowerCase();
    return acc;
  }, {});
  return {
    smsAllowed: map.enableSmsService === 'true' && map.smsNotifications === 'true',
    emailAllowed: map.enableEmailService === 'true' && map.emailNotifications === 'true'
  };
}

async function sendAndLogNotification(prisma, {
  ispId,
  customerId,
  branchId = null,
  subBranchId = null,
  ruleId = null,
  eventKey,
  channel,
  recipient,
  subject = null,
  message,
  vars = null,
  dedupKey
}) {
  const cleanRecipient = String(recipient || '').trim();
  if (!cleanRecipient || !message) return { skipped: true, reason: 'MISSING_RECIPIENT_OR_MESSAGE' };

  const channelUpper = String(channel || '').toUpperCase();
  const flags = await getNotificationChannelFlags(prisma, ispId);

  let branchSms = null;
  let finalMessage = message;
  if (channelUpper === 'SMS') {
    const resolvedBranchId = await resolveRecipientBranchId(prisma, {
      ispId,
      branchId,
      subBranchId,
      customerId,
      phone: cleanRecipient
    });
    branchSms = await resolveBranchSmsPolicyAndClient(prisma, {
      ispId,
      branchId: resolvedBranchId,
      eventKey
    });
    if (!branchSms.allowed) {
      return { skipped: true, reason: branchSms.reason || 'BRANCH_SMS_DISABLED' };
    }
    if (!branchSms.useOwnGateway && !flags.smsAllowed) {
      return { skipped: true, reason: 'SMS_NOTIFICATIONS_DISABLED' };
    }
    if (branchSms.eventOverride?.template && vars) {
      finalMessage = renderSmsPlaceholders(branchSms.eventOverride.template, vars);
    }
  }
  if (channelUpper === 'EMAIL' && !flags.emailAllowed) {
    return { skipped: true, reason: 'EMAIL_NOTIFICATIONS_DISABLED' };
  }

  const finalDedupKey = String(
    dedupKey ||
    `${eventKey}:${new Date().toISOString().slice(0, 10)}:${crypto.createHash('sha1').update(finalMessage).digest('hex').slice(0, 12)}`
  ).slice(0, 155);

  const dup = await prisma.customerNotificationLog.findFirst({
    where: {
      ispId: Number(ispId),
      customerId: Number(customerId),
      channel: channelUpper,
      dedupKey: finalDedupKey
    },
    select: { id: true }
  });
  if (dup) {
    return { skipped: true, reason: 'DUPLICATE_PREVENTED' };
  }

  let status = 'SENT';
  let providerResponse = null;

  try {
    if (channelUpper === 'SMS') {
      const client = branchSms?.useOwnGateway
        ? branchSms.client
        : await resolveActiveSmsClient(prisma, ispId);
      if (!client) {
        return { skipped: true, reason: 'SMS_SERVICE_NOT_ENABLED' };
      }
      const res = await client.sendSms(cleanRecipient, finalMessage);
      providerResponse = JSON.stringify(res || {});
    } else if (channelUpper === 'EMAIL') {
      const { sendMail } = require('../utils/mailHelper');
      const res = await sendMail(ispId, {
        to: cleanRecipient,
        subject: subject || 'Notification',
        text: finalMessage,
        html: `<p>${String(finalMessage).replace(/\n/g, '<br/>')}</p>`
      });
      providerResponse = JSON.stringify(res || { sent: true });
    }
  } catch (err) {
    status = 'FAILED';
    providerResponse = err.message;
  }

  await prisma.customerNotificationLog.create({
    data: {
      ispId: Number(ispId),
      customerId: Number(customerId),
      ruleId: ruleId ? Number(ruleId) : null,
      eventKey: String(eventKey),
      channel: channelUpper,
      recipient: cleanRecipient,
      subject: subject ? String(subject).slice(0, 200) : null,
      message: finalMessage,
      dedupKey: finalDedupKey,
      status,
      providerResponse: providerResponse ? String(providerResponse).slice(0, 2000) : null
    }
  }).catch(() => {});

  return { sent: status === 'SENT', status, dedupKey: finalDedupKey };
}

async function runScheduledNotificationEvents(prisma, ispId, options = {}) {
  if (!options.manual && process.uptime() < 120) {
    console.log(`[NOTIFICATION EVENTS] Skipping scheduled SMS/Email run during backend startup cooldown (${Math.round(process.uptime())}s uptime) for ISP ${ispId}`);
    return { rulesEvaluated: 0, smsSent: 0, emailSent: 0, skipped: 0, reason: 'STARTUP_COOLDOWN' };
  }
  await seedDefaultRulesIfEmpty(prisma, ispId);
  const flags = await getNotificationChannelFlags(prisma, ispId);
  if (!flags.smsAllowed && !flags.emailAllowed) {
    return { rulesEvaluated: 0, smsSent: 0, emailSent: 0, skipped: 0, reason: 'NOTIFICATIONS_DISABLED' };
  }

  const rules = await prisma.notificationEventRule.findMany({
    where: {
      ispId: Number(ispId),
      isActive: true,
      eventKey: { in: ['before_expiry', 'on_expiry', 'after_expiry', 'trial_before_expiry'] }
    }
  });

  const summary = { rulesEvaluated: rules.length, smsSent: 0, emailSent: 0, skipped: 0 };
  const now = new Date();
  const NPT_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;
  const nptNow = new Date(now.getTime() + NPT_OFFSET_MS);

  for (const rule of rules) {
    const offset = Number(rule.daysOffset || 0);
    const nptTarget = new Date(nptNow);
    if (rule.eventKey === 'before_expiry' || rule.eventKey === 'trial_before_expiry') nptTarget.setUTCDate(nptTarget.getUTCDate() + offset);
    else if (rule.eventKey === 'after_expiry') nptTarget.setUTCDate(nptTarget.getUTCDate() - offset);

    // Nepal local day bounds converted back to UTC for querying planEnd
    const startOfDay = new Date(Date.UTC(nptTarget.getUTCFullYear(), nptTarget.getUTCMonth(), nptTarget.getUTCDate(), 0, 0, 0, 0) - NPT_OFFSET_MS);
    const endOfDay = new Date(Date.UTC(nptTarget.getUTCFullYear(), nptTarget.getUTCMonth(), nptTarget.getUTCDate(), 23, 59, 59, 999) - NPT_OFFSET_MS);

    const subs = await prisma.customerSubscription.findMany({
      where: {
        planEnd: { gte: startOfDay, lte: endOfDay },
        customer: { ispId: Number(ispId), isDeleted: false }
      },
      include: {
        customer: {
          include: {
            lead: { select: { firstName: true, lastName: true, phoneNumber: true, email: true, branchId: true, subBranchId: true } },
            connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } }
          }
        },
        packagePrice: { include: { packagePlanDetails: { select: { planName: true } } } }
      }
    });

    for (const sub of subs) {
      const cust = sub.customer;
      if (!cust) continue;
      const isTrialAccount = Boolean(sub.isTrial) || String(cust.status || '').toLowerCase() === 'trial';
      if (rule.eventKey === 'trial_before_expiry' && !isTrialAccount) continue;
      if (rule.eventKey !== 'trial_before_expiry' && isTrialAccount) continue;
      const customerName = cust.lead
        ? `${cust.lead.firstName || ''} ${cust.lead.lastName || ''}`.trim()
        : (cust.customerUniqueId || `Customer #${cust.id}`);
      const planName = sub.packagePrice?.packagePlanDetails?.planName || sub.packagePrice?.packageName || 'Internet Package';
      const expiryDateStr = sub.planEnd ? new Date(sub.planEnd).toISOString().slice(0, 10) : '';
      const vars = {
        customerName,
        customerId: cust.customerUniqueId || String(cust.id),
        username: cust.connectionUsers?.[0]?.username || '',
        planName,
        expiryDate: expiryDateStr,
        daysRemaining: String(offset)
      };
      const dedupKey = `${rule.eventKey}:rule-${rule.id}:${expiryDateStr}`;

      if (rule.sendSms && rule.smsTemplate) {
        const phone = cust.lead?.phoneNumber || null;
        if (phone) {
          const r = await sendAndLogNotification(prisma, {
            ispId,
            customerId: cust.id,
            branchId: cust.branchId || cust.lead?.branchId || null,
            subBranchId: cust.subBranchId || cust.lead?.subBranchId || null,
            ruleId: rule.id,
            eventKey: rule.eventKey,
            channel: 'SMS',
            recipient: phone,
            message: renderVars(rule.smsTemplate, vars),
            vars,
            dedupKey
          });
          if (r.sent) summary.smsSent++;
          else summary.skipped++;
        }
      }

      if (rule.sendEmail && rule.emailTemplate) {
        const email = cust.lead?.email || null;
        if (email) {
          const r = await sendAndLogNotification(prisma, {
            ispId,
            customerId: cust.id,
            ruleId: rule.id,
            eventKey: rule.eventKey,
            channel: 'EMAIL',
            recipient: email,
            subject: renderVars(rule.emailSubject || rule.name, vars),
            message: renderVars(rule.emailTemplate, vars),
            dedupKey
          });
          if (r.sent) summary.emailSent++;
          else summary.skipped++;
        }
      }
    }
  }

  return summary;
}

async function triggerEventByKey(prisma, ispId, eventKey, { customerId, branchId = null, subBranchId = null, phone = null, email = null, vars = {}, dedupKey = null } = {}) {
  if (!ispId || !customerId || !eventKey) return { sent: false, reason: 'INVALID_ARGS' };
  await seedDefaultRulesIfEmpty(prisma, ispId);
  const flags = await getNotificationChannelFlags(prisma, ispId);
  if (!flags.smsAllowed && !flags.emailAllowed) return { sent: false, reason: 'NOTIFICATIONS_DISABLED' };

  const rules = await prisma.notificationEventRule.findMany({
    where: { ispId: Number(ispId), isActive: true, eventKey: String(eventKey) }
  });
  let smsSent = 0;
  let emailSent = 0;
  for (const rule of rules) {
    if (rule.sendSms && rule.smsTemplate && phone) {
      const r = await sendAndLogNotification(prisma, {
        ispId,
        customerId,
        branchId,
        subBranchId,
        ruleId: rule.id,
        eventKey,
        channel: 'SMS',
        recipient: phone,
        message: renderVars(rule.smsTemplate, vars),
        vars,
        dedupKey: dedupKey || `${eventKey}:rule-${rule.id}:${customerId}`
      });
      if (r.sent) smsSent++;
    }
    if (rule.sendEmail && rule.emailTemplate && email) {
      const r = await sendAndLogNotification(prisma, {
        ispId,
        customerId,
        branchId,
        subBranchId,
        ruleId: rule.id,
        eventKey,
        channel: 'EMAIL',
        recipient: email,
        subject: renderVars(rule.emailSubject || rule.name, vars),
        message: renderVars(rule.emailTemplate, vars),
        vars,
        dedupKey: dedupKey || `${eventKey}:rule-${rule.id}:${customerId}`
      });
      if (r.sent) emailSent++;
    }
  }
  return { sent: smsSent > 0 || emailSent > 0, smsSent, emailSent };
}

module.exports = {
  ensureNotificationEventSchema,
  seedDefaultRulesIfEmpty,
  sendAndLogNotification,
  runScheduledNotificationEvents,
  triggerEventByKey
};

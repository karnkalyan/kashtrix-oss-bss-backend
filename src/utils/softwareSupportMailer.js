const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const { enqueueJob } = require('./backgroundQueue');
const { ensureFinanceSchemaOnce } = require('./ensureFinanceSchema');

const SUPPORT_EMAIL_USER = 'support@simulcast.com.np';
const SUPPORT_EMAIL_PASS = 'support@simulcast';
const SUPPORT_EMAIL_FROM_NAME = 'Simulcast Software Support';
const SUPPORT_EMAIL_FROM = `"${SUPPORT_EMAIL_FROM_NAME}" <${SUPPORT_EMAIL_USER}>`;
const SUPPORT_EMAIL_RECIPIENTS = [
  'karnkalyan@gmail.com',
  'support@simulcast.com.np',
  'bipin@simulcast.com.np',
  'kalyan@simulcast.com.np'
];
const SUPPORT_SUBJECT_PREFIX = '[Software Support]';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email = '') {
  return EMAIL_REGEX.test(String(email || '').trim());
}

function parseEmailList(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = trimmed.split(/[\s,;]+/);
      }
    } else {
      list = trimmed.split(/[\s,;]+/);
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function escapeHtml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getDefaultEmailConfig() {
  return {
    configKey: 'SOFTWARE_SUPPORT',
    isEnabled: true,
    fromName: SUPPORT_EMAIL_FROM_NAME,
    fromEmail: SUPPORT_EMAIL_USER,
    replyToEmail: SUPPORT_EMAIL_USER,
    toEmails: [...SUPPORT_EMAIL_RECIPIENTS],
    ccEmails: [],
    subjectPrefix: SUPPORT_SUBJECT_PREFIX,
    smtpHost: '',
    smtpPort: null,
    smtpSecure: null,
    smtpUser: SUPPORT_EMAIL_USER,
    smtpPass: '',
    hasSmtpPass: false,
    updatedAt: null
  };
}

/**
 * Loads the dedicated Software Support Forum email configuration from DB (falling back to defaults).
 * This configuration applies strictly to Software Support Forum notifications only.
 */
async function getSoftwareSupportEmailConfig(prisma) {
  const defaults = getDefaultEmailConfig();
  if (!prisma) return defaults;

  try {
    await ensureFinanceSchemaOnce(prisma);
    const row = await prisma.softwareSupportEmailSetting.findUnique({
      where: { configKey: 'SOFTWARE_SUPPORT' }
    });
    if (!row) return defaults;

    const toEmails = parseEmailList(row.toEmailsJson);
    const ccEmails = parseEmailList(row.ccEmailsJson);

    return {
      configKey: row.configKey || 'SOFTWARE_SUPPORT',
      isEnabled: row.isEnabled !== undefined ? Boolean(row.isEnabled) : true,
      fromName: String(row.fromName || '').trim() || SUPPORT_EMAIL_FROM_NAME,
      fromEmail: String(row.fromEmail || '').trim().toLowerCase() || SUPPORT_EMAIL_USER,
      replyToEmail: String(row.replyToEmail || '').trim().toLowerCase(),
      toEmails: toEmails.length > 0 ? toEmails : [...SUPPORT_EMAIL_RECIPIENTS],
      ccEmails,
      subjectPrefix: row.subjectPrefix !== null && row.subjectPrefix !== undefined
        ? String(row.subjectPrefix).trim()
        : SUPPORT_SUBJECT_PREFIX,
      smtpHost: String(row.smtpHost || '').trim(),
      smtpPort: row.smtpPort ? Number(row.smtpPort) : null,
      smtpSecure: row.smtpSecure !== null && row.smtpSecure !== undefined ? Boolean(row.smtpSecure) : null,
      smtpUser: String(row.smtpUser || '').trim(),
      smtpPass: row.smtpPass ? String(row.smtpPass) : '',
      hasSmtpPass: Boolean(row.smtpPass),
      updatedAt: row.updatedAt || null
    };
  } catch (err) {
    console.warn('[SoftwareSupportMailer] Failed to load DB email config, using defaults:', err.message);
    return defaults;
  }
}

function getTransportCandidates(fallbackHost = null, fallbackPort = null) {
  const candidates = [];
  if (process.env.SUPPORT_SMTP_HOST) {
    const port = Number(process.env.SUPPORT_SMTP_PORT || 465);
    candidates.push({
      host: process.env.SUPPORT_SMTP_HOST,
      port,
      secure: process.env.SUPPORT_SMTP_SECURE !== undefined
        ? String(process.env.SUPPORT_SMTP_SECURE).toLowerCase() === 'true'
        : port === 465
    });
  }
  candidates.push(
    { host: 'mail.simulcast.com.np', port: 465, secure: true },
    { host: 'mail.simulcast.com.np', port: 587, secure: false },
    { host: 'simulcast.com.np', port: 465, secure: true },
    { host: 'simulcast.com.np', port: 587, secure: false }
  );
  if (fallbackHost) {
    const port = Number(fallbackPort || 465);
    candidates.push({
      host: fallbackHost,
      port,
      secure: port === 465
    });
  }
  return candidates;
}

/**
 * Send Software Support Forum email using the dedicated Super Admin Software Support Email configuration.
 */
async function sendWithSupportCredentials({
  subject,
  html,
  text,
  attachments = [],
  prisma = null,
  ispId = null,
  configOverride = null
}) {
  const savedCfg = await getSoftwareSupportEmailConfig(prisma);
  const cfg = configOverride
    ? {
        ...savedCfg,
        ...configOverride,
        smtpPass: configOverride.clearSmtpPass
          ? ''
          : (String(configOverride.smtpPass || '').trim() || savedCfg.smtpPass || '')
      }
    : savedCfg;

  if (!cfg.isEnabled && !configOverride?.forceSend) {
    return {
      success: false,
      skipped: true,
      error: 'Software Support email notifications are currently disabled.'
    };
  }

  const toList = parseEmailList(cfg.toEmails).filter(isValidEmail);
  if (toList.length === 0) {
    return {
      success: false,
      error: 'No valid To recipients configured for Software Support emails.'
    };
  }
  const ccList = parseEmailList(cfg.ccEmails).filter(isValidEmail);

  const fromEmail = isValidEmail(cfg.fromEmail) ? String(cfg.fromEmail).trim() : SUPPORT_EMAIL_USER;
  const fromName = String(cfg.fromName || SUPPORT_EMAIL_FROM_NAME).trim().replace(/"/g, '');
  const fromHeader = fromName ? `"${fromName}" <${fromEmail}>` : fromEmail;
  const replyTo = isValidEmail(cfg.replyToEmail) ? String(cfg.replyToEmail).trim() : fromEmail;

  const authUser = String(cfg.smtpUser || fromEmail || SUPPORT_EMAIL_USER).trim();
  const authPass = cfg.smtpPass || (authUser.toLowerCase() === SUPPORT_EMAIL_USER ? SUPPORT_EMAIL_PASS : '');

  let candidates = [];
  if (cfg.smtpHost && String(cfg.smtpHost).trim()) {
    const port = Number(cfg.smtpPort || 465);
    const secure = cfg.smtpSecure !== null && cfg.smtpSecure !== undefined
      ? Boolean(cfg.smtpSecure)
      : port === 465;
    candidates = [{ host: String(cfg.smtpHost).trim(), port, secure }];
  } else {
    let fallbackHost = null;
    let fallbackPort = null;
    if (prisma && ispId) {
      try {
        const smtpSettings = await prisma.iSPSettings.findMany({
          where: { ispId: Number(ispId), key: { in: ['smtpHost', 'smtpPort'] } },
          select: { key: true, value: true }
        });
        const map = Object.fromEntries(smtpSettings.map((s) => [s.key, s.value]));
        fallbackHost = map.smtpHost || null;
        fallbackPort = map.smtpPort || null;
      } catch (_) {
        // Ignore optional fallback lookup failure
      }
    }
    candidates = getTransportCandidates(fallbackHost, fallbackPort);
  }

  let lastError = null;

  for (const candidate of candidates) {
    try {
      const transportConfig = {
        host: candidate.host,
        port: candidate.port,
        secure: candidate.secure,
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
        tls: { rejectUnauthorized: false }
      };
      if (authUser && authPass) {
        transportConfig.auth = { user: authUser, pass: authPass };
      }

      const transporter = nodemailer.createTransport(transportConfig);

      const mailOptions = {
        from: fromHeader,
        replyTo,
        to: toList.join(', '),
        subject,
        text,
        html,
        attachments
      };
      if (ccList.length > 0) {
        mailOptions.cc = ccList.join(', ');
      }

      const info = await transporter.sendMail(mailOptions);

      console.log('[SoftwareSupportMailer] Email dispatched:', {
        host: candidate.host,
        port: candidate.port,
        from: fromHeader,
        to: toList,
        cc: ccList,
        messageId: info.messageId,
        accepted: info.accepted
      });
      return {
        success: true,
        messageId: info.messageId,
        host: candidate.host,
        port: candidate.port,
        resolvedFrom: fromHeader,
        resolvedTo: toList,
        resolvedCc: ccList
      };
    } catch (err) {
      lastError = err;
      console.warn(`[SoftwareSupportMailer] Failed via ${candidate.host}:${candidate.port}: ${err.message}`);
    }
  }

  return {
    success: false,
    error: lastError?.message || `Unable to connect to mail server for ${fromEmail}`
  };
}

function buildScreenshotAttachments(screenshots = []) {
  const attachments = [];
  for (const shot of (Array.isArray(screenshots) ? screenshots : [])) {
    const rawUrl = String(shot?.url || '');
    const relPath = rawUrl.replace(/^\/+/, '');
    if (!relPath) continue;
    const diskPath = path.resolve(__dirname, '../../', relPath);
    if (fs.existsSync(diskPath)) {
      attachments.push({
        filename: shot.filename || path.basename(diskPath),
        path: diskPath
      });
    }
  }
  return attachments;
}

/**
 * Queues a Software Support Forum notification email using Super Admin Software Support Email settings.
 */
function queueSoftwareSupportEmail(prisma, { eventType = 'CREATED', issue, comment = null, actor = null }) {
  if (!issue) return;

  enqueueJob(`software support email ${issue.ticketNumber} (${eventType})`, async () => {
    const cfg = await getSoftwareSupportEmailConfig(prisma);
    if (!cfg.isEnabled) {
      if (eventType === 'CREATED' && prisma?.softwareSupportIssue) {
        await prisma.softwareSupportIssue.update({
          where: { id: issue.id },
          data: {
            emailSent: false,
            emailError: 'Software Support email delivery disabled in Super Admin setup.'
          }
        }).catch(() => {});
      }
      return;
    }

    const screenshots = (() => {
      try {
        return JSON.parse(issue.screenshotsJson || '[]');
      } catch {
        return [];
      }
    })();

    const commentAttachments = (() => {
      try {
        return JSON.parse(comment?.attachmentsJson || '[]');
      } catch {
        return [];
      }
    })();

    const allShots = [...screenshots, ...commentAttachments];
    const attachments = buildScreenshotAttachments(allShots);

    const statusBadge = String(issue.status || 'OPENED').replace(/_/g, ' ');
    const typeBadge = String(issue.issueType || 'CASUAL').replace(/_/g, ' ');
    const actorLabel = actor
      ? `${actor.name || actor.email} (${actor.email})`
      : `${issue.createdBy?.name || issue.createdBy?.email || 'User'}`;

    let resolvedIspName = String(issue.isp?.companyName || '').trim();
    if (!resolvedIspName && issue.ispId && prisma?.iSP) {
      try {
        const ispRec = await prisma.iSP.findUnique({
          where: { id: Number(issue.ispId) },
          select: { companyName: true }
        });
        resolvedIspName = String(ispRec?.companyName || '').trim();
      } catch (_) {
        // Ignore lookup error
      }
    }

    const orgLabel = resolvedIspName || `ISP #${issue.ispId}`;
    const branchLabel = issue.branch?.name ? ` / ${issue.branch.name}` : '';

    const eventTag = eventType === 'STATUS'
      ? `[Status: ${statusBadge}]`
      : eventType === 'COMMENT'
        ? `[Forum Reply]`
        : `[${typeBadge}]`;

    const ispBracket = resolvedIspName ? `[${resolvedIspName}]` : '';
    const prefixPart = cfg.subjectPrefix
      ? (ispBracket ? `${ispBracket}-${cfg.subjectPrefix} ` : `${cfg.subjectPrefix} `)
      : (ispBracket ? `${ispBracket} ` : '');
    const subject = `${prefixPart}${issue.ticketNumber} ${eventTag} ${issue.title}`.trim();

    const html = `
      <div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;margin:0 auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;color:#0f172a;">
        <div style="background:#0f172a;color:#ffffff;padding:18px 22px;">
          <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#94a3b8;">Software Support Forum</div>
          <h2 style="margin:6px 0 0;font-size:18px;">${escapeHtml(issue.ticketNumber)} — ${escapeHtml(issue.title)}</h2>
        </div>
        <div style="padding:20px 22px;background:#ffffff;">
          <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px;">
            <tr><td style="padding:6px 0;color:#64748b;width:150px;"><strong>Issue Type</strong></td><td style="padding:6px 0;"><strong>${escapeHtml(typeBadge)}</strong></td></tr>
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Status</strong></td><td style="padding:6px 0;"><strong>${escapeHtml(statusBadge)}</strong></td></tr>
            ${issue.moduleName ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Module</strong></td><td style="padding:6px 0;">${escapeHtml(issue.moduleName)}</td></tr>` : ''}
            ${issue.frequency ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Frequency</strong></td><td style="padding:6px 0;">${escapeHtml(issue.frequency)}</td></tr>` : ''}
            ${issue.referenceContext ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Reference / ID</strong></td><td style="padding:6px 0;">${escapeHtml(issue.referenceContext)}</td></tr>` : ''}
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Submitted By</strong></td><td style="padding:6px 0;">${escapeHtml(actorLabel)}</td></tr>
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Organization</strong></td><td style="padding:6px 0;">${escapeHtml(orgLabel + branchLabel)}</td></tr>
            ${issue.pageUrl ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Affected Page</strong></td><td style="padding:6px 0;">${escapeHtml(issue.pageUrl)}</td></tr>` : ''}
          </table>

          ${comment ? `
          <div style="margin-bottom:16px;padding:12px 14px;background:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;">
            <div style="font-size:12px;font-weight:700;color:#1d4ed8;margin-bottom:4px;">Latest Update / Forum Reply</div>
            <div style="white-space:pre-wrap;font-size:13px;">${escapeHtml(comment.comment)}</div>
          </div>` : ''}

          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Description</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.description)}</div>
          </div>

          ${issue.scenario ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Scenario Where Issue Arises</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.scenario)}</div>
          </div>` : ''}

          ${issue.expectedBehavior ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Expected Result</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.expectedBehavior)}</div>
          </div>` : ''}

          ${issue.actualBehavior ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Actual Result</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.actualBehavior)}</div>
          </div>` : ''}

          <div style="font-size:12px;color:#64748b;margin-top:16px;">
            Attached Screenshots: ${attachments.length} file(s).
          </div>
        </div>
      </div>
    `;

    const text = [
      `Software Support Forum: ${issue.ticketNumber}`,
      `Title: ${issue.title}`,
      `Type: ${typeBadge}`,
      `Status: ${statusBadge}`,
      issue.moduleName ? `Module: ${issue.moduleName}` : '',
      issue.frequency ? `Frequency: ${issue.frequency}` : '',
      issue.referenceContext ? `Reference: ${issue.referenceContext}` : '',
      `By: ${actorLabel}`,
      `Org: ${orgLabel}${branchLabel}`,
      issue.pageUrl ? `Page: ${issue.pageUrl}` : '',
      comment ? `\nLatest Update:\n${comment.comment}` : '',
      `\nDescription:\n${issue.description}`,
      issue.scenario ? `\nScenario:\n${issue.scenario}` : '',
      issue.expectedBehavior ? `\nExpected Result:\n${issue.expectedBehavior}` : '',
      issue.actualBehavior ? `\nActual Result:\n${issue.actualBehavior}` : ''
    ].filter(Boolean).join('\n');

    const res = await sendWithSupportCredentials({
      subject,
      html,
      text,
      attachments,
      prisma,
      ispId: issue.ispId
    });

    if (eventType === 'CREATED' && prisma?.softwareSupportIssue) {
      await prisma.softwareSupportIssue.update({
        where: { id: issue.id },
        data: {
          emailSent: Boolean(res.success),
          emailError: res.success ? null : String(res.error || 'Email delivery failed').slice(0, 1000)
        }
      }).catch(() => {});
    }
  });
}

module.exports = {
  SUPPORT_EMAIL_USER,
  SUPPORT_EMAIL_FROM_NAME,
  SUPPORT_EMAIL_FROM,
  SUPPORT_EMAIL_RECIPIENTS,
  SUPPORT_SUBJECT_PREFIX,
  isValidEmail,
  parseEmailList,
  getDefaultEmailConfig,
  getSoftwareSupportEmailConfig,
  sendWithSupportCredentials,
  queueSoftwareSupportEmail
};

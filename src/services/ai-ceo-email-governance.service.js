const { ImapFlow } = require('imapflow');
const { sendMail } = require('../utils/mailHelper');
const { loadCredentials } = require('./device-management/device-credential.service');
const { sealTaskCredentials, openTaskCredentials, extractTaskCredentials } = require('./ai-nas-task-executor.service');
const { emitWorkforceEvent } = require('./ai-workforce-events.service');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

const MULTI_VENDOR_CWMP_AUTH = 'AUTH(username, password) OR AUTH("itms", "") OR AUTH("admin", "admin")';

async function getEmailGovernanceSettings(prisma, ispId) {
  const [rows, isp] = await Promise.all([
    prisma.iSPSettings.findMany({
      where: {
        ispId,
        key: {
          in: [
            'smtpHost', 'smtpPort', 'smtpUser', 'smtpFrom', 'smtpPass', 'enableEmailService',
            'imapHost', 'imapPort', 'imapUser', 'imapPass', 'imapSecure',
            'aiCeoApprovalEmail'
          ]
        }
      }
    }).catch(() => []),
    prisma.iSP.findFirst({ where: { id: ispId }, select: { companyName: true, masterEmail: true } }).catch(() => null)
  ]);
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const companyEmail = String(map.smtpFrom || map.smtpUser || '').trim() || null;
  const approverEmail = String(
    map.aiCeoApprovalEmail || process.env.AI_CEO_APPROVAL_EMAIL || 'er.kalyankarn@gmail.com'
  ).trim() || 'er.kalyankarn@gmail.com';
  return {
    companyName: isp?.companyName || null,
    approverEmail,
    companyEmail,
    smtpHost: map.smtpHost || null,
    smtpPort: map.smtpPort ? Number(map.smtpPort) : null,
    smtpConfigured: Boolean(map.smtpHost && map.smtpPort && map.smtpUser && map.smtpPass && map.enableEmailService !== 'false'),
    imapConfigured: Boolean(map.imapHost && map.imapUser && map.imapPass),
    imapHost: map.imapHost || null,
    imapPort: Number(map.imapPort || 993),
    imapUser: map.imapUser || null,
    imapPass: map.imapPass || null,
    imapSecure: map.imapSecure !== 'false'
  };
}

/**
 * CEO AI resolves stored credentials inside ManagedDevice/ISPService without leaking plaintext secrets,
 * or triggers an external Admin Approval Email when extra authorization/credentials are required.
 */
async function resolveOrRequestCredentialAccess({
  prisma,
  ispId,
  user,
  requestedBySlug = 'noc',
  targetHost = null,
  actionTitle,
  actionDetails,
  requireEmailApproval = true,
  actionKind = 'GENIEACS_MULTI_VENDOR_AUTH',
  extraPayload = {}
}) {
  const [ceoAgent, requesterAgent, emailCfg] = await Promise.all([
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'ceo' }, select: { id: true, name: true, slug: true, avatar: true, department: true } }),
    prisma.aiAgent.findFirst({ where: { ispId, slug: String(requestedBySlug || 'noc').toLowerCase() }, select: { id: true, name: true, slug: true, avatar: true, department: true } }),
    getEmailGovernanceSettings(prisma, ispId)
  ]);

  let storedDeviceAccess = null;
  if (targetHost) {
    const dev = await prisma.managedDevice.findFirst({
      where: { ispId, host: String(targetHost).trim(), isDeleted: false },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, host: true, deviceType: true, managementPort: true }
    }).catch(() => null);
    if (dev) {
      const creds = await loadCredentials(prisma, dev.id).catch(() => ({}));
      storedDeviceAccess = {
        deviceId: dev.id,
        deviceName: dev.name,
        host: dev.host,
        hasSshCredentials: Boolean(creds?.sshUsername && creds?.sshPassword),
        hasApiCredentials: Boolean(creds?.apiUsername || creds?.apiToken || creds?.apiPassword)
      };
    }
  }

  if (requesterAgent && ceoAgent) {
    emitWorkforceEvent(ispId, {
      type: 'agent_communicating',
      action: 'CREDENTIAL_PERMISSION_REQUEST',
      toolName: 'requestCeoEmailPermission',
      fromAgent: requesterAgent,
      toAgent: ceoAgent,
      target: targetHost || actionTitle,
      summary: `${requesterAgent.name} asking CEO AI for permission/credentials: ${actionTitle}`,
      status: 'WORKING'
    }, user?.id);
  }

  if (!requireEmailApproval && storedDeviceAccess?.hasSshCredentials) {
    const approval = ceoAgent && prisma.aiAgentApproval?.create
      ? await prisma.aiAgentApproval.create({
          data: {
            ispId,
            agentId: requesterAgent?.id || ceoAgent.id,
            requestedBy: user?.id || 1,
            assignedTo: ceoAgent.id,
            approvalType: 'CREDENTIAL_GRANT',
            status: 'APPROVED',
            reason: `CEO AI granted scoped stored SSH/device access (${storedDeviceAccess.deviceName} ${storedDeviceAccess.host}) to ${requesterAgent?.name || requestedBySlug}. ${actionDetails || ''}`.slice(0, 1000),
            approvedAt: new Date()
          }
        }).catch(() => null)
      : null;

    return {
      status: 'GRANTED_FROM_VAULT',
      approvalId: approval?.id || null,
      storedDeviceAccess,
      emailSent: false,
      message: `CEO AI verified existing vault credentials for ${storedDeviceAccess.deviceName} (${storedDeviceAccess.host}) and granted scoped access (#${approval?.id || 'AUTO'}).`
    };
  }

  // Create PENDING Email Approval + Task waiting for Admin email reply
  const approval = await prisma.aiAgentApproval.create({
    data: {
      ispId,
      agentId: requesterAgent?.id || ceoAgent?.id || 1,
      requestedBy: user?.id || 1,
      assignedTo: ceoAgent?.id || null,
      approvalType: 'EMAIL_PERMISSION',
      status: 'PENDING',
      reason: `${actionTitle} — ${actionDetails || ''}`.slice(0, 1000)
    }
  });

  const task = await prisma.aiAgentTask.create({
    data: {
      ispId,
      agentId: requesterAgent?.id || ceoAgent?.id || 1,
      requestedBy: user?.id || 1,
      title: `[KASHTRIX-AUTH-#${approval.id}] ${actionTitle}`.slice(0, 180),
      description: String(actionDetails || actionTitle).slice(0, 3000),
      taskType: 'CEO_EMAIL_PERMISSION',
      priority: 'HIGH',
      status: 'WAITING_INPUT',
      input: {
        approvalId: approval.id,
        actionKind,
        approverEmail: emailCfg.approverEmail,
        requestedBySlug,
        targetHost,
        sealedPayload: sealTaskCredentials(extraPayload || {})
      }
    }
  });

  await prisma.aiAgentApproval.update({
    where: { id: approval.id },
    data: { taskId: task.id }
  }).catch(() => {});

  const subject = `[KASHTRIX-AUTH-#${approval.id}] CEO AI Permission Request: ${actionTitle}`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:640px;line-height:1.5;color:#111827;">
      <h2 style="margin-bottom:8px;color:#1e293b;">Kashtrix CEO AI — Executive Permission &amp; Access Request</h2>
      <p>Hello Admin,</p>
      <p><strong>${requesterAgent?.name || requestedBySlug}</strong> requested <strong>CEO AI</strong> authorization for the following operation:</p>
      <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px 16px;margin:12px 0;">
        <div><strong>Approval Reference:</strong> <code>#KASHTRIX-AUTH-${approval.id}</code></div>
        <div><strong>Action:</strong> ${actionTitle}</div>
        ${targetHost ? `<div><strong>Target Host / System:</strong> ${targetHost}</div>` : ''}
        <div style="margin-top:6px;"><strong>Technical Context:</strong><br/>${String(actionDetails || '').replace(/\n/g, '<br/>')}</div>
      </div>
      <p><strong>How to respond:</strong></p>
      <ul>
        <li>Reply <strong>APPROVE</strong> to authorize CEO AI &amp; NOC Senior AI to execute this change (or reply <strong>REJECT</strong> to decline).</li>
        <li>If extra credentials are needed, include them cleanly as <code>username: &lt;user&gt; password: &lt;pass&gt;</code> in your reply — CEO AI verifies replies via IMAP from <code>${emailCfg.approverEmail}</code> and forwards clearance securely without exposing secrets in chat.</li>
      </ul>
      <p style="font-size:12px;color:#64748b;">Sent autonomously by Kashtrix CEO AI Governance (${emailCfg.companyEmail || 'SMTP'}).</p>
    </div>
  `;

  let emailSent = false;
  let emailError = null;
  if (emailCfg.smtpConfigured) {
    try {
      const mailRes = await sendMail(
        ispId,
        {
          to: emailCfg.approverEmail,
          subject,
          text: `Kashtrix CEO AI Permission Request [#KASHTRIX-AUTH-${approval.id}]\nAction: ${actionTitle}\nDetails: ${actionDetails}\n\nReply APPROVE or REJECT to verify and grant permission to ${requesterAgent?.name || requestedBySlug}.`,
          html
        },
        { ignoreNotificationSetting: true }
      );
      if (mailRes?.success) {
        emailSent = true;
      } else {
        emailError = mailRes?.error || 'SMTP server did not accept the message';
      }
    } catch (err) {
      emailError = err.message || 'SMTP send failed';
    }
  } else {
    emailError = 'Company SMTP settings are incomplete in ISPSettings.';
  }

  emitWorkforceEvent(ispId, {
    type: 'agent_communicating',
    action: 'EMAIL_PERMISSION_SENT',
    toolName: 'requestCeoEmailPermission',
    fromAgent: ceoAgent || { name: 'CEO AI Agent', slug: 'ceo' },
    toAgent: requesterAgent,
    target: emailCfg.approverEmail,
    summary: emailSent
      ? `CEO AI emailed ${emailCfg.approverEmail} ([KASHTRIX-AUTH-#${approval.id}]) for permission; awaiting reply verification.`
      : `CEO AI logged permission #${approval.id} (${emailError})`,
    status: emailSent ? 'WORKING' : 'FAILED'
  }, user?.id);

  return {
    status: 'AWAITING_EMAIL_APPROVAL',
    approvalId: approval.id,
    taskId: task.id,
    approverEmail: emailCfg.approverEmail,
    companyEmail: emailCfg.companyEmail,
    emailSent,
    emailError,
    storedDeviceAccess,
    subject,
    message: emailSent
      ? `CEO AI sent permission request email [#KASHTRIX-AUTH-${approval.id}] from ${emailCfg.companyEmail} to ${emailCfg.approverEmail}. Once you reply APPROVE, CEO AI will verify the reply via IMAP and grant NOC Senior execution access.`
      : `Created approval #${approval.id}, but email delivery reported: ${emailError}`
  };
}

async function applyGenieAcsMultiVendorConfig(prisma, ispId) {
  const genie = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, ispId, prisma);
  if (!genie?.client) throw new Error('GenieACS client not configured.');

  // 1. Update cwmp.connectionRequestAuth so Nokia (itms/""), Huawei (admin/admin), & device-reported creds all succeed
  await genie.client.put(
    `/config/${encodeURIComponent('cwmp.connectionRequestAuth')}`,
    JSON.stringify(MULTI_VENDOR_CWMP_AUTH),
    { headers: { 'Content-Type': 'application/json' }, timeout: 6000 }
  );

  // 2. Ensure 'inform' provision also reads ConnectionRequestUsername & ConnectionRequestPassword from ONT
  const provisions = await genie.getProvisions().catch(() => []);
  const informProv = provisions.find(p => p._id === 'inform');
  const currentScript = String(informProv?.script || '');
  if (!currentScript.includes('ConnectionRequestUsername')) {
    const nextScript = `${currentScript.trim()}\ndeclare("InternetGatewayDevice.ManagementServer.ConnectionRequestUsername", {value: now});\ndeclare("InternetGatewayDevice.ManagementServer.ConnectionRequestPassword", {value: now});\n`;
    await genie.uploadProvision('inform', nextScript);
  }

  // Verify live config back from GenieACS
  const cfg = await genie.client.get('/config', { timeout: 5000 }).then(r => r.data);
  const savedAuth = cfg.find(c => c._id === 'cwmp.connectionRequestAuth')?.value || null;
  return {
    updated: true,
    cwmpConnectionRequestAuth: savedAuth,
    informProvisionUpdated: true
  };
}

async function verifyEmailPermissionReplies({ prisma, ispId, approvalId = null, autoExecuteApproved = true }) {
  const emailCfg = await getEmailGovernanceSettings(prisma, ispId);
  if (!emailCfg.imapConfigured) {
    return { checked: false, error: 'IMAP settings (imapHost, imapUser, imapPass) are incomplete.' };
  }

  const pendingApprovals = await prisma.aiAgentApproval.findMany({
    where: {
      ispId,
      approvalType: 'EMAIL_PERMISSION',
      status: 'PENDING',
      ...(approvalId ? { id: Number(approvalId) } : {})
    },
    orderBy: { id: 'desc' },
    take: 15
  });

  if (!pendingApprovals.length) {
    return { checked: true, pendingCount: 0, matched: [], message: 'No pending email permission requests to verify.' };
  }

  const ceoAgent = await prisma.aiAgent.findFirst({ where: { ispId, slug: 'ceo' }, select: { id: true, name: true, slug: true } });
  const nocAgent = await prisma.aiAgent.findFirst({ where: { ispId, slug: 'noc' }, select: { id: true, name: true, slug: true } });

  const client = new ImapFlow({
    host: emailCfg.imapHost,
    port: emailCfg.imapPort,
    secure: emailCfg.imapSecure,
    auth: { user: emailCfg.imapUser, pass: emailCfg.imapPass },
    tls: { rejectUnauthorized: false },
    logger: false
  });

  const matched = [];
  let lock = null;
  try {
    await client.connect();
    lock = await client.getMailboxLock('INBOX');
    const sinceDate = new Date(Date.now() - 7 * 86400000);
    const uids = await client.search({ since: sinceDate }, { uid: true });
    const recentUids = uids.slice(-30);

    for await (const msg of client.fetch(recentUids, { envelope: true, source: true }, { uid: true })) {
      const fromAddr = String(msg.envelope?.from?.[0]?.address || '').toLowerCase();
      const subject = String(msg.envelope?.subject || '');
      const rawBody = msg.source ? msg.source.toString('utf8') : '';
      // Strip quoted previous email lines (`> ...` or `On ... wrote:`) so we inspect only the human's actual reply
      const cleanReply = rawBody
        .split(/\r?\nOn .+ wrote:\r?\n/i)[0]
        .split(/\r?\n>/)[0]
        .replace(/<[^>]+>/g, ' ')
        .trim();

      if (emailCfg.approverEmail && fromAddr !== emailCfg.approverEmail.toLowerCase()) {
        continue;
      }

      const refIdMatch = `${subject}\n${rawBody}`.match(/KASHTRIX-AUTH-#?(\d+)/i);
      const targetApproval = refIdMatch
        ? pendingApprovals.find(a => a.id === Number(refIdMatch[1]))
        : pendingApprovals[0];
      if (!targetApproval) continue;

      const isRejected = /\b(reject|rejected|deny|denied|decline|declined|stop|cancel)\b/i.test(cleanReply);
      const isApproved = !isRejected && /\b(approve|approved|yes|allow|allowed|grant|granted|ok|okay|proceed|go\s+ahead)\b/i.test(cleanReply);
      if (!isApproved && !isRejected) continue;

      const newStatus = isApproved ? 'APPROVED' : 'REJECTED';
      await prisma.aiAgentApproval.update({
        where: { id: targetApproval.id },
        data: {
          status: newStatus,
          ...(isApproved ? { approvedAt: new Date() } : { rejectedAt: new Date() }),
          reason: `${targetApproval.reason || ''} | Email ${newStatus} by ${fromAddr}`.slice(0, 1000)
        }
      });

      const suppliedCreds = extractTaskCredentials(cleanReply, {});
      const hasSuppliedCreds = Boolean(suppliedCreds?.username && suppliedCreds?.password);
      let linkedTask = targetApproval.taskId
        ? await prisma.aiAgentTask.findUnique({ where: { id: targetApproval.taskId } }).catch(() => null)
        : null;

      let executionOutcome = null;
      if (isApproved && linkedTask) {
        const nextInput = { ...(linkedTask.input || {}) };
        if (hasSuppliedCreds) {
          nextInput.sealedSuppliedCredentials = sealTaskCredentials(suppliedCreds);
        }
        await prisma.aiAgentTask.update({
          where: { id: linkedTask.id },
          data: { status: 'APPROVED', approvedBy: targetApproval.requestedBy, approvedAt: new Date(), input: nextInput }
        }).catch(() => {});

        if (autoExecuteApproved && nextInput.actionKind === 'GENIEACS_MULTI_VENDOR_AUTH') {
          executionOutcome = await applyGenieAcsMultiVendorConfig(prisma, ispId).catch(err => ({ updated: false, error: err.message }));
          if (executionOutcome?.updated) {
            await prisma.aiAgentTask.update({
              where: { id: linkedTask.id },
              data: { status: 'COMPLETED', completedAt: new Date(), output: executionOutcome }
            }).catch(() => {});
          }
        }
      }

      emitWorkforceEvent(ispId, {
        type: 'agent_communicating',
        action: isApproved ? 'EMAIL_APPROVED_FORWARDED' : 'EMAIL_REJECTED',
        toolName: 'verifyCeoEmailPermission',
        fromAgent: ceoAgent || { name: 'CEO AI Agent', slug: 'ceo' },
        toAgent: nocAgent || { name: 'NOC AI Agent', slug: 'noc' },
        target: `#KASHTRIX-AUTH-${targetApproval.id}`,
        summary: isApproved
          ? `CEO AI verified approval reply from ${fromAddr} (#${targetApproval.id}) -> granted execution clearance to NOC Senior${executionOutcome?.updated ? ' & updated GenieACS multi-vendor auth' : ''}.`
          : `CEO AI verified REJECTION reply from ${fromAddr} (#${targetApproval.id}).`,
        status: isApproved ? 'COMPLETED' : 'FAILED'
      });

      matched.push({
        approvalId: targetApproval.id,
        decision: newStatus,
        verifiedFrom: fromAddr,
        subject,
        suppliedNewCredentials: hasSuppliedCreds,
        executionOutcome
      });
    }

    return {
      checked: true,
      mailbox: emailCfg.imapUser,
      approverExpected: emailCfg.approverEmail,
      pendingCount: pendingApprovals.length,
      verifiedCount: matched.length,
      matched
    };
  } catch (err) {
    return {
      checked: false,
      mailbox: emailCfg.imapUser,
      error: err.message || 'IMAP reply verification failed'
    };
  } finally {
    if (lock) try { lock.release(); } catch (_) {}
    await client.logout().catch(() => {});
  }
}

module.exports = {
  MULTI_VENDOR_CWMP_AUTH,
  getEmailGovernanceSettings,
  resolveOrRequestCredentialAccess,
  applyGenieAcsMultiVendorConfig,
  verifyEmailPermissionReplies
};

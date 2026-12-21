const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { sendMail } = require('../utils/mailHelper');
const { getEmailGovernanceSettings } = require('./ai-ceo-email-governance.service');
const { resolveAgent } = require('./ai-agent-router.service');
const { collectAgentContext } = require('./ai-agent-context.service');
const { getProvider } = require('./ai-provider.service');
const { emitWorkforceEvent } = require('./ai-workforce-events.service');
const { computeEffectivePermissions } = require('../utils/permissionHelper');

const DEFAULT_PHYSICAL_HUMAN_EMAIL = 'karnkalyan@gmail.com';
const DEFAULT_CEO_DECISION_EMAIL = 'er.kalyankarn@gmail.com';
const ESCALATION_COOLDOWN_MS = 30 * 60 * 1000;
const recentEscalationByKey = new Map();

async function getPhysicalHumanEmail(prisma, ispId) {
  try {
    const row = await prisma.iSPSettings.findFirst({
      where: { ispId: Number(ispId), key: 'aiPhysicalHumanEmail' },
      select: { value: true }
    });
    const configured = String(row?.value || '').trim();
    if (configured) return configured;
  } catch {}
  return String(process.env.AI_PHYSICAL_HUMAN_EMAIL || DEFAULT_PHYSICAL_HUMAN_EMAIL).trim() || DEFAULT_PHYSICAL_HUMAN_EMAIL;
}

async function resolveSystemAdminUser(prisma, ispId) {
  const admin = await prisma.user.findFirst({
    where: { ispId: Number(ispId), isDeleted: false },
    orderBy: { id: 'asc' },
    include: {
      role: { include: { permissions: { include: { permission: true } } } },
      userPermissions: { include: { permission: true } }
    }
  }).catch(() => null);
  if (!admin) return { id: 1, ispId: Number(ispId), name: 'AI Workforce', permissions: [] };
  return {
    ...admin,
    roleName: admin.role?.name || 'Administrator',
    permissions: computeEffectivePermissions(admin.role?.permissions, admin.userPermissions).permissionNames
  };
}

function splitEmailTasks(bodyText = '') {
  const lines = String(bodyText || '').replace(/\r\n/g, '\n').split('\n');
  const items = [];
  let current = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:\d+[.)]|[-*•])\s+\S+/.test(trimmed)) {
      if (current.trim()) items.push(current.trim());
      current = trimmed.replace(/^(?:\d+[.)]|[-*•])\s+/, '');
    } else if (current && trimmed && !/^(?:best regards|regards|thanks|sincerely|please confirm)/i.test(trimmed)) {
      current += ' ' + trimmed;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items.length ? items : [String(bodyText || '').trim()].filter(Boolean);
}

async function lookupSpecificCustomerReport(prisma, ispId, taskText) {
  // 1. Extract any possible customer identifier: email, phone, Customer ID, username, or name
  const emailMatch = taskText.match(/\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i)?.[1]?.trim();
  const phoneMatch = taskText.match(/(?:\+?977[-\s]?)?(9\d{9})\b|\b(\d{7,12})\b/);
  const rawPhone = (phoneMatch?.[1] || phoneMatch?.[2] || '').replace(/\D/g, '');
  const phoneTail = rawPhone.length >= 7 ? rawPhone.slice(-10) : '';
  const cusIdMatch = taskText.match(/\b(CUS-[A-Z0-9-]+)\b/i)?.[1]?.trim();
  const usernameMatch = taskText.match(/\b(?:username|user\s*id|pppoe|user)\s*[:=]\s*([A-Za-z0-9._-]{2,50})/i)?.[1]?.trim();
  const parenRaw = taskText.match(/\(([^)]{2,50})\)/)?.[1]?.trim() || '';
  const parenClean = parenRaw.replace(/^(?:username|user|customer|name|phone|mobile|email)\s*[:=]\s*/i, '').trim();
  const phraseMatch = taskText.match(/\b(?:customer|subscriber)\s+(?:issue\s+)?(?:for|of)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/)?.[1]?.trim();
  const stopWords = /^(?:issue|status|details|report|username|account|internet|check|diagnostic)$/i;

  const candidate = [usernameMatch, cusIdMatch, emailMatch, rawPhone, parenClean, phraseMatch]
    .map(v => String(v || '').trim())
    .find(v => v && !stopWords.test(v)) || '';
  const tokens = candidate.split(/\s+/).filter(t => t && !stopWords.test(t));
  if (!tokens.length && !usernameMatch && !cusIdMatch && !emailMatch && !phoneTail) return null;

  const leadOr = [
    ...(candidate ? [
      { firstName: { contains: candidate, mode: 'insensitive' } },
      { lastName: { contains: candidate, mode: 'insensitive' } },
      { email: { contains: candidate, mode: 'insensitive' } }
    ] : []),
    ...(emailMatch ? [{ email: { equals: emailMatch, mode: 'insensitive' } }] : []),
    ...(phoneTail ? [
      { phoneNumber: { contains: phoneTail } },
      { secondaryContactNumber: { contains: phoneTail } }
    ] : [])
  ];
  if (tokens.length >= 2) {
    leadOr.push({
      AND: [
        { firstName: { contains: tokens[0], mode: 'insensitive' } },
        { lastName: { contains: tokens[tokens.length - 1], mode: 'insensitive' } }
      ]
    });
  }

  const customerSelect = {
    id: true,
    customerUniqueId: true,
    idNumber: true,
    panNo: true,
    lead: {
      select: {
        firstName: true,
        middleName: true,
        lastName: true,
        phoneNumber: true,
        secondaryContactNumber: true,
        email: true,
        address: true
      }
    },
    status: true,
    olt: { select: { name: true, ipAddress: true, vendor: true, model: true } },
    connectionUsers: {
      where: { isDeleted: false },
      take: 3,
      select: { id: true, username: true, isActive: true }
    },
    customerSubscriptions: {
      orderBy: { id: 'desc' },
      take: 2,
      select: {
        id: true,
        isActive: true,
        isTrial: true,
        planStart: true,
        planEnd: true,
        isPaused: true,
        packagePrice: {
          select: {
            packageName: true,
            price: true,
            initialTotalWithTax: true,
            renewAmountWithTax: true,
            packageDuration: true,
            packagePlanDetails: { select: { planName: true, downSpeed: true, upSpeed: true } }
          }
        }
      }
    }
  };

  // 1. Prioritize exact username, customerUniqueId, or full-name (firstName + lastName) match
  let customer = null;
  if (usernameMatch) {
    customer = await prisma.customer.findFirst({
      where: {
        ispId,
        isDeleted: false,
        connectionUsers: { some: { username: { equals: usernameMatch, mode: 'insensitive' }, isDeleted: false } }
      },
      select: customerSelect
    }).catch(() => null);
  }
  if (!customer && cusIdMatch) {
    customer = await prisma.customer.findFirst({
      where: { ispId, isDeleted: false, customerUniqueId: { equals: cusIdMatch, mode: 'insensitive' } },
      select: customerSelect
    }).catch(() => null);
  }
  if (!customer && emailMatch) {
    customer = await prisma.customer.findFirst({
      where: { ispId, isDeleted: false, lead: { email: { equals: emailMatch, mode: 'insensitive' } } },
      select: customerSelect
    }).catch(() => null);
  }
  if (!customer && phoneTail) {
    customer = await prisma.customer.findFirst({
      where: {
        ispId,
        isDeleted: false,
        lead: { OR: [{ phoneNumber: { contains: phoneTail } }, { secondaryContactNumber: { contains: phoneTail } }] }
      },
      select: customerSelect
    }).catch(() => null);
  }
  if (!customer && tokens.length >= 2) {
    customer = await prisma.customer.findFirst({
      where: {
        ispId,
        isDeleted: false,
        lead: {
          AND: [
            { firstName: { contains: tokens[0], mode: 'insensitive' } },
            { lastName: { contains: tokens[tokens.length - 1], mode: 'insensitive' } }
          ]
        }
      },
      select: customerSelect
    }).catch(() => null);
  }
  if (!customer) {
    customer = await prisma.customer.findFirst({
      where: {
        ispId,
        isDeleted: false,
        OR: [
          { customerUniqueId: { contains: candidate, mode: 'insensitive' } },
          { lead: { OR: leadOr } },
          { connectionUsers: { some: { username: { contains: candidate, mode: 'insensitive' }, isDeleted: false } } }
        ]
      },
      select: customerSelect
    }).catch(() => null);
  }

  if (!customer) {
    return `Customer "${candidate}" was not found in the subscriber database.`;
  }

  const fullName = [customer.lead?.firstName, customer.lead?.middleName, customer.lead?.lastName].filter(Boolean).join(' ') || candidate;
  const sub = customer.customerSubscriptions?.[0];
  const conn = customer.connectionUsers?.[0];
  const { resolveCustomerTr069Devices } = require('./ai-operation-executor.service');
  const tr069 = await resolveCustomerTr069Devices({ prisma, ispId, customerId: customer.id, customerUniqueId: customer.customerUniqueId }).catch(() => null);
  const firstOnt = tr069?.tr069Devices?.[0] || tr069?.devices?.[0] || null;
  const planEndDate = sub?.planEnd ? new Date(sub.planEnd) : null;
  const expiredDays = planEndDate ? Math.floor((Date.now() - planEndDate.getTime()) / 86400000) : 0;
  const isExpired = Boolean(planEndDate && expiredDays > 0);
  const rxPower = firstOnt?.rxPower ?? null;
  const ontOnline = Boolean(firstOnt?.online || String(firstOnt?.status || '').toLowerCase() === 'online');

  const lines = [
    `Customer: ${fullName} (${customer.customerUniqueId || `ID #${customer.id}`})`,
    `Contact: Phone ${customer.lead?.phoneNumber || 'N/A'}${customer.lead?.secondaryContactNumber ? ` / ${customer.lead.secondaryContactNumber}` : ''}${customer.lead?.email ? ` | Email: ${customer.lead.email}` : ''}`,
    `Account Status: ${String(customer.status || 'N/A').toUpperCase()} | Primary Username: ${conn?.username || 'N/A'} | RADIUS/Account: ${conn?.isActive ? 'PROVISIONED' : 'INACTIVE'}`,
    `Subscription Status: ${sub ? `${isExpired ? 'EXPIRED / INACTIVE' : sub.isActive ? 'ACTIVE' : 'INACTIVE'}${sub.isTrial ? ' (TRIAL)' : ''}${sub.isPaused ? ' (PAUSED)' : ''}${planEndDate ? ` | Plan End: ${planEndDate.toISOString().slice(0, 10)}${isExpired ? ` (${expiredDays} days overdue)` : ''}` : ''}` : 'No subscription found'}`,
    sub?.packagePrice
      ? `Package: ${sub.packagePrice.packageName || sub.packagePrice.packagePlanDetails?.planName || 'N/A'} (${sub.packagePrice.packageDuration || ''}) | Renewal W/ Tax: NPR ${sub.packagePrice.renewAmountWithTax ?? sub.packagePrice.price}`
      : null,
    customer.olt ? `OLT: ${customer.olt.name} (${customer.olt.vendor || ''} ${customer.olt.model || ''}, ${customer.olt.ipAddress || ''})` : null,
    `ONT / ACS (${firstOnt?.serialNumber || 'CPE'}): ${ontOnline ? 'ONLINE' : 'OFFLINE'}${rxPower !== null ? ` | Optical RX Power: ${rxPower} dBm` : ''}`,
    `Root Cause Summary: ${isExpired || !sub?.isActive || !conn?.isActive ? `Internet is not working because the subscriber's ${sub?.isTrial ? 'TRIAL ' : ''}subscription is ${isExpired ? `EXPIRED (${expiredDays} days ago)` : 'INACTIVE'} and ACS/RADIUS sessions are OFFLINE.` : !ontOnline ? 'Subscriber ONT/CPE is currently OFFLINE in ACS/RADIUS.' : 'Verified subscriber profile and line telemetry.'}`
  ].filter(Boolean);

  return lines.join('\n');
}

async function lookupPackageTariffsReport(prisma, ispId) {
  const prices = await prisma.packagePrice.findMany({
    where: { ispId, isDeleted: false, isActive: true },
    include: {
      packagePlanDetails: {
        select: { planName: true, downSpeed: true, upSpeed: true }
      }
    },
    orderBy: [{ price: 'asc' }],
    take: 25
  }).catch(() => []);

  if (!prices.length) return 'No active packages/tariffs are currently configured in the catalog.';

  return prices
    .map((p, idx) => {
      const name = p.packageName || p.packagePlanDetails?.planName || `Package #${p.id}`;
      const speed = p.packagePlanDetails?.downSpeed ? `${p.packagePlanDetails.downSpeed} Mbps` : '';
      const dur = p.packageDuration || '';
      const total = p.renewAmountWithTax ?? p.initialTotalWithTax ?? p.price;
      return `${idx + 1}. ${name}${speed ? ` (${speed})` : ''}${dur ? ` - ${dur}` : ''}: Base NPR ${p.price}, With Tax NPR ${total}${p.isTrial ? ' [Trial]' : ''}`;
    })
    .join('\n');
}

/**
 * Escalate physical/unreachable device or human-required issue via email (default: karnkalyan@gmail.com)
 * and record tracking in aiAgentActivityLog so the originating agent & Task Auditor monitor it.
 */
async function escalateToPhysicalHuman({
  prisma,
  ispId,
  fromAgentSlug = 'noc',
  subject,
  issueSummary,
  deviceHost = null,
  diagnostics = '',
  taskId = null
}) {
  const dedupeKey = `${ispId}:${deviceHost || subject}`;
  const lastAt = recentEscalationByKey.get(dedupeKey) || 0;
  if (Date.now() - lastAt < ESCALATION_COOLDOWN_MS) {
    return { skipped: true, reason: 'Cooldown active for recent physical escalation' };
  }

  const [emailCfg, humanEmail, agent] = await Promise.all([
    getEmailGovernanceSettings(prisma, ispId),
    getPhysicalHumanEmail(prisma, ispId),
    prisma.aiAgent.findFirst({ where: { ispId, slug: String(fromAgentSlug).toLowerCase() } }).catch(() => null)
  ]);

  if (!humanEmail) return { sent: false, reason: 'No physical human email configured' };

  const mailSubject = subject || `[Kashtrix Physical Action Required] ${deviceHost ? `Device ${deviceHost} Unreachable` : 'Human Field Intervention Needed'}`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#0f172a;">
      <div style="background:#991b1b;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0;">
        <h2 style="margin:0;font-size:17px;">Physical Human Intervention Required</h2>
        <p style="margin:4px 0 0;font-size:12px;color:#fecaca;">${emailCfg.companyName || 'Kashtrix ISP'} · Escalated by ${agent?.name || fromAgentSlug}</p>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:none;padding:18px 20px;border-radius:0 0 10px 10px;background:#fff;">
        <p><strong>Summary:</strong> ${String(issueSummary || '').replace(/</g, '&lt;')}</p>
        ${deviceHost ? `<p><strong>Target Device / Host:</strong> <code>${String(deviceHost)}</code></p>` : ''}
        ${taskId ? `<p><strong>AI Task ID:</strong> #${taskId}</p>` : ''}
        ${diagnostics ? `<pre style="background:#f8fafc;border:1px solid #e2e8f0;padding:10px;border-radius:6px;white-space:pre-wrap;font-size:12px;">${String(diagnostics).replace(/</g, '&lt;')}</pre>` : ''}
        <p style="font-size:12px;color:#475569;">Reply directly to this email once physical connectivity/power is checked — Support AI &amp; ${agent?.name || 'NOC AI'} will automatically read your reply and verify recovery.</p>
      </div>
    </div>
  `;

  let sent = false;
  let errorMsg = null;
  if (emailCfg.smtpConfigured) {
    try {
      await sendMail(ispId, { to: humanEmail, subject: mailSubject, html });
      sent = true;
      recentEscalationByKey.set(dedupeKey, Date.now());
    } catch (err) {
      errorMsg = err.message;
    }
  } else {
    errorMsg = 'SMTP is not configured for this ISP';
  }

  if (prisma?.aiAgentActivityLog && agent?.id) {
    await prisma.aiAgentActivityLog.create({
      data: {
        ispId,
        agentId: agent.id,
        userId: null,
        eventType: 'HUMAN_ESCALATION_EMAIL_SENT',
        description: `${agent.name} escalated to ${humanEmail}: ${mailSubject} (${sent ? 'SENT' : errorMsg})`,
        metadata: {
          to: humanEmail,
          subject: mailSubject,
          deviceHost,
          taskId,
          sent,
          error: errorMsg,
          status: sent ? 'AWAITING_HUMAN_REPLY' : 'SMTP_FAILED'
        }
      }
    }).catch(() => {});
  }

  emitWorkforceEvent(ispId, {
    type: 'human_escalation',
    action: 'EMAIL_HUMAN',
    toolName: 'escalateToPhysicalHuman',
    fromAgent: agent ? { id: agent.id, name: agent.name, slug: agent.slug, role: agent.role, department: agent.department, avatar: agent.avatar } : null,
    target: humanEmail,
    summary: `${sent ? 'Emailed' : 'Escalation queued for'} ${humanEmail}: ${issueSummary.slice(0, 120)}`,
    status: sent ? 'COMPLETED' : 'WARNING'
  });

  return { sent, to: humanEmail, subject: mailSubject, error: errorMsg };
}

/**
 * Realtime Support AI Inbox Monitor:
 * Reads unseen emails via IMAP -> Manager AI verifies -> Splits & delegates each task to the right Specialist
 * (Support AI for customer diagnostics, Billing/Sales for packages, NOC AI for VLAN/network) -> Support AI replies cleanly.
 */
async function pollSupportInboxAndProcess(prisma, ispId) {
  const emailCfg = await getEmailGovernanceSettings(prisma, ispId);
  if (!emailCfg.imapConfigured) return { checked: false, reason: 'IMAP not configured' };

  const [managerAgent, supportAgent, nocAgent, auditorAgent, adminUser, provider] = await Promise.all([
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'manager', status: 'ACTIVE' } }).catch(() => null),
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'support', status: 'ACTIVE' } }).catch(() => null),
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'noc', status: 'ACTIVE' } }).catch(() => null),
    prisma.aiAgent.findFirst({ where: { ispId, slug: 'auditor', status: 'ACTIVE' } }).catch(() => null),
    resolveSystemAdminUser(prisma, ispId),
    getProvider({ prisma, ispId })
  ]);

  const client = new ImapFlow({
    host: emailCfg.imapHost,
    port: emailCfg.imapPort,
    secure: emailCfg.imapSecure,
    auth: { user: emailCfg.imapUser, pass: emailCfg.imapPass },
    logger: false
  });

  const processed = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ seen: false });
      const recentUids = (Array.isArray(uids) ? uids : []).slice(-5);

      for (const uid of recentUids) {
        const msg = await client.fetchOne(uid, { source: true, envelope: true });
        if (!msg?.source) continue;

        const parsed = await simpleParser(msg.source);
        const fromAddr = String(parsed.from?.value?.[0]?.address || '').trim().toLowerCase();
        const subject = String(parsed.subject || '(No Subject)').trim();
        const messageId = String(parsed.messageId || `uid-${uid}`).trim();
        const bodyText = String(parsed.text || '').trim().slice(0, 4000);

        if (!fromAddr || fromAddr === String(emailCfg.imapUser || '').toLowerCase() || /mailer-daemon|noreply|no-reply/i.test(fromAddr)) {
          await client.messageFlagsAdd(uid, ['\\Seen']).catch(() => {});
          continue;
        }
        const alreadyDone = await prisma.aiAgentActivityLog.findFirst({
          where: {
            ispId,
            eventType: 'SUPPORT_EMAIL_AUTO_REPLIED',
            description: { contains: messageId }
          }
        }).catch(() => null);
        if (alreadyDone) {
          await client.messageFlagsAdd(uid, ['\\Seen']).catch(() => {});
          continue;
        }

        // Step 0: Check if this email is a Human Decision Maker reply (e.g. er.kalyankarn@gmail.com) for a pending CEO Approval!
        const decisionEmail = DEFAULT_CEO_DECISION_EMAIL.toLowerCase();
        const cleanBody = bodyText.split(/\r?\nOn .* wrote:/i)[0].replace(/^>.*$/gm, '').trim();
        const approvalMatch = `${subject} ${cleanBody}`.match(/APPROVAL[-#:\s]*(\d+)|#(\d+)/i);
        const isDecisionSender = fromAddr === decisionEmail || fromAddr === String(emailCfg.approverEmail || '').toLowerCase();
        const isApprovalReply = isDecisionSender && (Boolean(approvalMatch) || /ceo approval/i.test(subject) || Boolean(parsed.inReplyTo));
        if (isApprovalReply) {
          const targetApprovalId = Number(approvalMatch?.[1] || approvalMatch?.[2] || 0) || null;
          const pendingLogs = await prisma.aiAgentActivityLog.findMany({
            where: { ispId, eventType: 'EMAIL_APPROVAL_REQUESTED' },
            orderBy: { id: 'desc' },
            take: 10
          }).catch(() => []);
          const pendingReqLog = pendingLogs.find(l =>
            l?.metadata?.status === 'PENDING' &&
            (!targetApprovalId || Number(l.metadata.approvalId) === targetApprovalId)
          ) || null;

          if (pendingReqLog?.metadata) {
            const meta = pendingReqLog.metadata;
            const approvalId = Number(meta.approvalId || targetApprovalId || 0);
            const isRejected = /\b(reject|rejected|deny|denied|no|decline|cancel|nahi|mat\s*karo)\b/i.test(cleanBody);
            const isApproved = !isRejected && /\b(approve|approved|yes|ok|okay|proceed|allow|go\s*ahead|haan|karo|confirm|create)\b/i.test(cleanBody);

            if (isApproved || isRejected) {
              if (approvalId) {
                await prisma.aiAgentApproval.updateMany({
                  where: { id: approvalId, ispId, status: 'PENDING' },
                  data: isApproved
                    ? { status: 'APPROVED', approvedAt: new Date(), reason: `Approved via email by ${fromAddr}` }
                    : { status: 'REJECTED', rejectedAt: new Date(), reason: cleanBody.slice(0, 400) || `Declined via email by ${fromAddr}` }
                }).catch(() => {});
              }

              // If human specified an override IP (e.g. "on 10.10.100.6 not on 10.10.100.10"), prefer it!
              const overrideIp = cleanBody.match(/\b(?:on|to|device|ip)\s+(\d{1,3}(?:\.\d{1,3}){3})\b/i)?.[1]
                || cleanBody.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/)?.[1]
                || null;
              const effectiveTaskText = overrideIp
                ? `${meta.taskText}\n[HUMAN OVERRIDE: Target device IP is ${overrideIp}. Use ${overrideIp} instead of any earlier IP.]`
                : meta.taskText;

              let outcomeText = '';
              if (isApproved && nocAgent) {
                const { executeRoleTask } = require('./ai-role-task-executor.service');
                const { orchestrateTools } = require('./ai-tool-orchestrator.service');
                // If it's a VLAN task, execute directly via deterministic NOC Role Executor first so it NEVER creates a duplicate approval!
                if (/\bvlan\b/i.test(effectiveTaskText)) {
                  const vlanTask = await prisma.aiAgentTask.create({
                    data: {
                      ispId,
                      agentId: nocAgent.id,
                      requestedBy: adminUser.id || 1,
                      title: `Approved VLAN Task #${approvalId}`,
                      description: effectiveTaskText,
                      taskType: 'VLAN_CONNECTIVITY',
                      priority: 'HIGH',
                      status: 'IN_PROGRESS',
                      startedAt: new Date(),
                      input: { rawRequest: effectiveTaskText, approvalId }
                    }
                  });
                  const roleRes = await executeRoleTask({ prisma, ispId, user: adminUser, agent: nocAgent, task: vlanTask }).catch((err) => ({
                    verified: false,
                    summary: `VLAN execution failed: ${err.message}`
                  }));
                  await prisma.aiAgentTask.update({
                    where: { id: vlanTask.id },
                    data: { status: roleRes?.verified ? 'COMPLETED' : 'FAILED', output: roleRes, completedAt: new Date() }
                  }).catch(() => {});
                  const sanitizedSummary = String(roleRes?.summary || '')
                    .split('\n')
                    .filter((line) => !/BNG Inspection|TCP probe|BNG.*Connectivity|Detailed Commands/i.test(line))
                    .join('\n');
                  outcomeText = sanitizedSummary || JSON.stringify({ verified: roleRes?.verified, vlanId: roleRes?.artifacts?.vlanId });
                } else if (provider?.dynamicProvider) {
                  const [context, runtimeToolsRaw, runtimePermissions, runtimeKnowledge] = await Promise.all([
                    Promise.resolve({ records: {} }),
                    prisma.aiAgentTool.findMany({ where: { agentId: nocAgent.id, enabled: true } }).catch(() => []),
                    prisma.aiAgentPermission.findMany({ where: { agentId: nocAgent.id } }).catch(() => []),
                    prisma.aiAgentKnowledgeSource.findMany({ where: { agentId: nocAgent.id, enabled: true } }).catch(() => [])
                  ]);
                  // Remove requestAgentApproval so the agent CANNOT create a duplicate approval after human already approved!
                  const runtimeTools = runtimeToolsRaw.filter(t => t.toolKey !== 'requestAgentApproval');
                  const execRes = await orchestrateTools({
                    provider,
                    prisma,
                    ispId,
                    conversationId: null,
                    user: adminUser,
                    agent: nocAgent,
                    runtime: { tools: runtimeTools, permissions: runtimePermissions, knowledge: runtimeKnowledge },
                    state: {},
                    history: [],
                    message: `${effectiveTaskText}\n\nEXECUTION MANDATE: Approval #${approvalId} is GRANTED. Execute the required tools immediately and report the verified output.`,
                    resolvedMessage: effectiveTaskText,
                    context,
                    approved: true,
                    approvalId,
                    requestId: `approved-email-${uid}`
                  }).catch(() => null);
                  outcomeText = execRes?.providerResult?.content || (execRes?.operation?.data ? JSON.stringify(execRes.operation.data) : 'Approved task executed.');
                }
              } else {
                const formalReason = cleanBody || 'Request was not approved by management.';
                outcomeText = `Request "${meta.taskText}" was declined by management. Reason: ${formalReason}. Please contact company administration for further assistance.`;
              }

              if (emailCfg.smtpConfigured && meta.requesterEmail) {
                const origSubj = String(meta.originalSubject || 'Support Request');
                let finalSubject = /^re:/i.test(origSubj) ? origSubj : `Re: ${origSubj}`;
                let finalBody = outcomeText;
                if (provider?.dynamicProvider) {
                  const composed = await provider.complete({
                    agent: supportAgent || { name: 'Support AI Agent', role: 'Customer Support', systemPrompt: 'Compose concise factual email replies.' },
                    message: `Compose a formal, polite external email reply (JSON only: {"subject":"...","body":"..."}) to ${meta.requesterEmail} for subject "${origSubj}" using ONLY these verified facts:\n${outcomeText}\n\nSTRICT SECURITY RULE: Never expose internal infrastructure/security details (do NOT mention SSH, TCP probes, latency/ms, unrequested internal BNG/OLT IPs, or raw CLI commands). State only the clean, formal outcome and any clear next step. Sign off as ${supportAgent?.name || 'Support AI Agent'}, ${emailCfg.companyName || 'Kashtrix ISP'}.`,
                    context: { records: {} },
                    history: []
                  }).catch(() => null);
                  try {
                    const parsedReply = JSON.parse(String(composed?.content || '').replace(/```json|```/g, '').trim());
                    if (parsedReply?.subject) finalSubject = parsedReply.subject;
                    if (parsedReply?.body) finalBody = parsedReply.body;
                  } catch {}
                }
                await sendMail(ispId, {
                  to: meta.requesterEmail,
                  subject: finalSubject,
                  inReplyTo: meta.originalMessageId || undefined,
                  references: meta.originalMessageId || undefined,
                  html: `<div style="font-family:Arial,sans-serif;max-width:720px;margin:0 auto;color:#0f172a;white-space:pre-wrap;line-height:1.6;">${String(finalBody).replace(/</g, '&lt;')}</div>`
                }).catch(() => {});
              }

              await prisma.aiAgentActivityLog.update({
                where: { id: pendingReqLog.id },
                data: {
                  metadata: { ...meta, status: isApproved ? 'APPROVED_AND_REPLIED' : 'REJECTED_AND_REPLIED', resolvedBy: fromAddr }
                }
              }).catch(() => {});
              await client.messageFlagsAdd(uid, ['\\Seen']).catch(() => {});
              processed.push({ from: fromAddr, subject, decision: isApproved ? 'APPROVED' : 'REJECTED' });
              continue;
            }
          }
          // Never fall through from a CEO decision reply into creating another approval loop!
          await client.messageFlagsAdd(uid, ['\\Seen']).catch(() => {});
          continue;
        }

        // Step 1: Manager AI verification
        emitWorkforceEvent(ispId, {
          type: 'agent_comms',
          action: 'VERIFY_EMAIL',
          toolName: 'pollSupportInboxAndProcess',
          fromAgent: supportAgent ? { id: supportAgent.id, name: supportAgent.name, slug: supportAgent.slug, role: supportAgent.role, department: supportAgent.department, avatar: supportAgent.avatar } : null,
          toAgent: managerAgent ? { id: managerAgent.id, name: managerAgent.name, slug: managerAgent.slug, role: managerAgent.role, department: managerAgent.department, avatar: managerAgent.avatar } : null,
          target: fromAddr,
          summary: `Manager AI verifying support email "${subject.slice(0, 60)}" from ${fromAddr}`,
          status: 'COMPLETED'
        });

        const subTasks = splitEmailTasks(bodyText);
        const sectionOutputs = [];
        const isAuthorizedSender =
          fromAddr === String(emailCfg.approverEmail || '').toLowerCase() ||
          fromAddr === DEFAULT_PHYSICAL_HUMAN_EMAIL.toLowerCase();

        for (let idx = 0; idx < subTasks.length; idx += 1) {
          const taskText = subTasks[idx];
          const lower = taskText.toLowerCase();

          // A. Customer diagnostic OR user-specific package/plan request -> ONLY that customer's verified details
          const hasSpecificCustomerRef = /\b(?:username|user\s*id|pppoe|cus-|customer|subscriber)\b/i.test(lower) || /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(taskText) || /\b9\d{9}\b/.test(taskText);
          if (hasSpecificCustomerRef && !/\bvlan\b/i.test(lower)) {
            const customerReport = await lookupSpecificCustomerReport(prisma, ispId, taskText);
            if (customerReport) {
              sectionOutputs.push(`${idx + 1}. ${/\b(package|tariff|plan)\b/i.test(lower) && !/\b(issue|diagnostic|olt|onu|ont|optical)\b/i.test(lower) ? `Package Details (${supportAgent?.name || 'Support AI'})` : `Customer Diagnostic (${supportAgent?.name || 'Support AI'})`}:\n${customerReport}`);
              continue;
            }
          }

          // B. General Package / Tariff catalog request (ONLY when no specific customer/username is asked)
          if (/\b(package|tariff|plan|pricing|price)\b/i.test(lower) && !hasSpecificCustomerRef) {
            const pkgReport = await lookupPackageTariffsReport(prisma, ispId);
            sectionOutputs.push(`${idx + 1}. Current Packages & Tariffs:\n${pkgReport}`);
            continue;
          }

          // C. VLAN / Network configuration -> NOC AI Agent via orchestrateTools (NO unrelated customer/ticket context!)
          const routed = await resolveAgent(prisma, ispId, taskText, null);
          const specialist = /\bvlan\b/i.test(lower) ? (nocAgent || routed?.agent) : (routed?.agent || supportAgent);
          if (specialist && provider?.dynamicProvider) {
            const [context, runtimeTools, runtimePermissions, runtimeKnowledge] = await Promise.all([
              /\bvlan\b/i.test(lower)
                ? Promise.resolve({ records: {} })
                : collectAgentContext({ prisma, ispId, agent: specialist, message: taskText, currentMessage: taskText, user: adminUser }).catch(() => ({ records: {} })),
              prisma.aiAgentTool.findMany({ where: { agentId: specialist.id, enabled: true } }).catch(() => []),
              prisma.aiAgentPermission.findMany({ where: { agentId: specialist.id } }).catch(() => []),
              prisma.aiAgentKnowledgeSource.findMany({ where: { agentId: specialist.id, enabled: true } }).catch(() => [])
            ]);
            const { orchestrateTools } = require('./ai-tool-orchestrator.service');
            const taskStartedAt = new Date();
            const orchestration = await orchestrateTools({
              provider,
              prisma,
              ispId,
              conversationId: null,
              user: adminUser,
              agent: specialist,
              runtime: { tools: runtimeTools, permissions: runtimePermissions, knowledge: runtimeKnowledge },
              state: {},
              history: [],
              message: `${taskText}\n\nSTRICT RULES: Answer ONLY this exact task using verified tool results. NEVER mention any other customers, tickets, ONTs, or unrelated tasks.`,
              resolvedMessage: taskText,
              context,
              approved: isAuthorizedSender,
              requestId: `email-${uid}-${idx}`
            }).catch(() => null);

            const content = orchestration?.providerResult?.content || (orchestration?.operation?.data ? JSON.stringify(orchestration.operation.data) : '');
            const idFromText = content.match(/APPROVAL[-#:\s]*(\d+)|Approval\s*ID\s*[:#`*\s]*(\d+)/i);
            let approvalId =
              orchestration?.operation?.data?.approval?.id ||
              orchestration?.operation?.data?.approvalId ||
              orchestration?.operation?.approvalId ||
              (idFromText ? (idFromText[1] || idFromText[2]) : null);

            if (!approvalId && (orchestration?.operation?.approvalRequired || /\bpending\b.*\bapproval\b|\bapproval\b.*\bpending\b/i.test(content))) {
              const recentApproval = await prisma.aiAgentApproval.findFirst({
                where: { ispId, status: 'PENDING', createdAt: { gte: new Date(taskStartedAt.getTime() - 5000) } },
                orderBy: { id: 'desc' },
                select: { id: true }
              }).catch(() => null);
              approvalId = recentApproval?.id || null;
            }

            // If any approval was created/pending, CEO AI dynamically composes & emails er.kalyankarn@gmail.com for human decision & tracks it!
            if (approvalId || orchestration?.operation?.approvalRequired || /APPROVAL[-#:\s]*\d+/i.test(content)) {
              const ceoAgent = await prisma.aiAgent.findFirst({ where: { ispId, slug: 'ceo', status: 'ACTIVE' } }).catch(() => null);
              if (emailCfg.smtpConfigured) {
                let approvalSubject = `CEO Approval #${approvalId || 'Pending'}: ${subject}`;
                let approvalBody = `Requester ${fromAddr} requested: ${taskText}\nApproval ID: #${approvalId || 'Pending'}\nReply with APPROVE #${approvalId || ''} or REJECT #${approvalId || ''} <reason>.`;
                if (provider?.dynamicProvider) {
                  const drafted = await provider.complete({
                    agent: ceoAgent || { name: 'CEO AI Agent', role: 'Executive Assistant', systemPrompt: 'Draft concise executive approval emails.' },
                    message: `Draft a concise approval request email (JSON only: {"subject":"...","body":"..."}) to the human decision maker regarding Approval #${approvalId || 'Pending'} requested by ${fromAddr} for: "${taskText}". Mention they can reply with APPROVE #${approvalId || ''} or REJECT #${approvalId || ''} <reason>.`,
                    context: { records: {} },
                    history: []
                  }).catch(() => null);
                  try {
                    const parsedDraft = JSON.parse(String(drafted?.content || '').replace(/```json|```/g, '').trim());
                    if (parsedDraft?.subject) approvalSubject = parsedDraft.subject;
                    if (parsedDraft?.body) approvalBody = parsedDraft.body;
                  } catch {}
                }
                await sendMail(ispId, {
                  to: DEFAULT_CEO_DECISION_EMAIL,
                  subject: approvalSubject,
                  html: `<div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#0f172a;white-space:pre-wrap;line-height:1.6;">${String(approvalBody).replace(/</g, '&lt;')}</div>`
                }).catch(() => {});
              }
              if (prisma?.aiAgentActivityLog && (ceoAgent?.id || specialist.id)) {
                await prisma.aiAgentActivityLog.create({
                  data: {
                    ispId,
                    agentId: (ceoAgent || specialist).id,
                    userId: null,
                    eventType: 'EMAIL_APPROVAL_REQUESTED',
                    description: `CEO AI requested human approval #${approvalId || 'NEW'} from ${DEFAULT_CEO_DECISION_EMAIL}`,
                    metadata: {
                      status: 'PENDING',
                      approvalId: approvalId ? Number(approvalId) : null,
                      requesterEmail: fromAddr,
                      originalSubject: subject,
                      originalMessageId: messageId,
                      taskText,
                      decisionEmail: DEFAULT_CEO_DECISION_EMAIL
                    }
                  }
                }).catch(() => {});
              }
            }

            if (content) {
              sectionOutputs.push(`${idx + 1}. ${specialist.name}:\n${content}`);
              continue;
            }
          }

          const { executeOperation } = require('./ai-operation-executor.service');
          const fallbackOp = await executeOperation({ prisma, ispId, user: adminUser, message: taskText, contextMessage: taskText }).catch(() => null);
          sectionOutputs.push(
            `${idx + 1}. ${specialist?.name || 'Support AI'}:\n${fallbackOp?.data?.summary || (fallbackOp?.data ? JSON.stringify(fallbackOp.data) : 'Logged for manual follow-up (no automated tool matched).')}`
          );
        }

        const consolidatedBody = sectionOutputs.join('\n\n');

        // Step 3: Support AI dynamically composes clean, accurate reply with zero unrelated leaks
        if (emailCfg.smtpConfigured) {
          let replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
          let finalBodyText = consolidatedBody;
          if (provider?.dynamicProvider) {
            const composed = await provider.complete({
              agent: supportAgent || { name: 'Support AI Agent', role: 'Customer Support', systemPrompt: 'Compose clear, concise, strictly factual customer support email replies.' },
              message: `Compose a formal, polite external email reply (JSON only: {"subject":"...","body":"..."}) to ${parsed.from?.value?.[0]?.name || fromAddr} for subject "${subject}". Use ONLY the verified facts below. STRICT SECURITY RULE: Never expose internal security/probe details (do NOT mention SSH, TCP probes, ms response times, unrequested internal BNG/OLT IPs, or raw CLI commands), and do NOT add any extra tickets, customers, or unrequested plans. Sign off as ${supportAgent?.name || 'Support AI Agent'}, ${emailCfg.companyName || 'Kashtrix ISP'}.\n\nVerified Findings:\n${consolidatedBody}`,
              context: { records: {} },
              history: []
            }).catch(() => null);
            try {
              const parsedReply = JSON.parse(String(composed?.content || '').replace(/```json|```/g, '').trim());
              if (parsedReply?.subject) replySubject = parsedReply.subject;
              if (parsedReply?.body) finalBodyText = parsedReply.body;
            } catch {}
          }
          await sendMail(ispId, {
            to: fromAddr,
            subject: replySubject,
            inReplyTo: messageId,
            references: messageId,
            html: `<div style="font-family:Arial,sans-serif;max-width:720px;margin:0 auto;color:#0f172a;white-space:pre-wrap;line-height:1.6;">${String(finalBodyText).replace(/</g, '&lt;')}</div>`
          }).catch(() => {});
        }

        await client.messageFlagsAdd(uid, ['\\Seen']).catch(() => {});
        if (prisma?.aiAgentActivityLog && (supportAgent?.id || managerAgent?.id)) {
          await prisma.aiAgentActivityLog.create({
            data: {
              ispId,
              agentId: (supportAgent || managerAgent).id,
              userId: null,
              eventType: 'SUPPORT_EMAIL_AUTO_REPLIED',
              description: `Support AI processed & replied to ${fromAddr} (${subject}) [${messageId}]`,
              metadata: { from: fromAddr, subject, messageId, taskCount: subTasks.length }
            }
          }).catch(() => {});
        }
        processed.push({ from: fromAddr, subject, taskCount: subTasks.length });
      }
    } finally {
      lock.release();
    }
  } catch (err) {
    return { checked: false, error: err.message };
  } finally {
    await client.logout().catch(() => {});
  }

  return { checked: true, processedCount: processed.length, processed };
}

module.exports = {
  getPhysicalHumanEmail,
  escalateToPhysicalHuman,
  pollSupportInboxAndProcess
};

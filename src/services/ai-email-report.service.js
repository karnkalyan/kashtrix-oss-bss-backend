const { sendMail } = require('../utils/mailHelper');
const { emitWorkforceEvent } = require('./ai-workforce-events.service');
const { getEmailGovernanceSettings } = require('./ai-ceo-email-governance.service');

const EMAIL_REGEX = /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i;

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inlineMarkdownToHtml(text = '') {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code style="background:#f1f5f9;padding:1px 5px;border-radius:4px;font-family:monospace;font-size:12px;">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function markdownToEmailHtml(markdown = '') {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const htmlParts = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      htmlParts.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeList();
      htmlParts.push('<hr style="border:none;border-top:1px solid #e2e8f0;margin:12px 0;" />');
      continue;
    }
    const h3 = trimmed.match(/^###\s+(.+)$/);
    if (h3) {
      closeList();
      htmlParts.push(`<h3 style="margin:14px 0 6px;font-size:15px;color:#0f172a;">${inlineMarkdownToHtml(h3[1])}</h3>`);
      continue;
    }
    const h2 = trimmed.match(/^##\s+(.+)$/);
    if (h2) {
      closeList();
      htmlParts.push(`<h2 style="margin:16px 0 8px;font-size:16px;color:#0f172a;border-bottom:1px solid #e2e8f0;padding-bottom:4px;">${inlineMarkdownToHtml(h2[1])}</h2>`);
      continue;
    }
    const bullet = trimmed.match(/^(?:[-•*]|\d+\.)\s+(.+)$/);
    if (bullet) {
      if (!inList) {
        htmlParts.push('<ul style="margin:6px 0 10px 18px;padding:0;color:#1e293b;">');
        inList = true;
      }
      htmlParts.push(`<li style="margin:4px 0;">${inlineMarkdownToHtml(bullet[1])}</li>`);
      continue;
    }
    closeList();
    htmlParts.push(`<p style="margin:6px 0;color:#1e293b;">${inlineMarkdownToHtml(trimmed)}</p>`);
  }
  closeList();
  return htmlParts.join('\n');
}

function renderQuestionAnswerEmailHtml({
  companyName,
  companyEmail,
  smtpHost,
  smtpPort,
  requestedByName,
  question = '',
  subject,
  bodyMarkdown
}) {
  const renderedBody = markdownToEmailHtml(bodyMarkdown);
  const safeQuestion = String(question || '').trim();
  return `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:760px;margin:0 auto;color:#0f172a;line-height:1.55;">
      <div style="background:#0f172a;color:#ffffff;padding:16px 22px;border-radius:10px 10px 0 0;">
        <h2 style="margin:0;font-size:17px;">${escapeHtml(subject)}</h2>
        <p style="margin:4px 0 0;font-size:12px;color:#cbd5e1;">${escapeHtml(companyName || 'ISP System')} · Prepared by ${escapeHtml(requestedByName || 'AI Workforce')} · ${new Date().toLocaleString()}</p>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:none;padding:18px 22px;border-radius:0 0 10px 10px;background:#ffffff;">
        ${safeQuestion ? `<div style="background:#f8fafc;border-left:3px solid #2563eb;padding:8px 12px;margin:0 0 14px;font-size:13px;color:#334155;"><strong>Request / Question:</strong> ${escapeHtml(safeQuestion)}</div>` : ''}
        <div style="font-size:14px;">${renderedBody}</div>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:18px 0 10px;" />
        <p style="margin:0;font-size:11px;color:#64748b;">Dispatched via System Settings SMTP (${escapeHtml(companyEmail || 'configured sender')}${smtpHost ? ` @ ${escapeHtml(smtpHost)}:${smtpPort || ''}` : ''}).</p>
      </div>
    </div>
  `;
}

function extractCleanQuestion(message = '') {
  return String(message || '')
    .replace(EMAIL_REGEX, ' ')
    .replace(/\b(?:please|kindly|kro|karo|karna|bhejo|bhej|send|email|e-mail|mail|forward|deliver|dispatch|to|me|par|pe|ko)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractLatestAssistantAnswer(contextMessage = '') {
  const lines = String(contextMessage || '').split('\n');
  const collected = [];
  let capturing = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/^assistant:\s*/i.test(line)) {
      const firstPart = line.replace(/^assistant:\s*/i, '').trim();
      if (firstPart) collected.unshift(firstPart);
      break;
    }
    if (/^user:\s*/i.test(line)) {
      if (capturing) break;
      continue;
    }
    if (capturing || line.trim()) {
      capturing = true;
      collected.unshift(line);
    }
  }
  return collected.join('\n').trim();
}

function extractExplicitCustomNote(message = '') {
  const m = String(message || '').match(/\b(?:saying|message|body|note|text)\s*[:=-]?\s*(.+)$/i);
  return m?.[1]?.trim() || '';
}

async function gatherLiveDomainAnswer(prisma, ispId, question, { user, contextMessage } = {}) {
  const q = String(question || '').toLowerCase();
  const company = await prisma.iSP.findFirst({ where: { id: ispId }, select: { companyName: true } }).catch(() => null);
  const companyName = company?.companyName || 'ISP';
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const wantsFullReport = /\b(complete|full|overall|daily|today|aaj|summarize|summary|briefing|everything|sab|all)\b/i.test(q);
  const askInventory = wantsFullReport || /\b(inventory|stock|ont|onts|onu|cpe|warehouse|unassigned|unused|faulty|serial)\b/i.test(q);
  const askTickets = wantsFullReport || /\b(ticket|tickets|tkt-|issue|issues|complaint|open|resolved|comment)\b/i.test(q);
  const askFinance = wantsFullReport || /\b(revenue|billing|invoice|invoices|payment|payments|collection|paid|unpaid|npr|amount|money)\b/i.test(q);
  const askNetwork = wantsFullReport || /\b(olt|olts|tr-?069|acs|network|device|devices|switch|firewall|nas|offline|online|router)\b/i.test(q);
  const askCustomers = wantsFullReport || /\b(customer|customers|subscriber|subscribers|lead|leads|user|users|active|inactive)\b/i.test(q);
  const askWorkforce = wantsFullReport || /\b(workforce|agent|agents|ai|voip|call|calls|extension|asterisk)\b/i.test(q);

  // If the question points to a specific live operation (e.g. a customer or ticket lookup), run it directly first
  if (!wantsFullReport) {
    const cleanQ = extractCleanQuestion(question);
    const isFollowUpSendThis = !cleanQ || /^(?:this|that|it|ye|yeh|iska|ise|isko|same|report|answer|details|info)$/i.test(cleanQ);
    if (isFollowUpSendThis && contextMessage) {
      const prevAnswer = extractLatestAssistantAnswer(contextMessage);
      if (prevAnswer) {
        return {
          subject: `[${companyName}] Requested Details`,
          body: prevAnswer,
          summaryLabel: 'Previous assistant answer from conversation'
        };
      }
    }

    const explicitNote = extractExplicitCustomNote(question);
    if (explicitNote && !askInventory && !askTickets && !askFinance && !askNetwork && !askCustomers && !askWorkforce) {
      return {
        subject: `[${companyName}] Message`,
        body: explicitNote,
        summaryLabel: 'Explicit message text'
      };
    }

    const { executeOperation, inferOperation } = require('./ai-operation-executor.service');
    const { formatAiOperationResponse } = require('./ai-response-formatter.service');
    const subOp = inferOperation(cleanQ || question, contextMessage);
    if (subOp && subOp !== 'sendEmail') {
      const opRes = await executeOperation({ prisma, ispId, user, message: cleanQ || question, contextMessage }).catch(() => null);
      if (opRes && !opRes.error) {
        const formatted = formatAiOperationResponse({ operation: opRes, message: cleanQ || question });
        if (formatted?.content) {
          return {
            subject: `[${companyName}] Answer: ${String(cleanQ || question).slice(0, 80)}`,
            body: formatted.content,
            summaryLabel: `Live ${opRes.operation} result`
          };
        }
      }
    }
  }

  const sections = [];
  const summaryParts = [];

  if (askCustomers) {
    const [totalCustomers, activeCustomers, totalLeads, leadsToday] = await Promise.all([
      prisma.customer.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
      prisma.customer.count({ where: { ispId, isDeleted: false, status: 'active' } }).catch(() => 0),
      prisma.lead.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
      prisma.lead.count({ where: { ispId, isDeleted: false, createdAt: { gte: startOfDay } } }).catch(() => 0)
    ]);
    sections.push([
      '## Subscribers & Leads',
      `- **Subscribers:** ${activeCustomers} active / ${totalCustomers} total (${Math.max(0, totalCustomers - activeCustomers)} inactive)`,
      `- **Leads:** ${totalLeads} total (${leadsToday} new today)`
    ].join('\n'));
    summaryParts.push(`${activeCustomers}/${totalCustomers} active subscribers`);
  }

  if (askFinance) {
    const [paidOrders, unpaidOrders, totalRevAgg, todayRevAgg] = await Promise.all([
      prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: true, customer: { ispId } } }).catch(() => 0),
      prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: false, customer: { ispId } } }).catch(() => 0),
      prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: { ispId } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } })),
      prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, orderDate: { gte: startOfDay }, customer: { ispId } }, _sum: { totalAmount: true } }).catch(() => ({ _sum: { totalAmount: 0 } }))
    ]);
    const totalRev = Number(totalRevAgg?._sum?.totalAmount || 0);
    const todayRev = Number(todayRevAgg?._sum?.totalAmount || 0);
    sections.push([
      '## Billing & Revenue',
      `- **Collected Revenue:** NPR ${totalRev.toLocaleString('en-US', { minimumFractionDigits: 2 })} (${paidOrders} paid orders)`,
      `- **Today's Revenue:** NPR ${todayRev.toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
      `- **Unpaid Orders:** ${unpaidOrders}`
    ].join('\n'));
    summaryParts.push(`NPR ${totalRev.toFixed(2)} revenue`);
  }

  if (askNetwork) {
    const [totalOlts, onlineOlts, totalOnts, onlineOnts, totalManaged, onlineManaged] = await Promise.all([
      prisma.oLT.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
      prisma.oLT.count({ where: { ispId, isDeleted: false, status: { in: ['active', 'online', 'ONLINE', 'UP'] } } }).catch(() => 0),
      prisma.tr069Device.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
      prisma.tr069Device.count({ where: { ispId, isDeleted: false, status: { in: ['online', 'ONLINE'] } } }).catch(() => 0),
      prisma.managedDevice.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
      prisma.managedDevice.count({ where: { ispId, isDeleted: false, status: { in: ['online', 'ONLINE', 'active'] } } }).catch(() => 0)
    ]);
    sections.push([
      '## Network & Devices',
      `- **OLTs:** ${onlineOlts}/${totalOlts} online`,
      `- **TR-069 / ACS ONTs:** ${onlineOnts}/${totalOnts} online`,
      `- **Managed Devices:** ${onlineManaged}/${totalManaged} online (${Math.max(0, totalManaged - onlineManaged)} offline)`
    ].join('\n'));
    summaryParts.push(`${onlineOlts}/${totalOlts} OLTs, ${onlineOnts}/${totalOnts} ONTs`);
  }

  if (askInventory) {
    const [invGrouped, inStockOnts] = await Promise.all([
      prisma.inventoryItem.groupBy({ by: ['type', 'status'], where: { ispId }, _count: true }).catch(() => []),
      prisma.inventoryItem.findMany({
        where: { ispId, type: 'ONT', status: 'IN_STOCK' },
        take: 25,
        orderBy: { id: 'asc' },
        select: {
          serialNumber: true,
          ponSerialNumber: true,
          macAddress: true,
          name: true,
          model: true,
          zone: true,
          warehouse: { select: { name: true } },
          vendor: { select: { name: true } }
        }
      }).catch(() => [])
    ]);
    let totalStock = 0;
    let unassignedOnts = 0;
    let assignedCust = 0;
    let faulty = 0;
    for (const row of invGrouped) {
      const c = Number(row._count || 0);
      totalStock += c;
      if (row.type === 'ONT' && row.status === 'IN_STOCK') unassignedOnts += c;
      if (row.status === 'ASSIGNED_TO_CUSTOMER') assignedCust += c;
      if (row.status === 'FAULTY') faulty += c;
    }
    const sampleLines = !wantsFullReport && inStockOnts.length
      ? ['', '**Sample Unassigned `IN_STOCK` ONTs:**', ...inStockOnts.map(i => {
          const serial = i.serialNumber || i.ponSerialNumber || i.macAddress || 'NO-SERIAL';
          const desc = [i.vendor?.name, i.model || i.name].filter(Boolean).join(' ') || 'ONT';
          const loc = i.warehouse?.name || i.zone || '';
          return `- \`${serial}\` (${desc}${loc ? ` · ${loc}` : ''})`;
        })]
      : [];
    sections.push([
      '## Warehouse Inventory',
      `- **Total Stock Items:** ${totalStock}`,
      `- **Unassigned \`IN_STOCK\` ONTs:** ${unassignedOnts}`,
      `- **Assigned to Customers:** ${assignedCust} | **Faulty:** ${faulty}`,
      ...sampleLines
    ].join('\n'));
    summaryParts.push(`${unassignedOnts} unassigned ONTs`);
  }

  if (askTickets) {
    const [openTickets, updatedToday, resolvedToday, recentTickets] = await Promise.all([
      prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] } } }).catch(() => 0),
      prisma.ticket.count({ where: { ispId, isDeleted: false, updatedAt: { gte: startOfDay } } }).catch(() => 0),
      prisma.ticket.count({ where: { ispId, isDeleted: false, status: 'RESOLVED', resolvedAt: { gte: startOfDay } } }).catch(() => 0),
      prisma.ticket.findMany({
        where: { ispId, isDeleted: false, OR: [{ updatedAt: { gte: startOfDay } }, { status: { in: ['OPEN', 'IN_PROGRESS'] } }] },
        orderBy: { updatedAt: 'desc' },
        take: 8,
        select: {
          ticketNumber: true,
          title: true,
          status: true,
          priority: true,
          comments: { orderBy: { createdAt: 'desc' }, take: 1, select: { content: true } }
        }
      }).catch(() => [])
    ]);
    const rows = recentTickets.map(t => `- **${t.ticketNumber}** [${t.status}/${t.priority}] ${t.title}${t.comments?.[0]?.content ? ` — _Latest:_ ${String(t.comments[0].content).slice(0, 140)}` : ''}`);
    sections.push([
      '## Support & NOC Tickets',
      `- **Open / In Progress:** ${openTickets} | **Updated Today:** ${updatedToday} | **Resolved Today:** ${resolvedToday}`,
      ...rows
    ].join('\n'));
    summaryParts.push(`${openTickets} open tickets`);
  }

  if (askWorkforce) {
    const [activeAgents, logsToday, activeTasks, voipCallsToday] = await Promise.all([
      prisma.aiAgent.count({ where: { ispId, status: 'ACTIVE' } }).catch(() => 0),
      prisma.aiAgentActivityLog.count({ where: { ispId, createdAt: { gte: startOfDay } } }).catch(() => 0),
      prisma.aiAgentTask.count({ where: { ispId, status: { in: ['PENDING', 'IN_PROGRESS', 'ANALYZING', 'WAITING_INPUT'] } } }).catch(() => 0),
      prisma.asteriskCallLog.count({ where: { ispId, startTime: { gte: startOfDay } } }).catch(() => 0)
    ]);
    sections.push([
      '## AI Workforce & VoIP',
      `- **Active AI Agents:** ${activeAgents} | **Actions Today:** ${logsToday} | **Active Tasks:** ${activeTasks}`,
      `- **VoIP Calls Today:** ${voipCallsToday}`
    ].join('\n'));
    summaryParts.push(`${activeAgents} active AI agents, ${voipCallsToday} VoIP calls`);
  }

  if (!sections.length) {
    return {
      subject: `[${companyName}] Response`,
      body: extractCleanQuestion(question) || String(question || '').trim(),
      summaryLabel: 'Direct request response'
    };
  }

  const dateLabel = now.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  return {
    subject: wantsFullReport
      ? `[${companyName}] Daily Operations & AI Workforce Summary — ${dateLabel}`
      : `[${companyName}] Live Answer (${dateLabel})`,
    body: sections.join('\n\n'),
    summaryLabel: summaryParts.join(' · ')
  };
}

async function sendRealAgentEmail({
  prisma,
  ispId,
  user,
  agent,
  to,
  subject = '',
  body = '',
  question = '',
  contextMessage = ''
}) {
  const emailCfg = await getEmailGovernanceSettings(prisma, ispId);
  const recipient = String(to || '').trim();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { sent: false, error: 'A valid recipient email address is required.' };
  }
  if (!emailCfg.smtpConfigured) {
    return { sent: false, to: recipient, error: 'Company SMTP is not configured in System Settings (ISPSettings).' };
  }

  let emailSubject = String(subject || '').trim();
  let emailBody = String(body || '').trim();
  let summaryLabel = '';

  // Only query live DB if caller did not already provide the composed Q&A answer body
  if (!emailBody) {
    const resolved = await gatherLiveDomainAnswer(prisma, ispId, question || emailSubject, { user, contextMessage });
    emailSubject = emailSubject || resolved.subject;
    emailBody = resolved.body;
    summaryLabel = resolved.summaryLabel || '';
  }

  if (!emailBody) {
    return { sent: false, to: recipient, error: 'Cannot send an empty email without a question answer or message body.' };
  }

  emailSubject = emailSubject || `[${emailCfg.companyName || 'ISP'}] Information Update`;
  const emailHtml = renderQuestionAnswerEmailHtml({
    companyName: emailCfg.companyName,
    companyEmail: emailCfg.companyEmail,
    smtpHost: emailCfg.smtpHost,
    smtpPort: emailCfg.smtpPort,
    requestedByName: agent?.name || user?.name || 'AI Workforce',
    question,
    subject: emailSubject,
    bodyMarkdown: emailBody
  });

  const mailRes = await sendMail(
    ispId,
    { to: recipient, subject: emailSubject, text: emailBody, html: emailHtml },
    { ignoreNotificationSetting: true }
  );

  if (!mailRes?.success) {
    return {
      sent: false,
      to: recipient,
      from: emailCfg.companyEmail,
      smtpHost: emailCfg.smtpHost,
      smtpPort: emailCfg.smtpPort,
      subject: emailSubject,
      error: mailRes?.error || 'SMTP delivery failed'
    };
  }

  if (prisma.aiAgentActivityLog?.create && agent?.id) {
    await prisma.aiAgentActivityLog.create({
      data: {
        ispId,
        agentId: agent.id,
        userId: user?.id || null,
        eventType: 'EMAIL_SENT',
        description: `${agent.name} sent Q&A email "${emailSubject}" to ${recipient} via ${emailCfg.companyEmail}`,
        metadata: { to: recipient, from: emailCfg.companyEmail, smtpHost: emailCfg.smtpHost, messageId: mailRes.messageId || null }
      }
    }).catch(() => {});
  }

  emitWorkforceEvent(ispId, {
    type: 'tool_completed',
    action: 'EMAIL_SENT',
    toolName: 'sendEmail',
    fromAgent: agent ? { id: agent.id, name: agent.name, slug: agent.slug, role: agent.role, department: agent.department } : { name: 'CEO AI Agent', slug: 'ceo' },
    target: recipient,
    summary: `Sent "${emailSubject}" via System Settings SMTP (${emailCfg.companyEmail}) to ${recipient}`,
    status: 'COMPLETED'
  }, user?.id);

  return {
    sent: true,
    from: emailCfg.companyEmail,
    smtpHost: emailCfg.smtpHost,
    smtpPort: emailCfg.smtpPort,
    to: recipient,
    subject: emailSubject,
    messageId: mailRes.messageId || null,
    smtpResponse: mailRes.response || null,
    answerPreview: summaryLabel || emailBody.replace(/\s+/g, ' ').slice(0, 180)
  };
}

module.exports = {
  gatherLiveDomainAnswer,
  renderQuestionAnswerEmailHtml,
  markdownToEmailHtml,
  sendRealAgentEmail
};

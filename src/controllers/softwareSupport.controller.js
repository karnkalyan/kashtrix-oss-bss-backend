const path = require('path');
const fs = require('fs');
const {
  ensureFinanceSchemaOnce
} = require('../utils/ensureFinanceSchema');
const {
  SUPPORT_EMAIL_FROM_NAME,
  SUPPORT_SUBJECT_PREFIX,
  isValidEmail,
  parseEmailList,
  getDefaultEmailConfig,
  getSoftwareSupportEmailConfig,
  sendWithSupportCredentials,
  queueSoftwareSupportEmail
} = require('../utils/softwareSupportMailer');
const { logAudit } = require('../utils/auditLogger');

const VALID_STATUSES = ['OPENED', 'ON_PROGRESS', 'REVIEW', 'CLOSED'];
const VALID_TYPES = ['URGENT', 'HIGH', 'CASUAL', 'LOW', 'BUG', 'ENHANCEMENT', 'FEATURE_REQUEST'];
const ALLOWED_STATUS_TRANSITIONS = {
  OPENED: ['ON_PROGRESS', 'REVIEW', 'CLOSED'],
  ON_PROGRESS: ['REVIEW', 'CLOSED'],
  REVIEW: ['ON_PROGRESS', 'CLOSED'],
  CLOSED: []
};

function parseStrictStatus(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (s === 'CREATED' || s === 'OPEN' || s === 'OPENED') return 'OPENED';
  if (s === 'ON_PROGRESS' || s === 'IN_PROGRESS' || s === 'PROGRESS') return 'ON_PROGRESS';
  if (s === 'REVIEW' || s === 'IN_REVIEW' || s === 'UNDER_REVIEW') return 'REVIEW';
  if (s === 'CLOSE' || s === 'CLOSED' || s === 'RESOLVED') return 'CLOSED';
  return VALID_STATUSES.includes(s) ? s : null;
}

function normalizeStatus(raw = 'OPENED') {
  return parseStrictStatus(raw) || 'OPENED';
}

function normalizeIssueType(raw = 'CASUAL') {
  const t = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (VALID_TYPES.includes(t)) return t;
  if (t === 'CRITICAL' || t === 'EMERGENCY') return 'URGENT';
  if (t === 'NORMAL' || t === 'GENERAL') return 'CASUAL';
  if (t === 'FEATURE') return 'FEATURE_REQUEST';
  return 'CASUAL';
}

function parseJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Ensures uploaded screenshot is converted/compressed to .webp if `sharp` is present.
 * Frontend already compresses and converts via Canvas to .webp before upload.
 */
async function normalizeUploadedScreenshot(file) {
  if (!file || !file.path) return null;
  let finalPath = file.path;
  let finalFilename = file.filename;
  let finalSize = file.size || 0;
  let finalMime = file.mimetype || 'image/webp';

  try {
    const sharp = require('sharp');
    const dir = path.dirname(file.path);
    const base = path.basename(file.filename, path.extname(file.filename));
    const webpFilename = `${base}.webp`;
    const webpPath = path.join(dir, `${base}.compressed.webp`);

    await sharp(file.path)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(webpPath);

    const compressedSize = fs.statSync(webpPath).size;
    if (compressedSize > 0) {
      const targetPath = path.join(dir, webpFilename);
      if (fs.existsSync(file.path) && file.path !== targetPath) {
        fs.unlinkSync(file.path);
      }
      fs.renameSync(webpPath, targetPath);
      finalPath = targetPath;
      finalFilename = webpFilename;
      finalSize = compressedSize;
      finalMime = 'image/webp';
    } else if (fs.existsSync(webpPath)) {
      fs.unlinkSync(webpPath);
    }
  } catch (_) {
    // Keep client-converted WebP upload as-is when sharp isn't installed
  }

  return {
    url: `/uploads/software-support/${finalFilename}`,
    filename: finalFilename,
    originalName: file.originalname || finalFilename,
    mimeType: finalMime,
    size: finalSize
  };
}

function serializeIssue(issue) {
  if (!issue) return null;
  return {
    ...issue,
    screenshots: parseJsonArray(issue.screenshotsJson),
    comments: Array.isArray(issue.comments)
      ? issue.comments.map((c) => ({
        ...c,
        attachments: parseJsonArray(c.attachmentsJson)
      }))
      : undefined
  };
}

async function listIssues(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const isSuperAdmin = Boolean(req.user?.isPlatformSuperAdmin);
    const { status, issueType, search } = req.query;

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const baseWhere =
      isSuperAdmin && String(req.query.scope || '').toLowerCase() === 'all'
        ? {}
        : { ispId };

    const where = { ...baseWhere };

    if (isSuperAdmin && req.query.filterIspId && req.query.filterIspId !== 'ALL') {
      const fIsp = Number(req.query.filterIspId);
      if (Number.isInteger(fIsp) && fIsp > 0) {
        where.ispId = fIsp;
      }
    }

    if (status && status !== 'ALL') {
      where.status = normalizeStatus(status);
    }
    if (issueType && issueType !== 'ALL') {
      where.issueType = normalizeIssueType(issueType);
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { ticketNumber: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { moduleName: { contains: q, mode: 'insensitive' } },
        { referenceContext: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { scenario: { contains: q, mode: 'insensitive' } }
      ];
    }

    const [total, issues, dashboardRows] = await Promise.all([
      req.prisma.softwareSupportIssue.count({ where }),
      req.prisma.softwareSupportIssue.findMany({
        where,
        include: {
          isp: { select: { id: true, companyName: true } },
          branch: { select: { id: true, name: true, code: true } },
          createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } },
          _count: { select: { comments: true } }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit
      }),
      isSuperAdmin
        ? req.prisma.softwareSupportIssue.findMany({
          where: baseWhere,
          select: {
            status: true,
            issueType: true,
            emailSent: true,
            ispId: true,
            isp: { select: { id: true, companyName: true } }
          }
        })
        : Promise.resolve(null)
    ]);

    let summary = null;
    if (isSuperAdmin && Array.isArray(dashboardRows)) {
      const byType = { URGENT: 0, HIGH: 0, BUG: 0, ENHANCEMENT: 0, FEATURE_REQUEST: 0, CASUAL: 0, LOW: 0 };
      const ispMap = new Map();
      let emailSentCount = 0;
      let emailFailedCount = 0;
      for (const r of dashboardRows) {
        if (r.issueType && Object.prototype.hasOwnProperty.call(byType, r.issueType)) {
          byType[r.issueType] += 1;
        }
        if (r.emailSent) emailSentCount += 1;
        else emailFailedCount += 1;

        const k = r.ispId || 0;
        if (!ispMap.has(k)) {
          ispMap.set(k, {
            ispId: k,
            companyName: r.isp?.companyName || `ISP #${k}`,
            total: 0,
            opened: 0,
            onProgress: 0,
            review: 0,
            closed: 0,
            open: 0,
            urgent: 0
          });
        }
        const entry = ispMap.get(k);
        entry.total += 1;
        if (r.status === 'OPENED') entry.opened += 1;
        else if (r.status === 'ON_PROGRESS') entry.onProgress += 1;
        else if (r.status === 'REVIEW') entry.review += 1;
        else if (r.status === 'CLOSED') entry.closed += 1;
        if (r.status !== 'CLOSED') entry.open += 1;
        if (r.issueType === 'URGENT' && r.status !== 'CLOSED') entry.urgent += 1;
      }

      summary = {
        total: dashboardRows.length,
        opened: dashboardRows.filter((i) => i.status === 'OPENED').length,
        onProgress: dashboardRows.filter((i) => i.status === 'ON_PROGRESS').length,
        review: dashboardRows.filter((i) => i.status === 'REVIEW').length,
        closed: dashboardRows.filter((i) => i.status === 'CLOSED').length,
        urgent: dashboardRows.filter((i) => i.issueType === 'URGENT' && i.status !== 'CLOSED').length,
        emailSent: emailSentCount,
        emailFailed: emailFailedCount,
        byType,
        ispBreakdown: Array.from(ispMap.values()).sort((a, b) => b.open - a.open || b.total - a.total)
      };
    }

    return res.json({
      success: true,
      data: issues.map(serializeIssue),
      summary,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch (err) {
    next(err);
  }
}

async function getIssueById(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } },
        comments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                isPlatformSuperAdmin: true,
                role: { select: { name: true } }
              }
            }
          },
          orderBy: { createdAt: 'asc' }
        }
      }
    });

    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }

    return res.json({ success: true, data: serializeIssue(issue) });
  } catch (err) {
    next(err);
  }
}

async function createIssue(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const title = String(req.body?.title || '').trim();
    const moduleName = String(req.body?.moduleName || '').trim() || null;
    const frequency = String(req.body?.frequency || '').trim() || null;
    const referenceContext = String(req.body?.referenceContext || '').trim() || null;
    const description = String(req.body?.description || '').trim();
    const scenario = String(req.body?.scenario || '').trim() || null;
    const expectedBehavior = String(req.body?.expectedBehavior || '').trim() || null;
    const actualBehavior = String(req.body?.actualBehavior || '').trim() || null;
    const issueType = normalizeIssueType(req.body?.issueType || req.body?.priority || 'CASUAL');
    const pageUrl = String(req.body?.pageUrl || '').trim() || null;
    const environmentInfo = String(req.body?.environmentInfo || '').trim() || null;

    if (!Number.isInteger(ispId) || ispId <= 0) {
      return res.status(400).json({ error: 'Valid organization (ISP) context is required.' });
    }
    if (!title || title.length < 3) {
      return res.status(400).json({ error: 'Case title must be at least 3 characters.' });
    }
    if (!description || description.length < 5) {
      return res.status(400).json({ error: 'Detailed description is required.' });
    }

    const recentDup = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        ispId,
        createdById: Number(req.user.id),
        title: title.slice(0, 255),
        description,
        createdAt: { gte: new Date(Date.now() - 15 * 1000) }
      },
      select: { id: true, ticketNumber: true }
    });
    if (recentDup) {
      return res.status(409).json({
        error: `Duplicate submission blocked: Ticket ${recentDup.ticketNumber} was just created.`
      });
    }

    const uploadedScreenshots = [];
    for (const file of (Array.isArray(req.files) ? req.files : [])) {
      const processed = await normalizeUploadedScreenshot(file);
      if (processed) uploadedScreenshots.push(processed);
    }

    const lastIssue = await req.prisma.softwareSupportIssue.findFirst({
      orderBy: { id: 'desc' },
      select: { id: true }
    });
    const nextNum = Number(lastIssue?.id || 0) + 1;
    const ticketNumber = `SSF-${String(nextNum).padStart(4, '0')}-${Date.now().toString().slice(-4)}`;

    const created = await req.prisma.softwareSupportIssue.create({
      data: {
        ticketNumber,
        ispId,
        branchId: req.selectedBranchId ? Number(req.selectedBranchId) : (req.user?.branchId ? Number(req.user.branchId) : null),
        createdById: Number(req.user.id),
        title: title.slice(0, 255),
        moduleName: moduleName ? moduleName.slice(0, 120) : null,
        frequency: frequency ? frequency.slice(0, 80) : null,
        referenceContext: referenceContext ? referenceContext.slice(0, 255) : null,
        description,
        scenario,
        expectedBehavior,
        actualBehavior,
        issueType,
        status: 'OPENED',
        screenshotsJson: uploadedScreenshots.length ? JSON.stringify(uploadedScreenshots) : null,
        pageUrl: pageUrl ? pageUrl.slice(0, 500) : null,
        environmentInfo
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'CREATED',
      issue: created,
      actor: created.createdBy
    });

    await logAudit(req.prisma, req.user.id, 'SOFTWARE_SUPPORT_CREATE', {
      issueId: created.id,
      ticketNumber: created.ticketNumber,
      issueType: created.issueType,
      title: created.title
    }, req);

    return res.status(201).json({
      success: true,
      message: 'Software support issue created and queued for email notification.',
      data: serializeIssue(created)
    });
  } catch (err) {
    next(err);
  }
}

async function addComment(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    const commentText = String(req.body?.comment || '').trim();
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }
    if (!commentText) {
      return res.status(400).json({ error: 'Reply comment cannot be empty.' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }
    if (issue.status === 'CLOSED') {
      return res.status(400).json({
        error: 'This ticket is closed and locked. Replies cannot be posted on closed tickets; please open a new ticket if needed.'
      });
    }
    if (commentText.length > 5000) {
      return res.status(400).json({ error: 'Reply comment cannot exceed 5000 characters.' });
    }

    const attachments = [];
    for (const file of (Array.isArray(req.files) ? req.files : [])) {
      const processed = await normalizeUploadedScreenshot(file);
      if (processed) attachments.push(processed);
    }

    const comment = await req.prisma.softwareSupportComment.create({
      data: {
        issueId: issue.id,
        userId: Number(req.user.id),
        comment: commentText,
        attachmentsJson: attachments.length ? JSON.stringify(attachments) : null
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            isPlatformSuperAdmin: true,
            role: { select: { name: true } }
          }
        }
      }
    });

    await req.prisma.softwareSupportIssue.update({
      where: { id: issue.id },
      data: { updatedAt: new Date() }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'COMMENT',
      issue,
      comment,
      actor: comment.user
    });

    return res.status(201).json({
      success: true,
      data: {
        ...comment,
        attachments: parseJsonArray(comment.attachmentsJson)
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateStatus(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid issue ID' });
    }

    const issue = await req.prisma.softwareSupportIssue.findFirst({
      where: {
        id,
        ...(req.user?.isPlatformSuperAdmin ? {} : { ispId: Number(req.ispId) })
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: 'Software support issue not found' });
    }

    const nextStatus = parseStrictStatus(req.body?.status);
    if (!nextStatus) {
      return res.status(400).json({
        error: `Invalid status value. Allowed statuses: ${VALID_STATUSES.join(', ')}.`
      });
    }

    const note = String(req.body?.note || '').trim();
    const prevStatus = issue.status;

    if (prevStatus === 'CLOSED') {
      return res.status(400).json({
        error: 'Closed software support tickets are locked and cannot be reopened or moved back. Please create a new ticket if the issue persists.'
      });
    }

    if (prevStatus === nextStatus) {
      return res.status(400).json({
        error: `Ticket is already in ${prevStatus} status.`
      });
    }

    const allowedNext = ALLOWED_STATUS_TRANSITIONS[prevStatus] || [];
    if (!allowedNext.includes(nextStatus)) {
      return res.status(400).json({
        error: `Invalid status transition from ${prevStatus} to ${nextStatus}.`
      });
    }

    const updated = await req.prisma.softwareSupportIssue.update({
      where: { id: issue.id },
      data: {
        status: nextStatus,
        closedAt: nextStatus === 'CLOSED' ? new Date() : null
      },
      include: {
        isp: { select: { id: true, companyName: true } },
        branch: { select: { id: true, name: true, code: true } },
        createdBy: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    const statusComment = await req.prisma.softwareSupportComment.create({
      data: {
        issueId: issue.id,
        userId: Number(req.user.id),
        statusFrom: prevStatus,
        statusTo: nextStatus,
        comment: note
          ? `Status changed from ${prevStatus} to ${nextStatus}: ${note}`
          : `Status changed from ${prevStatus} to ${nextStatus}`
      },
      include: {
        user: { select: { id: true, name: true, email: true, isPlatformSuperAdmin: true } }
      }
    });

    queueSoftwareSupportEmail(req.prisma, {
      eventType: 'STATUS',
      issue: updated,
      comment: statusComment,
      actor: statusComment.user
    });

    await logAudit(req.prisma, req.user.id, 'SOFTWARE_SUPPORT_STATUS', {
      issueId: issue.id,
      ticketNumber: issue.ticketNumber,
      statusFrom: prevStatus,
      statusTo: nextStatus
    }, req);

    return res.json({
      success: true,
      message: `Issue status updated to ${nextStatus}`,
      data: serializeIssue(updated)
    });
  } catch (err) {
    next(err);
  }
}

async function deleteIssue(req, res) {
  return res.status(403).json({
    error: 'Software support forum issues are permanent audit records and cannot be deleted, even by administrators.'
  });
}

function sanitizeEmailConfigResponse(cfg) {
  return {
    configKey: cfg.configKey || 'SOFTWARE_SUPPORT',
    isEnabled: Boolean(cfg.isEnabled),
    fromName: cfg.fromName || SUPPORT_EMAIL_FROM_NAME,
    fromEmail: cfg.fromEmail || '',
    replyToEmail: cfg.replyToEmail || '',
    toEmails: Array.isArray(cfg.toEmails) ? cfg.toEmails : [],
    ccEmails: Array.isArray(cfg.ccEmails) ? cfg.ccEmails : [],
    subjectPrefix: cfg.subjectPrefix ?? SUPPORT_SUBJECT_PREFIX,
    smtpHost: cfg.smtpHost || '',
    smtpPort: cfg.smtpPort ? Number(cfg.smtpPort) : null,
    smtpSecure: cfg.smtpSecure !== null && cfg.smtpSecure !== undefined ? Boolean(cfg.smtpSecure) : null,
    smtpUser: cfg.smtpUser || '',
    hasSmtpPass: Boolean(cfg.hasSmtpPass || cfg.smtpPass),
    updatedAt: cfg.updatedAt || null
  };
}

/**
 * Super Admin ONLY: Get dedicated Software Support Forum email setup (From / To / CC / SMTP).
 */
async function getEmailConfig(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({
        error: 'Access denied: Software Support Email Setup is restricted to Software Team Super Admin.'
      });
    }
    const cfg = await getSoftwareSupportEmailConfig(req.prisma);
    return res.json({
      success: true,
      data: sanitizeEmailConfigResponse(cfg),
      defaults: sanitizeEmailConfigResponse(getDefaultEmailConfig())
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Super Admin ONLY: Update dedicated Software Support Forum email setup (From / To / CC / SMTP).
 */
async function updateEmailConfig(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({
        error: 'Access denied: Software Support Email Setup is restricted to Software Team Super Admin.'
      });
    }

    await ensureFinanceSchemaOnce(req.prisma);

    const body = req.body || {};
    const fromEmail = String(body.fromEmail || '').trim().toLowerCase();
    if (!fromEmail || !isValidEmail(fromEmail)) {
      return res.status(400).json({ error: 'Please provide a valid From Email address.' });
    }

    const fromName = String(body.fromName || '').trim() || SUPPORT_EMAIL_FROM_NAME;
    const replyToEmail = String(body.replyToEmail || '').trim().toLowerCase();
    if (replyToEmail && !isValidEmail(replyToEmail)) {
      return res.status(400).json({ error: `Invalid Reply-To email address: ${replyToEmail}` });
    }

    const toEmails = parseEmailList(body.toEmails);
    if (toEmails.length === 0) {
      return res.status(400).json({ error: 'At least one To recipient email address is required.' });
    }
    const invalidTo = toEmails.filter((e) => !isValidEmail(e));
    if (invalidTo.length > 0) {
      return res.status(400).json({ error: `Invalid To email address(es): ${invalidTo.join(', ')}` });
    }

    const ccEmails = parseEmailList(body.ccEmails);
    const invalidCc = ccEmails.filter((e) => !isValidEmail(e));
    if (invalidCc.length > 0) {
      return res.status(400).json({ error: `Invalid CC email address(es): ${invalidCc.join(', ')}` });
    }

    let smtpPort = null;
    if (body.smtpPort !== undefined && body.smtpPort !== null && String(body.smtpPort).trim() !== '') {
      smtpPort = Number(body.smtpPort);
      if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
        return res.status(400).json({ error: 'SMTP Port must be an integer between 1 and 65535.' });
      }
    }

    let smtpSecure = null;
    if (body.smtpSecure === true || body.smtpSecure === 'true') {
      smtpSecure = true;
    } else if (body.smtpSecure === false || body.smtpSecure === 'false') {
      smtpSecure = false;
    }

    const existing = await req.prisma.softwareSupportEmailSetting.findUnique({
      where: { configKey: 'SOFTWARE_SUPPORT' }
    }).catch(() => null);

    let nextSmtpPass = existing?.smtpPass || null;
    if (body.clearSmtpPass === true) {
      nextSmtpPass = null;
    } else if (typeof body.smtpPass === 'string' && body.smtpPass.trim() !== '') {
      nextSmtpPass = body.smtpPass;
    }

    const isEnabled = body.isEnabled !== undefined ? Boolean(body.isEnabled) : true;
    const subjectPrefix = body.subjectPrefix !== undefined && body.subjectPrefix !== null
      ? String(body.subjectPrefix).trim()
      : SUPPORT_SUBJECT_PREFIX;
    const smtpHost = String(body.smtpHost || '').trim() || null;
    const smtpUser = String(body.smtpUser || '').trim() || null;

    await req.prisma.softwareSupportEmailSetting.upsert({
      where: { configKey: 'SOFTWARE_SUPPORT' },
      create: {
        configKey: 'SOFTWARE_SUPPORT',
        isEnabled,
        fromName,
        fromEmail,
        replyToEmail: replyToEmail || null,
        toEmailsJson: JSON.stringify(toEmails),
        ccEmailsJson: JSON.stringify(ccEmails),
        subjectPrefix,
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass: nextSmtpPass,
        updatedById: Number(req.user.id)
      },
      update: {
        isEnabled,
        fromName,
        fromEmail,
        replyToEmail: replyToEmail || null,
        toEmailsJson: JSON.stringify(toEmails),
        ccEmailsJson: JSON.stringify(ccEmails),
        subjectPrefix,
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass: nextSmtpPass,
        updatedById: Number(req.user.id)
      }
    });

    await logAudit(req.prisma, req.user.id, 'SOFTWARE_SUPPORT_EMAIL_CONFIG_UPDATE', {
      isEnabled,
      fromEmail,
      toEmails,
      ccEmails
    }, req);

    const freshCfg = await getSoftwareSupportEmailConfig(req.prisma);
    return res.json({
      success: true,
      message: 'Software Support email settings saved successfully.',
      data: sanitizeEmailConfigResponse(freshCfg)
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Super Admin ONLY: Send a test email for Software Support Forum configuration.
 */
async function sendTestEmail(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({
        error: 'Access denied: Software Support Email Setup is restricted to Software Team Super Admin.'
      });
    }

    const body = req.body || {};
    const saved = await getSoftwareSupportEmailConfig(req.prisma);

    const overrideTo = body.testRecipient
      ? parseEmailList(body.testRecipient)
      : (body.toEmails !== undefined ? parseEmailList(body.toEmails) : saved.toEmails);

    if (overrideTo.length === 0 || overrideTo.some((e) => !isValidEmail(e))) {
      return res.status(400).json({ error: 'Please specify valid recipient email address(es) to send a test email.' });
    }

    const overrideCc = body.testRecipient
      ? []
      : (body.ccEmails !== undefined ? parseEmailList(body.ccEmails) : saved.ccEmails);

    if (overrideCc.some((e) => !isValidEmail(e))) {
      return res.status(400).json({ error: 'One or more CC email addresses are invalid.' });
    }

    const fromEmail = String(body.fromEmail ?? saved.fromEmail).trim().toLowerCase();
    if (!isValidEmail(fromEmail)) {
      return res.status(400).json({ error: 'Invalid From Email address.' });
    }

    const replyToEmail = String(body.replyToEmail ?? saved.replyToEmail ?? '').trim().toLowerCase();
    if (replyToEmail && !isValidEmail(replyToEmail)) {
      return res.status(400).json({ error: 'Invalid Reply-To Email address.' });
    }

    const subjectPrefix = String(body.subjectPrefix ?? saved.subjectPrefix ?? SUPPORT_SUBJECT_PREFIX).trim();
    let ispTag = '';
    if (req.ispId && req.prisma?.iSP) {
      try {
        const ispRec = await req.prisma.iSP.findUnique({
          where: { id: Number(req.ispId) },
          select: { companyName: true }
        });
        if (ispRec?.companyName) ispTag = `[${String(ispRec.companyName).trim()}]`;
      } catch (_) { }
    }
    const fullPrefix = subjectPrefix
      ? (ispTag ? `${ispTag}-${subjectPrefix} ` : `${subjectPrefix} `)
      : (ispTag ? `${ispTag} ` : '');
    const subject = `${fullPrefix}Test Email Notification`.trim();

    const dispatchRes = await sendWithSupportCredentials({
      subject,
      text: [
        'This is a test email from the Software Support Forum Email Setup (Super Admin).',
        `From: ${String(body.fromName || saved.fromName)} <${fromEmail}>`,
        `To: ${overrideTo.join(', ')}`,
        overrideCc.length > 0 ? `CC: ${overrideCc.join(', ')}` : '',
        `Triggered by: ${req.user?.name || req.user?.email || 'Software Team'}`,
        `Timestamp: ${new Date().toISOString()}`
      ].filter(Boolean).join('\n'),
      html: `
        <div style="font-family:Segoe UI,Arial,sans-serif;max-width:600px;margin:0 auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <div style="background:#0f172a;color:#ffffff;padding:16px 20px;">
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#94a3b8;">Software Support Forum</div>
            <h2 style="margin:4px 0 0;font-size:16px;">Test Email Configuration Verified</h2>
          </div>
          <div style="padding:18px 20px;font-size:13px;color:#0f172a;background:#ffffff;">
            <p style="margin-top:0;">This is a verification email from the <strong>Super Admin Software Support Email Setup</strong>.</p>
            <table style="width:100%;border-collapse:collapse;font-size:13px;">
              <tr><td style="padding:5px 0;color:#64748b;width:120px;"><strong>From</strong></td><td>${String(body.fromName || saved.fromName)} &lt;${fromEmail}&gt;</td></tr>
              <tr><td style="padding:5px 0;color:#64748b;"><strong>To</strong></td><td>${overrideTo.join(', ')}</td></tr>
              ${overrideCc.length > 0 ? `<tr><td style="padding:5px 0;color:#64748b;"><strong>CC</strong></td><td>${overrideCc.join(', ')}</td></tr>` : ''}
              <tr><td style="padding:5px 0;color:#64748b;"><strong>Scope</strong></td><td>Software Support Forum Only</td></tr>
            </table>
          </div>
        </div>
      `,
      prisma: req.prisma,
      ispId: req.ispId,
      configOverride: {
        forceSend: true,
        fromName: String(body.fromName ?? saved.fromName).trim() || SUPPORT_EMAIL_FROM_NAME,
        fromEmail,
        replyToEmail,
        toEmails: overrideTo,
        ccEmails: overrideCc,
        smtpHost: body.smtpHost !== undefined ? String(body.smtpHost || '').trim() : saved.smtpHost,
        smtpPort: body.smtpPort !== undefined && body.smtpPort !== '' && body.smtpPort !== null
          ? Number(body.smtpPort)
          : (body.smtpHost !== undefined ? null : saved.smtpPort),
        smtpSecure: body.smtpSecure !== undefined ? body.smtpSecure : saved.smtpSecure,
        smtpUser: body.smtpUser !== undefined ? String(body.smtpUser || '').trim() : saved.smtpUser,
        smtpPass: typeof body.smtpPass === 'string' ? body.smtpPass : '',
        clearSmtpPass: Boolean(body.clearSmtpPass)
      }
    });

    if (!dispatchRes.success) {
      return res.status(400).json({
        success: false,
        error: dispatchRes.error || 'Failed to send test email.'
      });
    }

    return res.json({
      success: true,
      message: `Test email sent successfully via ${dispatchRes.host}:${dispatchRes.port}`,
      data: dispatchRes
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listIssues,
  getIssueById,
  createIssue,
  addComment,
  updateStatus,
  deleteIssue,
  getEmailConfig,
  updateEmailConfig,
  sendTestEmail,
  VALID_STATUSES,
  VALID_TYPES
};

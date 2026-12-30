const VALID_ACTIONS = new Set([
  'LAUNCH',
  'ACCESS',
  'TR069_ENABLE',
  'TR069_DISABLE',
  'BLOCKED'
]);

/**
 * Persists an ONT proxy audit event without throwing into proxy request handling.
 */
async function recordOntProxyAudit(prisma, entry = {}) {
  if (!prisma?.ontProxyAuditLog) return null;
  try {
    const action = VALID_ACTIONS.has(String(entry.action || '').toUpperCase())
      ? String(entry.action).toUpperCase()
      : 'ACCESS';

    const ispId = Number(entry.ispId);
    if (!Number.isInteger(ispId) || ispId <= 0) return null;

    return await prisma.ontProxyAuditLog.create({
      data: {
        ispId,
        userId: entry.userId ? Number(entry.userId) : null,
        nodeId: String(entry.nodeId || 'unknown').slice(0, 64),
        ontId: String(entry.ontId || 'unknown').slice(0, 128),
        targetHost: entry.targetHost ? String(entry.targetHost).slice(0, 255) : null,
        targetPort: entry.targetPort ? Number(entry.targetPort) : null,
        protocol: entry.protocol ? String(entry.protocol).slice(0, 10) : null,
        action,
        statusCode: entry.statusCode !== undefined && entry.statusCode !== null ? Number(entry.statusCode) : null,
        clientIp: entry.clientIp ? String(entry.clientIp).slice(0, 64) : null,
        userAgent: entry.userAgent ? String(entry.userAgent).slice(0, 500) : null,
        requestPath: entry.requestPath ? String(entry.requestPath).slice(0, 500) : null,
        method: entry.method ? String(entry.method).slice(0, 16) : null,
        reason: entry.reason ? String(entry.reason).slice(0, 500) : null,
        metadata: entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : undefined
      }
    });
  } catch (err) {
    console.warn('[OntProxyAudit] Failed to record audit log:', err.message);
    return null;
  }
}

/**
 * Paginated query for ONT proxy audit logs (tenant-scoped unless platform super admin).
 */
async function queryOntProxyAuditLogs(prisma, {
  ispId,
  isPlatformSuperAdmin = false,
  nodeId,
  ontId,
  action,
  userId,
  search,
  from,
  to,
  page = 1,
  limit = 20
} = {}) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(5, Number.parseInt(limit, 10) || 20));
  const skip = (safePage - 1) * safeLimit;

  const where = {};
  if (!isPlatformSuperAdmin) {
    where.ispId = Number(ispId);
  } else if (ispId && Number(ispId) > 0) {
    where.ispId = Number(ispId);
  }

  if (nodeId && String(nodeId).trim() && nodeId !== 'ALL') {
    where.nodeId = String(nodeId).trim();
  }
  if (ontId && String(ontId).trim()) {
    where.ontId = String(ontId).trim();
  }
  if (action && String(action).trim() && action !== 'ALL') {
    const normalized = String(action).trim().toUpperCase();
    if (VALID_ACTIONS.has(normalized)) {
      where.action = normalized;
    }
  }
  if (userId && Number.isInteger(Number(userId)) && Number(userId) > 0) {
    where.userId = Number(userId);
  }
  if (from || to) {
    where.createdAt = {};
    if (from) {
      const d = new Date(from);
      if (!Number.isNaN(d.getTime())) where.createdAt.gte = d;
    }
    if (to) {
      const d = new Date(to);
      if (!Number.isNaN(d.getTime())) where.createdAt.lte = d;
    }
    if (Object.keys(where.createdAt).length === 0) delete where.createdAt;
  }
  if (search && String(search).trim()) {
    const q = String(search).trim();
    where.OR = [
      { ontId: { contains: q, mode: 'insensitive' } },
      { nodeId: { contains: q, mode: 'insensitive' } },
      { targetHost: { contains: q, mode: 'insensitive' } },
      { clientIp: { contains: q, mode: 'insensitive' } },
      { reason: { contains: q, mode: 'insensitive' } }
    ];
  }

  const [total, rows] = await Promise.all([
    prisma.ontProxyAuditLog.count({ where }),
    prisma.ontProxyAuditLog.findMany({
      where,
      include: {
        user: {
          select: { id: true, name: true, email: true }
        }
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: safeLimit
    })
  ]);

  return {
    data: rows,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit))
    }
  };
}

module.exports = {
  VALID_ACTIONS,
  recordOntProxyAudit,
  queryOntProxyAuditLogs
};

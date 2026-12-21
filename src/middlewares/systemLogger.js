const { logSystem } = require('../utils/systemLogger');
const { runWithRequestContext } = require('../utils/requestContext');
const { recordChangeHistory } = require('../services/changeHistory.service');

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

module.exports = (prisma) => (req, res, next) => {
  const startedAt = Date.now();
  let responseError = null;
  let responseBody = null;
  const originalJson = res.json.bind(res);

  res.json = (payload) => {
    responseBody = payload;
    if (res.statusCode >= 400 && payload && typeof payload === 'object') {
      responseError = payload.error || payload.message || null;
    }
    return originalJson(payload);
  };

  const ctx = {
    method: req.method,
    path: req.originalUrl,
    body: null,
    ispId: null,
    userId: null,
    hasDbChange: false,
    skipChangeLog: false,
  };

  res.on('finish', () => {
    const statusCode = res.statusCode;
    const level = statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO';
    const operation = `${req.method} ${req.route?.path || req.path || '/'}`;
    ctx.ispId = req.ispId || ctx.ispId;
    ctx.userId = req.user?.id || ctx.userId;

    void logSystem(prisma, {
      ispId: req.ispId,
      userId: req.user?.id,
      level,
      operation,
      message: responseError || `${req.method} ${req.originalUrl} completed with status ${statusCode}`,
      method: req.method,
      path: req.originalUrl,
      statusCode,
      ip: req.headers['x-forwarded-for'] || req.socket?.remoteAddress,
      userAgent: req.headers['user-agent'],
      durationMs: Date.now() - startedAt,
      details: {
        route: req.route?.path || null,
        params: req.params || {},
        query: req.query || {},
      },
    });

    const url = String(req.originalUrl || '');
    const skipApiLog =
      !MUTATING_METHODS.has(req.method) ||
      /\/auth\/(login|refresh|logout)/i.test(url) ||
      /\/secure-settings\/change-history/i.test(url) ||
      ctx.hasDbChange;

    if (!skipApiLog) {
      const upperUrl = url.toUpperCase();
      const source = upperUrl.includes('/NETTV')
        ? 'NETTV'
        : upperUrl.includes('/ACCOUNTING') || upperUrl.includes('/TSHUL')
          ? 'ACCOUNTING'
          : 'API';
      void recordChangeHistory(prisma, {
        ispId: req.ispId || ctx.ispId,
        userId: req.user?.id || ctx.userId,
        source,
        provider: source === 'API' ? 'INTERNAL' : source,
        method: req.method,
        endpoint: url,
        action: 'API_CALL',
        requestPayload: req.body && typeof req.body === 'object' ? req.body : null,
        responsePayload: responseBody && typeof responseBody === 'object' ? responseBody : null,
        statusCode,
        success: statusCode < 400,
      });
    }
  });

  runWithRequestContext(ctx, () => {
    ctx.body = req.body;
    next();
  });
};

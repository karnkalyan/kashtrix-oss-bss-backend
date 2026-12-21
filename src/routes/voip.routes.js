const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const yeasterRouter = require('./yeaster.routes');
const asteriskRouter = require('./asterisk.routes');

/**
 * Dynamic VoIP router: inspects the ISP's active/default enabled VOIP service
 * (ASTERISK, YEASTAR, or future VOIP services) and dispatches requests to it
 * without requiring static per-provider URLs.
 */
module.exports = (prisma) => {
  const router = express.Router();

  const providerRouters = {
    [SERVICE_CODES.YEASTAR]: yeasterRouter(prisma),
    [SERVICE_CODES.ASTERISK]: asteriskRouter(prisma)
  };

  router.use(isAuthenticated(prisma));

  const voipRead = checkAnyPermission([
    'services_read',
    'nav_voip',
    'nav_yeastar',
    'nav_asterisk',
    'asterisk_read',
    'yeaster_read',
    'customer_read',
    'tickets_read'
  ]);

  router.get('/active', voipRead, async (req, res) => {
    try {
      const active = await ServiceFactory.getActiveVoipService(req.ispId, req.prisma || prisma);
      if (!active) {
        return res.json({
          success: true,
          data: null
        });
      }
      return res.json({
        success: true,
        data: {
          code: active.code,
          name: active.name,
          category: active.category,
          isEnabled: active.ispService.isEnabled,
          isActive: active.ispService.isActive,
          baseUrl: active.ispService.baseUrl
        }
      });
    } catch (error) {
      console.error('[VoipRouter] Error resolving active VoIP service:', error);
      return res.status(error.statusCode || 500).json({
        success: false,
        error: error.message
      });
    }
  });

  router.use(async (req, res, next) => {
    try {
      const active = await ServiceFactory.getActiveVoipService(req.ispId, req.prisma || prisma);
      if (!active || !active.code) {
        if (req.path === '/status') {
          return res.json({
            success: false,
            enabled: false,
            connected: false,
            provider: null,
            message: 'No active VoIP service is enabled for this ISP',
            data: null
          });
        }
        return res.status(404).json({
          success: false,
          enabled: false,
          configured: false,
          message: 'No active VoIP service is enabled and configured for this ISP'
        });
      }

      const targetRouter = providerRouters[active.code];
      if (!targetRouter) {
        return res.status(501).json({
          success: false,
          provider: active.code,
          providerName: active.name,
          message: `VoIP router handler is not yet implemented for active service ${active.code}`
        });
      }

      req.voipProvider = active.code;
      const originalJson = res.json.bind(res);
      res.json = (body) => {
        if (body && typeof body === 'object' && !Array.isArray(body) && body.provider === undefined) {
          body.provider = active.code;
          if (body.providerName === undefined) {
            body.providerName = active.name;
          }
        }
        return originalJson(body);
      };

      return targetRouter(req, res, next);
    } catch (error) {
      console.error('[VoipRouter] Dispatch error:', error);
      return res.status(error.statusCode || 500).json({
        success: false,
        error: error.message
      });
    }
  });

  return router;
};

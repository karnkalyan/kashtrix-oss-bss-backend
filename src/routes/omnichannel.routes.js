const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const controller = require('../controllers/omnichannel.controller');

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);

  // Public Webhooks & OAuth Callback (no cookie auth)
  router.get('/facebook/callback', controller.facebookOauthCallback);
  router.post('/webhook/viber/:ispId', controller.viberWebhook);
  router.post('/webhook/telegram/:ispId', controller.telegramWebhook);
  router.get('/webhook/meta', controller.verifyMetaWebhook);
  router.post('/webhook/meta', controller.receiveMetaWebhook);

  // Customer Portal & Authenticated AI Chat Endpoints
  router.post('/portal-chat', auth, controller.portalChat);
  router.post('/sessions/reset', auth, controller.resetChannelSession);

  // Admin Settings & Connectors Management
  router.get('/settings', auth, checkPermission('settings_read'), controller.getSettings);
  router.post('/settings', auth, checkPermission('settings_update'), controller.updateSettings);
  router.get('/sessions', auth, checkPermission('settings_read'), controller.getSessions);
  router.post('/viber/set-webhook', auth, checkPermission('settings_update'), controller.registerViberWebhook);
  router.post('/telegram/set-webhook', auth, checkPermission('settings_update'), controller.registerTelegramWebhook);
  router.get('/facebook/oauth-url', auth, checkPermission('settings_update'), controller.getFacebookOauthUrl);
  router.post('/facebook/exchange-token', auth, checkPermission('settings_update'), controller.exchangeFacebookToken);
  router.post('/test-inbound', auth, checkPermission('settings_update'), controller.testInboundSimulation);

  return router;
};

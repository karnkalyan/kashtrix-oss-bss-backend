const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { paymentGatewayAuth } = require('../middlewares/paymentGatewayAuth');
const {
  getAccessToken,
  inquiry,
  initiatePayment,
  confirmPayment,
  validateOrCheckStatus,
  listCredentials,
  createCredential,
  updateCredential,
  banCredential,
  unbanCredential,
  deleteCredential,
  listGatewaySessions,
  downloadPostmanCollection
} = require('../controllers/paymentGateway.controller');

module.exports = (prisma) => {
  const router = express.Router();

  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  const portalRead = [isAuthenticated(prisma), checkAnyPermission(['services_read', 'settings_read', 'billing_read'])];
  const portalManage = [isAuthenticated(prisma), checkAnyPermission(['services_manage', 'settings_update', 'billing_update'])];

  // =========================================================================
  // 1. STATIC ROOT ROUTES (Declared BEFORE /:gateway so static paths never collide)
  // =========================================================================

  // Public gateway root aliases (backward-compatible without :gateway slug)
  router.post('/access-token', getAccessToken);
  router.post('/token', getAccessToken);
  router.post('/login', getAccessToken);

  router.get('/inquiry/:request_id', paymentGatewayAuth, inquiry);
  router.post('/inquiry', paymentGatewayAuth, inquiry);

  router.post('/initiate', paymentGatewayAuth, initiatePayment);

  router.post('/confirm', paymentGatewayAuth, confirmPayment);
  router.post('/payment', paymentGatewayAuth, confirmPayment);
  router.post('/recharge', paymentGatewayAuth, confirmPayment);
  router.post('/renew', paymentGatewayAuth, confirmPayment);

  router.post('/validate', paymentGatewayAuth, validateOrCheckStatus);
  router.post('/status', paymentGatewayAuth, validateOrCheckStatus);
  router.get('/status/:reference_code', paymentGatewayAuth, validateOrCheckStatus);

  // Portal root credential management (all gateways for the logged-in ISP)
  router.get('/credentials', ...portalRead, listCredentials);
  router.get('/credential', ...portalRead, listCredentials);
  router.post('/credentials', ...portalManage, createCredential);
  router.post('/credential', ...portalManage, createCredential);
  router.put('/credentials/:id', ...portalManage, updateCredential);
  router.put('/credential/:id', ...portalManage, updateCredential);
  router.post('/credentials/:id/ban', ...portalManage, banCredential);
  router.post('/credential/:id/ban', ...portalManage, banCredential);
  router.post('/credentials/:id/unban', ...portalManage, unbanCredential);
  router.post('/credential/:id/unban', ...portalManage, unbanCredential);
  router.delete('/credentials/:id', ...portalManage, deleteCredential);
  router.delete('/credential/:id', ...portalManage, deleteCredential);
  router.get('/transactions', ...portalRead, listGatewaySessions);
  router.get('/postman', ...portalRead, downloadPostmanCollection);

  // =========================================================================
  // 2. GATEWAY-SCOPED ROUTES: /api/paymentgateway/:gateway/*
  //    Examples:
  //      /api/paymentgateway/prabhupay/access-token
  //      /api/paymentgateway/prabhupay/inquiry
  //      /api/paymentgateway/prabhupay/initiate
  //      /api/paymentgateway/prabhupay/confirm
  //      /api/paymentgateway/prabhupay/validate
  //      /api/paymentgateway/prabhupay/credential (Portal CRUD)
  // =========================================================================

  // Portal per-gateway credential management
  router.get('/:gateway/credential', ...portalRead, listCredentials);
  router.get('/:gateway/credentials', ...portalRead, listCredentials);
  router.post('/:gateway/credential', ...portalManage, createCredential);
  router.post('/:gateway/credentials', ...portalManage, createCredential);
  router.put('/:gateway/credential/:id', ...portalManage, updateCredential);
  router.put('/:gateway/credentials/:id', ...portalManage, updateCredential);
  router.post('/:gateway/credential/:id/ban', ...portalManage, banCredential);
  router.post('/:gateway/credentials/:id/ban', ...portalManage, banCredential);
  router.post('/:gateway/credential/:id/unban', ...portalManage, unbanCredential);
  router.post('/:gateway/credentials/:id/unban', ...portalManage, unbanCredential);
  router.delete('/:gateway/credential/:id', ...portalManage, deleteCredential);
  router.delete('/:gateway/credentials/:id', ...portalManage, deleteCredential);
  router.get('/:gateway/transactions', ...portalRead, listGatewaySessions);
  router.get('/:gateway/postman', ...portalRead, downloadPostmanCollection);

  // Public per-gateway partner API endpoints (auto ISP-resolved by credential + validates :gateway)
  router.post('/:gateway/access-token', getAccessToken);
  router.post('/:gateway/token', getAccessToken);
  router.post('/:gateway/login', getAccessToken);

  router.get('/:gateway/inquiry/:request_id', paymentGatewayAuth, inquiry);
  router.post('/:gateway/inquiry', paymentGatewayAuth, inquiry);

  router.post('/:gateway/initiate', paymentGatewayAuth, initiatePayment);

  router.post('/:gateway/confirm', paymentGatewayAuth, confirmPayment);
  router.post('/:gateway/payment', paymentGatewayAuth, confirmPayment);
  router.post('/:gateway/recharge', paymentGatewayAuth, confirmPayment);
  router.post('/:gateway/renew', paymentGatewayAuth, confirmPayment);

  router.post('/:gateway/validate', paymentGatewayAuth, validateOrCheckStatus);
  router.post('/:gateway/status', paymentGatewayAuth, validateOrCheckStatus);
  router.get('/:gateway/status/:reference_code', paymentGatewayAuth, validateOrCheckStatus);

  return router;
};

const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const controller = require('../controllers/network-operations.controller');

module.exports = prisma => {
  const router = express.Router();
  router.use((req, _res, next) => { req.prisma = prisma; next(); });
  router.use(isAuthenticated(prisma));
  const canView = checkAnyPermission(['dashboard_view', 'devices_read', 'devices_view', 'olt_read']);
  const canManage = checkAnyPermission(['devices_update', 'devices_configure', 'olt_update', 'settings_update', 'dashboard_view']);

  router.get('/dashboard', canView, controller.dashboard);
  router.get('/onts', checkAnyPermission(['olt_read', 'customers_read', 'devices_read', 'devices_view']), controller.onts);
  router.get('/topology', canView, controller.topology);
  router.post('/topology/links', canManage, controller.addTopologyLink);
  router.delete('/topology/links/:linkId', canManage, controller.removeTopologyLink);
  router.put('/topology/positions', canManage, controller.updateTopologyPositions);
  return router;
};

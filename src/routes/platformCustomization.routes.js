const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const controller = require('../controllers/platformCustomization.controller');

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);

  router.get('/active', auth, controller.getActiveCustomization);
  router.get('/', auth, controller.getAdminCustomization);
  router.put('/', auth, controller.saveAdminCustomization);

  return router;
};

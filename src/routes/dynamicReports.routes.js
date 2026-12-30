const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const controller = require('../controllers/dynamicReports.controller');

function requirePlatformSuperAdmin(req, res, next) {
  if (!req.user?.isPlatformSuperAdmin) {
    return res.status(403).json({
      error: 'Access denied: Dynamic Custom Reports are strictly restricted to Software Team Super Admin.'
    });
  }
  return next();
}

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);

  router.use(auth, requirePlatformSuperAdmin);

  router.get('/metadata', controller.getMetadata);
  router.get('/templates', controller.listTemplates);
  router.post('/templates', controller.createTemplate);
  router.put('/templates/:id', controller.updateTemplate);
  router.delete('/templates/:id', controller.deleteTemplate);
  router.post('/execute', controller.executeAdHoc);
  router.get('/templates/:id/run', controller.runTemplate);

  return router;
};

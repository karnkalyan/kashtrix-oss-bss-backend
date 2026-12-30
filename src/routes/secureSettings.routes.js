const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const {
  truncateDatabase,
  downloadBackup,
  getBackupSchedule,
  saveBackupSchedule,
  sendBackupNow,
  listLocalBackups,
  downloadLocalBackup,
  deleteLocalBackup,
  listSyncedAccountingInvoices,
  revalidateAccountingInvoices,
  tempPushAllSyncedNepurixInvoices,
  revalidateAccountingCustomers,
  getChangeHistory,
  redoChangeHistoryAction,
  revertChangeHistoryAction,
  getPublicThemeTemplate,
  getThemeTemplate,
  saveThemeTemplate
} = require('../controllers/secureSettings.controller');

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);

  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  router.post('/truncate', auth, truncateDatabase);
  router.get('/backup/download', auth, downloadBackup);
  router.get('/backup/schedule', auth, getBackupSchedule);
  router.put('/backup/schedule', auth, saveBackupSchedule);
  router.post('/backup/send-now', auth, sendBackupNow);
  router.get('/backup/local', auth, listLocalBackups);
  router.get('/backup/local/:filename', auth, downloadLocalBackup);
  router.delete('/backup/local/:filename', auth, deleteLocalBackup);
  router.get('/accounting/synced-invoices', auth, listSyncedAccountingInvoices);
  router.post('/accounting/revalidate', auth, revalidateAccountingInvoices);
  router.post('/accounting/temp-push-all-nepurix', auth, tempPushAllSyncedNepurixInvoices);
  router.get('/accounting/temp-push-all-nepurix', auth, tempPushAllSyncedNepurixInvoices);
  router.post('/accounting/revalidate-customers', auth, revalidateAccountingCustomers);
  router.get('/change-history', auth, getChangeHistory);
  router.post('/change-history/:id/redo', auth, redoChangeHistoryAction);
  router.post('/change-history/:id/revert', auth, revertChangeHistoryAction);

  // Public & authenticated UI theme template settings
  router.get('/theme-template/public', getPublicThemeTemplate);
  router.get('/theme-template', auth, getThemeTemplate);
  router.put('/theme-template', auth, saveThemeTemplate);

  return router;
};

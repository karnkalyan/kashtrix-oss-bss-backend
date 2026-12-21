const express = require('express');
const router = express.Router();
const reportController = require('../controllers/report.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);
    const canGeneral = checkAnyPermission(['nav_reports_general']);
    const canCollection = checkAnyPermission(['nav_reports_collection']);
    const canInvoices = checkAnyPermission(['nav_reports_invoices']);

    router.get('/tasks', auth, canGeneral, reportController.getTasksReport);
    router.get('/tickets', auth, canGeneral, reportController.getTicketsReport);
    router.get('/inventory', auth, canGeneral, reportController.getInventoryReport);
    router.get('/drums', auth, canGeneral, reportController.getDrumsReport);
    router.get('/users', auth, canGeneral, reportController.getUsersPerformanceReport);
    router.get('/user-activity', auth, canGeneral, reportController.getUserActivityLogsReport);
    router.get('/full-settlements', auth, canGeneral, reportController.getFullSettlementsReport);
    router.get('/branches', auth, canGeneral, reportController.getBranchesReport);
    router.get('/leads', auth, canGeneral, reportController.getLeadsReport);
    router.get('/customers', auth, canGeneral, reportController.getCustomersReport);
    router.get('/yeastar-logs', auth, canGeneral, reportController.getYeastarLogsReport);
    router.get('/asterisk-logs', auth, canGeneral, reportController.getAsteriskLogsReport);
    router.get('/sms-logs', auth, canGeneral, reportController.getSmsLogsReport);
    router.get('/external-payments', auth, canGeneral, reportController.getExternalPaymentsReport);
    router.get('/collections', auth, canCollection, reportController.getCollectionsReport);
    router.get('/recharges', auth, canCollection, reportController.getCollectionsReport);
    router.get('/invoices', auth, canInvoices, reportController.getInvoicesReport);
    router.get('/overview', auth, canGeneral, reportController.getOverviewReport);

    return router;
};

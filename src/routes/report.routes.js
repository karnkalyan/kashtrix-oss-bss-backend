const express = require('express');
const router = express.Router();
const reportController = require('../controllers/report.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { getStoredCustomizationCached } = require('../controllers/platformCustomization.controller');

function checkPermittedReport(prisma, reportKey, pagePaths = ['/reports']) {
    return async (req, res, next) => {
        try {
            req.reportKey = reportKey;
            if (req.user?.isPlatformSuperAdmin) return next();
            const cfg = await getStoredCustomizationCached(prisma, req.ispId);
            req.platformCustomization = cfg;

            const hiddenPages = Array.isArray(cfg.hiddenPages) ? cfg.hiddenPages : [];
            if (pagePaths.some((p) => hiddenPages.includes(p))) {
                return res.status(403).json({ error: 'This report page has been disabled by Platform Setup.' });
            }
            const permitted = cfg.permittedPageItems?.reports;
            if (Array.isArray(permitted) && permitted.length > 0 && reportKey !== 'overview' && !permitted.includes(reportKey)) {
                return res.status(403).json({ error: `Report type '${reportKey}' is not permitted.` });
            }
            const fmt = String(req.query?.format || '').toLowerCase();
            if (fmt && fmt !== 'json') {
                const disabledPerms = new Set((cfg.disabledPermissions || []).map((p) => String(p).toLowerCase()));
                if (disabledPerms.has('export_data')) {
                    return res.status(403).json({ error: 'Data export has been disabled by Platform Setup.' });
                }
            }
            return next();
        } catch {
            return next();
        }
    };
}

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);
    const canGeneral = checkAnyPermission(['nav_reports_general']);
    const canCollection = checkAnyPermission(['nav_reports_collection']);
    const canInvoices = checkAnyPermission(['nav_reports_invoices']);

    router.get('/tasks', auth, canGeneral, checkPermittedReport(prisma, 'tasks', ['/reports']), reportController.getTasksReport);
    router.get('/tickets', auth, canGeneral, checkPermittedReport(prisma, 'tickets', ['/reports']), reportController.getTicketsReport);
    router.get('/inventory', auth, canGeneral, checkPermittedReport(prisma, 'inventory', ['/reports']), reportController.getInventoryReport);
    router.get('/drums', auth, canGeneral, checkPermittedReport(prisma, 'drums', ['/reports']), reportController.getDrumsReport);
    router.get('/users', auth, canGeneral, checkPermittedReport(prisma, 'users', ['/reports']), reportController.getUsersPerformanceReport);
    router.get('/user-activity', auth, canGeneral, checkPermittedReport(prisma, 'user-activity', ['/reports']), reportController.getUserActivityLogsReport);
    router.get('/full-settlements', auth, canGeneral, checkPermittedReport(prisma, 'full-settlements', ['/reports']), reportController.getFullSettlementsReport);
    router.get('/branches', auth, canGeneral, checkPermittedReport(prisma, 'branches', ['/reports']), reportController.getBranchesReport);
    router.get('/leads', auth, canGeneral, checkPermittedReport(prisma, 'leads', ['/reports']), reportController.getLeadsReport);
    router.get('/customers', auth, canGeneral, checkPermittedReport(prisma, 'customers', ['/reports']), reportController.getCustomersReport);
    router.get('/yeastar-logs', auth, canGeneral, checkPermittedReport(prisma, 'yeastar-logs', ['/reports']), reportController.getYeastarLogsReport);
    router.get('/asterisk-logs', auth, canGeneral, checkPermittedReport(prisma, 'asterisk-logs', ['/reports']), reportController.getAsteriskLogsReport);
    router.get('/sms-logs', auth, canGeneral, checkPermittedReport(prisma, 'sms-logs', ['/reports']), reportController.getSmsLogsReport);
    router.get('/external-payments', auth, canGeneral, checkPermittedReport(prisma, 'external-payments', ['/reports']), reportController.getExternalPaymentsReport);
    router.get('/collections', auth, canCollection, checkPermittedReport(prisma, 'collections', ['/reports/collection', '/reports']), reportController.getCollectionsReport);
    router.get('/recharges', auth, canCollection, checkPermittedReport(prisma, 'collections', ['/reports/collection', '/reports']), reportController.getCollectionsReport);
    router.get('/wallet-transactions', auth, canCollection, checkPermittedReport(prisma, 'wallet-transactions', ['/reports', '/reports/collection']), reportController.getWalletTransactionsReport);
    router.get('/invoices', auth, canInvoices, checkPermittedReport(prisma, 'invoices', ['/reports/invoices', '/reports']), reportController.getInvoicesReport);
    router.get('/overview', auth, canGeneral, checkPermittedReport(prisma, 'overview', ['/reports']), reportController.getOverviewReport);

    return router;
};

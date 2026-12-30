const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const inventoryController = require('../controllers/inventory.controller');
const inventoryUsageController = require('../controllers/inventoryUsage.controller');
const stockFlowController = require('../controllers/stockFlow.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

const usageUploadDir = path.resolve(__dirname, '../../uploads/item-usage');
if (!fs.existsSync(usageUploadDir)) {
    fs.mkdirSync(usageUploadDir, { recursive: true });
}

const usageUpload = multer({
    storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, usageUploadDir),
        filename: (_req, file, cb) => {
            const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
            cb(null, `usage-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
        }
    }),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (String(file.mimetype || '').startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Only image files are allowed'));
        }
    }
});

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);

    router.get('/usage-records', auth, checkAnyPermission(['inventory_usage_read', 'inventory_read', 'nav_inventory_usage']), inventoryUsageController.listUsageRecords);
    router.get('/usage-records/eligible-items', auth, checkAnyPermission(['inventory_usage_read', 'inventory_usage_create', 'inventory_read']), inventoryUsageController.listEligibleUsageItems);
    router.post('/usage-records', auth, checkAnyPermission(['inventory_usage_create', 'inventory_read', 'inventory_manage']), usageUpload.single('image'), inventoryUsageController.createUsageRecord);
    router.put('/usage-records/:id/approve', auth, checkAnyPermission(['inventory_usage_approve', 'inventory_manage']), inventoryUsageController.approveUsageRecord);
    router.put('/usage-records/:id/reject', auth, checkAnyPermission(['inventory_usage_approve', 'inventory_manage']), inventoryUsageController.rejectUsageRecord);

    // Stock Requisition, Stock Out / Issue, and Stock Receive routes (must appear before /:itemId routes)
    router.get('/stock-flow/context', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_inventory_stock_out', 'nav_inventory_stock_receive', 'nav_finance_requests', 'inventory_read', 'billing_read']), stockFlowController.getStockFlowContext);
    router.post('/stock-flow/resolve-batches', auth, checkAnyPermission(['nav_inventory_stock_out', 'nav_inventory_stock_receive', 'inventory_read', 'inventory_manage']), stockFlowController.resolveBatchesForIssue);
    router.get('/requisitions', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_finance_requests', 'inventory_read', 'billing_read']), stockFlowController.listRequisitions);
    router.get('/requisitions/:id', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_inventory_stock_out', 'nav_finance_requests', 'inventory_read', 'billing_read']), stockFlowController.getRequisitionById);
    router.post('/requisitions', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_finance_requests', 'inventory_read', 'inventory_manage', 'billing_read', 'branches_read']), stockFlowController.createRequisition);
    router.put('/requisitions/:id', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_finance_requests', 'inventory_read', 'inventory_manage', 'billing_read']), stockFlowController.updateRequisition);
    router.delete('/requisitions/:id', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_finance_requests', 'inventory_manage', 'billing_update']), stockFlowController.deleteRequisition);
    router.post('/requisitions/:id/action', auth, checkAnyPermission(['nav_inventory_requisition', 'nav_finance_requests', 'finance_request_approvals', 'inventory_manage', 'billing_update']), stockFlowController.actionRequisition);

    router.get('/stock-issues', auth, checkAnyPermission(['nav_inventory_stock_out', 'nav_inventory_stock_receive', 'inventory_read', 'inventory_manage']), stockFlowController.listStockIssues);
    router.get('/stock-issues/:id', auth, checkAnyPermission(['nav_inventory_stock_out', 'nav_inventory_stock_receive', 'inventory_read', 'inventory_manage']), stockFlowController.getStockIssueById);
    router.post('/stock-issues', auth, checkAnyPermission(['nav_inventory_stock_out', 'inventory_manage']), stockFlowController.createStockIssue);
    router.get('/stock-receives', auth, checkAnyPermission(['nav_inventory_stock_receive', 'nav_inventory_stock_out', 'inventory_read']), (req, res, next) => {
        req.query.direction = 'RECEIVE';
        return stockFlowController.listStockIssues(req, res, next);
    });
    router.post('/stock-issues/:id/receive', auth, checkAnyPermission(['nav_inventory_stock_receive', 'inventory_read', 'inventory_manage']), stockFlowController.receiveStockIssue);

    router.get('/', auth, checkPermission('inventory_read'), inventoryController.listInventoryItems);
    router.get('/item-groups', auth, checkPermission('inventory_read'), inventoryController.listInventoryItemGroups);
    router.get('/batches', auth, checkPermission('inventory_read'), inventoryController.listAllInventoryBatches);
    router.post('/sync-accounting', auth, checkPermission('inventory_manage'), inventoryController.syncItemsFromAccounting);
    router.post('/revalidate-accounting', auth, checkPermission('inventory_manage'), inventoryController.revalidateAccountingItems);
    router.get('/assigned/me', auth, inventoryController.listMyAssignedInventory);
    router.post('/assigned/me/return', auth, inventoryController.returnMyAssignedDevice);
    router.post('/', auth, checkPermission('inventory_manage'), inventoryController.addInventoryItem);
    router.put('/:itemId', auth, checkPermission('inventory_manage'), inventoryController.updateInventoryItem);
    router.delete('/:itemId', auth, checkPermission('inventory_manage'), inventoryController.deleteInventoryItem);
    router.get('/:itemId/logs', auth, checkPermission('inventory_read'), inventoryController.getItemLogs);
    router.get('/batches/:batchId/logs', auth, checkPermission('inventory_read'), inventoryController.getBatchLogs);
    router.put('/:itemId/transfer', auth, checkPermission('inventory_manage'), inventoryController.transferItem);
    router.post('/bulk-import', auth, checkPermission('inventory_manage'), inventoryController.bulkAddInventoryItems);
    router.post('/bulk-transfer', auth, checkPermission('inventory_manage'), inventoryController.bulkTransferItems);
    router.put('/:itemId/return', auth, checkPermission('inventory_return_to_stock'), inventoryController.returnItem);
    router.post('/:itemId/return', auth, checkPermission('inventory_return_to_stock'), inventoryController.returnItem);
    router.put('/:itemId/assign', auth, checkAnyPermission(['inventory_manage', 'inventory_usage_approve']), inventoryController.assignInventoryItem);
    router.get('/:itemId/batches', auth, checkAnyPermission(['inventory_read', 'inventory_manage', 'customer_create', 'customer_update']), inventoryController.getItemBatches);
    router.post('/:itemId/batches', auth, checkPermission('inventory_manage'), inventoryController.createLocalItemBatch);
    router.post('/:itemId/batches/sync', auth, checkPermission('inventory_manage'), inventoryController.syncItemBatches);
    router.put('/batches/:batchId/assign', auth, checkAnyPermission(['inventory_manage', 'inventory_usage_approve', 'inventory_return_to_stock']), inventoryController.assignItemBatch);
    router.post('/batches/:batchId/return', auth, checkAnyPermission(['inventory_manage', 'inventory_usage_approve', 'inventory_return_to_stock', 'inventory_read']), inventoryController.returnItemBatch);
    router.put('/batches/:batchId', auth, checkAnyPermission(['inventory_manage', 'inventory_usage_approve']), inventoryController.updateItemBatch);

    return router;
};

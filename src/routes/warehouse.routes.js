const express = require('express');
const router = express.Router();
const warehouseController = require('../controllers/warehouse.controller');
const stockRequisitionController = require('../controllers/stock-requisition.controller');
const deliveryChallanController = require('../controllers/delivery-challan.controller');
const stockReconciliationController = require('../controllers/stock-reconciliation.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);

    // ==========================================
    // Warehouses & Zones
    // ==========================================
    router.get('/stats', auth, warehouseController.getWarehouseStats);
    router.get('/', auth, warehouseController.listWarehouses);
    router.get('/:id/stock', auth, warehouseController.getWarehouseStock);
    router.get('/:id', auth, warehouseController.getWarehouse);
    router.post('/', auth, warehouseController.createWarehouse);
    router.put('/:id', auth, warehouseController.updateWarehouse);
    router.delete('/:id', auth, warehouseController.deleteWarehouse);

    // ==========================================
    // Requisitions & Approvals Flow
    // ==========================================
    router.get('/requisitions/list', auth, stockRequisitionController.listRequisitions);
    router.get('/requisitions/:id', auth, stockRequisitionController.getRequisition);
    router.post('/requisitions', auth, stockRequisitionController.createRequisition);
    router.put('/requisitions/:id/approve', auth, stockRequisitionController.approveRequisition);
    router.put('/requisitions/:id/reject', auth, stockRequisitionController.rejectRequisition);
    router.put('/requisitions/:id/dispatch', auth, stockRequisitionController.dispatchRequisition);
    router.put('/requisitions/:id/acknowledge', auth, stockRequisitionController.acknowledgeReceipt);

    // ==========================================
    // Delivery Challans & Proforma
    // ==========================================
    router.get('/challans/list', auth, deliveryChallanController.listChallans);
    router.get('/challans/:id', auth, deliveryChallanController.getChallan);
    router.post('/challans', auth, deliveryChallanController.createDirectChallan);
    router.put('/challans/:id/status', auth, deliveryChallanController.updateChallanStatus);

    // ==========================================
    // Stock Reconciliation & Returns
    // ==========================================
    router.get('/reconciliations/list', auth, stockReconciliationController.listReconciliations);
    router.get('/reconciliations/:id', auth, stockReconciliationController.getReconciliation);
    router.post('/reconciliations/return', auth, stockReconciliationController.createReturnFromField);
    router.post('/reconciliations/audit', auth, stockReconciliationController.createPhysicalAudit);

    return router;
};

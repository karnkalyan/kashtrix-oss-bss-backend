const express = require('express');
const {
    updatePaymentMode,
    extendSubscription,
    togglePause,
    addAdjustmentItem,
    updateAdjustmentItem,
    removeAdjustmentItem,
    toggleOrderOnlineApproval,
    recalculateOrder,
    updateCustomerDropWire,
    cancelInvoice,
    getCancelInvoicePreview,
    updateOrderDates,
    applyDiscount,
    fullSettleFirstInvoice,
    payOrder,
    syncOrderBilling,
    renewSubscription,
    createCustomInvoice,
    generateManualInvoice,
    getBillingStats,
    listInvoices,
    getInvoiceSummary,
    getOrderAccountingLogs,
    listInvoiceRanges,
    createInvoiceRange,
    toggleInvoiceRange,
    deleteInvoiceRange,
    listFiscalYears,
    createFiscalYear,
    updateFiscalYear,
    listPaymentMethods,
    savePaymentMethod
    ,syncInvoiceToAccounting
    ,markOrderAsCredit
} = require('../controllers/billing.controller');

const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

module.exports = (prisma) => {
    const router = express.Router();

    // Attach prisma client to req
    router.use((req, res, next) => { req.prisma = prisma; next(); });

    // Apply isAuthenticated globally for billing routes
    router.use(isAuthenticated(prisma));

    router.post('/extend', checkAnyPermission(['billing_update', 'customer_update', 'sub_set_expiry_date', 'sub_extend_subscription', 'sub_special_grace', 'sub_normal_grace']), extendSubscription);
    router.post('/pause-play', checkAnyPermission(['billing_update', 'customer_update']), togglePause);
    router.post('/adjustments/add', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'finance_edit_paid_invoice_items']), addAdjustmentItem);
    router.post('/adjustments/update', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'finance_edit_paid_invoice_items']), updateAdjustmentItem);
    router.put('/adjustments/:detailId', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'finance_edit_paid_invoice_items']), updateAdjustmentItem);
    router.post('/adjustments/remove', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'finance_edit_paid_invoice_items']), removeAdjustmentItem);
    router.post('/orders/:orderId/approve-payment', checkPermission('billing_update'), toggleOrderOnlineApproval);
    router.post('/orders/:orderId/recalculate', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'finance_edit_paid_invoice_items']), recalculateOrder);
    router.post('/orders/:orderId/cancel', checkAnyPermission(['finance_cancel_invoice', 'sub_revert_cancel_invoice']), cancelInvoice);
    router.post('/customers/:customerId/drop-wire', checkAnyPermission(['billing_update', 'finance_adjust_amount', 'customer_update', 'customer_edit_profile']), updateCustomerDropWire);
    router.post('/adjustments/discount', checkAnyPermission(['finance_enable_discount_in_invoice', 'finance_discount_up_to_50', 'finance_discount_up_to_60', 'finance_discount_up_to_70', 'finance_discount_up_to_80', 'finance_discount_up_to_90', 'finance_discount_100_no_invoice']), applyDiscount);
    router.post('/invoices/discount', checkAnyPermission(['finance_enable_discount_in_invoice', 'finance_discount_up_to_50', 'finance_discount_up_to_60', 'finance_discount_up_to_70', 'finance_discount_up_to_80', 'finance_discount_up_to_90', 'finance_discount_100_no_invoice']), applyDiscount);
    router.post('/orders/:orderId/full-settlement', checkAnyPermission(['finance_first_invoice_full_settlement', 'finance_discount_100_no_invoice']), fullSettleFirstInvoice);
    router.post('/pay', checkPermission('billing_update'), payOrder);
    router.post('/pay-order/:orderId', checkPermission('billing_update'), payOrder);
    router.get('/orders/:orderId/cancel-preview', checkAnyPermission(['billing_update', 'finance_cancel_invoice', 'sub_revert_cancel_invoice']), getCancelInvoicePreview);
    router.put('/orders/:orderId/dates', checkAnyPermission(['sub_adjust_order_dates']), updateOrderDates);
    router.post('/orders/:orderId/sync-billing', checkAnyPermission(['billing_update', 'sub_renew', 'customer_update']), syncOrderBilling);
    router.post('/create-custom-invoice', checkPermission('billing_create'), createCustomInvoice);
    router.post('/update-payment-mode', checkPermission('billing_update'), updatePaymentMode);
    router.post('/renew', checkAnyPermission(['billing_create', 'billing_read_self', 'customer_read']), renewSubscription);
    router.post('/generate-manual', checkPermission('billing_create'), generateManualInvoice);
    router.get('/stats', checkPermission('billing_read'), getBillingStats);

    // New Invoices endpoints
    router.get('/invoices', checkAnyPermission(['billing_read', 'billing_read_self']), listInvoices);
    router.get('/invoices/summary', checkAnyPermission(['billing_read', 'billing_read_self']), getInvoiceSummary);
    router.post('/invoices/:id/sync-accounting', checkPermission('billing_update'), syncInvoiceToAccounting);
    router.get('/orders/:orderId/accounting-logs', checkAnyPermission(['billing_read', 'billing_read_self']), getOrderAccountingLogs);
    router.get('/invoices/:id/accounting-logs', checkAnyPermission(['billing_read', 'billing_read_self']), getOrderAccountingLogs);
    router.post('/invoices/:id/mark-credit', checkPermission('billing_update'), markOrderAsCredit);
    router.post('/orders/:orderId/mark-credit', checkPermission('billing_update'), markOrderAsCredit);

    // New Invoice Range allocation endpoints
    router.get('/invoice-ranges', checkAnyPermission(['billing_read', 'billing_read_self']), listInvoiceRanges);
    router.post('/invoice-ranges', checkPermission('billing_update'), createInvoiceRange);
    router.patch('/invoice-ranges/:id', checkPermission('billing_update'), toggleInvoiceRange);
    router.delete('/invoice-ranges/:id', checkPermission('billing_update'), deleteInvoiceRange);
    router.get('/fiscal-years', checkAnyPermission(['billing_read', 'billing_create', 'billing_read_self']), listFiscalYears);
    router.post('/fiscal-years', checkPermission('billing_update'), createFiscalYear);
    router.patch('/fiscal-years/:id', checkPermission('billing_update'), updateFiscalYear);
    router.get('/payment-methods', checkAnyPermission(['billing_read', 'billing_create', 'billing_read_self']), listPaymentMethods);
    router.post('/payment-methods', checkPermission('billing_update'), savePaymentMethod);
    router.patch('/payment-methods/:id', checkPermission('billing_update'), savePaymentMethod);

    return router;
}

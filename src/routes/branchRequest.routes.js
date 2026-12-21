const express = require('express');
const router = express.Router();
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const {
    createRequest,
    listRequests,
    approveRejectRequest
} = require('../controllers/branchRequest.controller');

module.exports = (prisma) => {
    // Attach prisma to request
    router.use((req, res, next) => {
        req.prisma = prisma;
        next();
    });

    router.use(isAuthenticated(prisma));

    router.get('/', checkAnyPermission(['nav_finance_requests', 'finance_request_approvals', 'billing_read', 'billing_update', 'inventory_read', 'branches_read']), listRequests);
    router.post('/', checkAnyPermission(['nav_finance_requests', 'billing_create', 'billing_update', 'billing_read', 'inventory_read', 'branches_read']), createRequest);
    router.post('/:id/action', checkAnyPermission(['nav_finance_requests', 'finance_request_approvals', 'billing_update']), approveRejectRequest);

    return router;
};

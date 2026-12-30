const { computeExpiryFromBase } = require('../utils/dateHelper');
const { createSystemNotification } = require('../utils/notificationHelper');

function isAdminOrGlobalReviewer(user) {
    if (user?.isPlatformSuperAdmin) return true;
    const roleStr = typeof user?.role === 'string' ? user.role : (user?.role?.name || '');
    const roleName = String(roleStr || '').trim().toLowerCase();
    if (!roleName) return false;
    if (roleName.includes('branch')) return false;
    return (
        roleName === 'administrator' ||
        roleName === 'admin' ||
        roleName === 'isp_admin' ||
        roleName === 'isp admin' ||
        roleName === 'super admin' ||
        roleName === 'superadmin' ||
        roleName === 'super_admin' ||
        roleName.startsWith('global ') ||
        roleName.startsWith('global_') ||
        roleName.includes('global')
    );
}

async function createRequest(req, res, next) {
    const prisma = req.prisma;
    const { customerId, branchId: bodyBranchId, type, details, reason } = req.body || {};
    try {
        const normalizedType = String(type || '').trim().toUpperCase();
        if (!normalizedType || !details) {
            return res.status(400).json({ error: 'type and details are required' });
        }

        const isCustomerScoped = normalizedType === 'DISCOUNT' || normalizedType === 'PACKAGE_CHANGE';
        if (isCustomerScoped && !customerId) {
            return res.status(400).json({ error: 'customerId is required for discount or package change requests' });
        }

        let customer = null;
        if (customerId) {
            customer = await prisma.customer.findFirst({
                where: { id: Number(customerId), isDeleted: false, ispId: req.ispId }
            });
            if (!customer) return res.status(404).json({ error: 'Customer not found' });
        }

        const resolvedBranchId = req.branchId
            ? Number(req.branchId)
            : (bodyBranchId ? Number(bodyBranchId) : (customer?.subBranchId || customer?.branchId || req.user?.branchId || null));

        if (!resolvedBranchId) {
            return res.status(400).json({ error: 'Target branch is required for this request' });
        }

        const branch = await prisma.Branch.findFirst({
            where: { id: Number(resolvedBranchId), ispId: req.ispId, isDeleted: false },
            select: { id: true, name: true }
        });
        if (!branch) return res.status(404).json({ error: 'Branch not found' });

        const request = await prisma.branchRequest.create({
            data: {
                ispId: req.ispId,
                branchId: branch.id,
                customerId: customer ? Number(customerId) : null,
                type: normalizedType,
                status: 'PENDING',
                details: typeof details === 'string' ? details : JSON.stringify(details),
                reason: reason || '',
                requestedBy: req.user.id
            }
        });

        // Notify Admin and ALL Global user roles in the ISP
        try {
            const wsManager = req.app.get('webSocketManager');
            const ispUsers = await prisma.user.findMany({
                where: { ispId: req.ispId, isDeleted: false },
                select: { id: true, role: { select: { name: true } } }
            });
            const recipients = ispUsers.filter(u => isAdminOrGlobalReviewer(u) && u.id !== req.user.id);
            const requesterName = req.user?.name || req.user?.email || `User #${req.user.id}`;
            const typeLabel = normalizedType.replace(/_/g, ' ');
            await Promise.all(recipients.map(u =>
                createSystemNotification(prisma, {
                    userId: u.id,
                    ispId: req.ispId,
                    branchId: branch.id,
                    type: 'info',
                    title: `New Branch ${typeLabel} Request`,
                    description: `${branch.name} (${requesterName}) submitted a ${typeLabel} request${reason ? `: ${reason}` : ''}`,
                    link: '/finance/requests',
                    wsManager
                }).catch(() => null)
            ));
        } catch (notifErr) {
            console.warn('[BranchRequest] Notification dispatch warning:', notifErr.message);
        }

        res.status(201).json({ success: true, message: 'Request submitted successfully', request });
    } catch (err) {
        next(err);
    }
}

async function listRequests(req, res, next) {
    const prisma = req.prisma;
    try {
        const isGlobalReviewer = isAdminOrGlobalReviewer(req.user);

        const where = {
            ispId: req.ispId,
            ...(!isGlobalReviewer && req.branchId ? { branchId: req.branchId } : {})
        };

        const requests = await prisma.branchRequest.findMany({
            where,
            include: {
                branch: { select: { id: true, name: true, code: true, parentId: true } },
                customer: { include: { lead: true } }
            },
            orderBy: { createdAt: 'desc' }
        });

        // Resolve requestedBy / approvedBy user names manually
        const userIds = Array.from(new Set(
            requests.flatMap(r => [r.requestedBy, r.approvedBy].filter(Boolean))
        ));

        const users = userIds.length
            ? await prisma.user.findMany({
                where: { id: { in: userIds } },
                select: { id: true, name: true, email: true }
            })
            : [];

        const userMap = new Map(users.map(u => [u.id, u.name || u.email]));

        const results = requests.map(r => {
            let parsedDetails = {};
            try {
                parsedDetails = typeof r.details === 'string' ? JSON.parse(r.details) : (r.details || {});
            } catch {
                parsedDetails = { raw: r.details };
            }
            return {
                ...r,
                details: parsedDetails,
                requestedByName: userMap.get(r.requestedBy) || `User #${r.requestedBy}`,
                approvedByName: r.approvedBy ? (userMap.get(r.approvedBy) || `User #${r.approvedBy}`) : null
            };
        });

        res.json(results);
    } catch (err) {
        next(err);
    }
}

async function approveRejectRequest(req, res, next) {
    const prisma = req.prisma;
    const { id } = req.params;
    const { status, reason, autoCreditWallet = true } = req.body; // status: APPROVED or REJECTED

    try {
        if (!isAdminOrGlobalReviewer(req.user)) {
            return res.status(403).json({ error: 'Access denied: Only administrators and global users can approve or reject requests' });
        }

        const request = await prisma.branchRequest.findFirst({
            where: { id: Number(id), ispId: req.ispId }
        });

        if (!request) return res.status(404).json({ error: 'Request not found' });
        if (request.status !== 'PENDING') return res.status(400).json({ error: 'Request is already processed' });

        if (status === 'REJECTED') {
            const updated = await prisma.branchRequest.update({
                where: { id: request.id },
                data: {
                    status: 'REJECTED',
                    reason: reason || request.reason,
                    approvedBy: req.user.id
                }
            });
            return res.json({ success: true, message: 'Request rejected successfully', request: updated });
        }

        if (status !== 'APPROVED') {
            return res.status(400).json({ error: 'Invalid status. Must be APPROVED or REJECTED' });
        }

        const details = JSON.parse(request.details);

        if (request.type === 'PACKAGE_CHANGE') {
            const { newPackageId } = details;
            if (!newPackageId) return res.status(400).json({ error: 'Invalid request details: newPackageId is missing' });

            const customer = await prisma.customer.findFirst({
                where: { id: request.customerId, isDeleted: false, ispId: req.ispId },
                include: {
                    subscribedPkg: { include: { packagePlanDetails: true } },
                    customerSubscriptions: { where: { isActive: true }, take: 1, orderBy: { createdAt: 'desc' } }
                }
            });
            if (!customer) return res.status(404).json({ error: 'Customer not found' });

            const newPackage = await prisma.packagePrice.findFirst({
                where: { id: Number(newPackageId), isDeleted: false, ispId: req.ispId },
                include: { packagePlanDetails: true }
            });
            if (!newPackage) return res.status(404).json({ error: 'Requested package plan not found' });

            await prisma.$transaction(async (tx) => {
                await tx.customer.update({
                    where: { id: customer.id },
                    data: { subscribedPkgId: Number(newPackageId), assignedPkg: Number(newPackageId) }
                });

                const now = new Date();

                if (customer.customerSubscriptions.length > 0) {
                    const sub = customer.customerSubscriptions[0];
                    await tx.customerSubscription.update({
                        where: { id: sub.id },
                        data: {
                            packagePrice: { connect: { id: Number(newPackageId) } },
                            updatedAt: now
                        }
                    });
                } else {
                    const expiryDate = computeExpiryFromBase(String(newPackage.packageDuration || '1 Month'));
                    await tx.customerSubscription.create({
                        data: {
                            customer: { connect: { id: customer.id } },
                            packagePrice: { connect: { id: Number(newPackageId) } },
                            planStart: now,
                            planEnd: expiryDate,
                            isTrial: newPackage.isTrial || false,
                            isInvoicing: true,
                            isActive: true
                        }
                    });
                }
            });
        } 
        else if (request.type === 'DISCOUNT') {
            const { orderId, itemName, itemPrice } = details;
            if (!orderId || !itemName || itemPrice === undefined) {
                return res.status(400).json({ error: 'Invalid request details: orderId, itemName, or itemPrice is missing' });
            }

            const order = await prisma.customerOrderManagement.findUnique({
                where: { id: Number(orderId) },
                include: { items: true }
            });

            if (!order) return res.status(404).json({ error: 'Target order not found' });
            if (order.isPaid) return res.status(400).json({ error: 'Cannot apply adjustment to a paid order' });

            await prisma.$transaction(async (tx) => {
                const newItem = await tx.orderDetail.create({
                    data: {
                        orderId: order.id,
                        itemName,
                        itemPrice: parseFloat(itemPrice)
                    }
                });

                const totalAmount = order.totalAmount + newItem.itemPrice;

                await tx.customerOrderManagement.update({
                    where: { id: order.id },
                    data: { totalAmount }
                });
            });
        } else if (request.type === 'BALANCE_TOPUP') {
            const amount = Number(details?.amount || 0);
            if (!amount || isNaN(amount) || amount <= 0) {
                return res.status(400).json({ error: 'Invalid balance request amount' });
            }
            if (autoCreditWallet !== false) {
                const { ensureWalletSchemaBeforeTx } = require('../utils/walletHelper');
                await ensureWalletSchemaBeforeTx(prisma);
                const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;
                await prisma.$transaction(async (tx) => {
                    const targetBranch = await tx.Branch.findUnique({
                        where: { id: request.branchId },
                        select: { id: true, name: true, parentId: true, walletBalance: true }
                    });
                    if (!targetBranch) throw Object.assign(new Error('Target branch not found'), { statusCode: 404 });
                    const targetBefore = Number(targetBranch.walletBalance || 0);
                    const targetAfter = Math.round((targetBefore + amount) * 100) / 100;

                    if (targetBranch.parentId) {
                        const parentOrg = await tx.Branch.findUnique({
                            where: { id: targetBranch.parentId },
                            select: { id: true, name: true, walletBalance: true }
                        });
                        const parentBefore = Number(parentOrg?.walletBalance || 0);
                        if (!parentOrg || parentBefore < amount) {
                            throw Object.assign(
                                new Error(`Insufficient balance in parent organization "${parentOrg?.name || 'Parent'}". Available: NPR ${parentBefore}, Requested: NPR ${amount}.`),
                                { statusCode: 400 }
                            );
                        }
                        const parentAfter = Math.round((parentBefore - amount) * 100) / 100;
                        await tx.Branch.update({ where: { id: parentOrg.id }, data: { walletBalance: parentAfter } });
                        await tx.Branch.update({ where: { id: targetBranch.id }, data: { walletBalance: targetAfter } });
                        await tx.$executeRawUnsafe(
                            `INSERT INTO \`wallet_transactions\` (ispId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
                             VALUES (?, 'ORG_TO_BRANCH', 'ORGANIZATION', ?, 'BRANCH', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                            req.ispId, parentOrg.id, targetBranch.id, amount,
                            String(details?.paymentMethod || 'CASH').toUpperCase(),
                            details?.referenceNumber || `REQ-${request.id}`,
                            reason || details?.notes || `Approved balance request #${request.id} for ${targetBranch.name}`,
                            parentBefore, parentAfter, targetBefore, targetAfter,
                            req.user?.id || null, performerName
                        );
                    } else {
                        const ispRow = await tx.iSP.findUnique({
                            where: { id: req.ispId },
                            select: { id: true, walletBalance: true }
                        });
                        const companyBefore = Number(ispRow?.walletBalance || 0);
                        if (companyBefore < amount) {
                            throw Object.assign(
                                new Error(`Insufficient Company Main Account balance. Available: NPR ${companyBefore}, Requested: NPR ${amount}.`),
                                { statusCode: 400 }
                            );
                        }
                        const companyAfter = Math.round((companyBefore - amount) * 100) / 100;
                        await tx.iSP.update({ where: { id: req.ispId }, data: { walletBalance: companyAfter } });
                        await tx.Branch.update({ where: { id: targetBranch.id }, data: { walletBalance: targetAfter } });
                        await tx.$executeRawUnsafe(
                            `INSERT INTO \`wallet_transactions\` (ispId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
                             VALUES (?, 'COMPANY_TO_ORG', 'COMPANY', NULL, 'ORGANIZATION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                            req.ispId, targetBranch.id, amount,
                            String(details?.paymentMethod || 'CASH').toUpperCase(),
                            details?.referenceNumber || `REQ-${request.id}`,
                            reason || details?.notes || `Approved balance request #${request.id} for ${targetBranch.name}`,
                            companyBefore, companyAfter, targetBefore, targetAfter,
                            req.user?.id || null, performerName
                        );
                    }
                });
            }
        } else if (['DEVICE_REQUEST', 'MATERIAL_REQUEST', 'GENERAL', 'OTHER'].includes(request.type)) {
            // Approved as administrative/inventory requisition; fulfillment handled by admin/inventory team
        } else {
            return res.status(400).json({ error: 'Unsupported request type' });
        }

        const updated = await prisma.branchRequest.update({
            where: { id: request.id },
            data: {
                status: 'APPROVED',
                approvedBy: req.user.id,
                reason: reason || request.reason
            }
        });

        try {
            const wsManager = req.app.get('webSocketManager');
            if (request.requestedBy) {
                await createSystemNotification(prisma, {
                    userId: request.requestedBy,
                    ispId: req.ispId,
                    branchId: request.branchId,
                    type: 'success',
                    title: `Branch Request Approved (#${request.id})`,
                    description: `Your ${request.type.replace(/_/g, ' ')} request has been approved.`,
                    link: '/finance/requests',
                    wsManager
                }).catch(() => null);
            }
        } catch (_) {}

        res.json({ success: true, message: 'Request approved and processed successfully', request: updated });
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        next(err);
    }
}

module.exports = {
    createRequest,
    listRequests,
    approveRejectRequest
};

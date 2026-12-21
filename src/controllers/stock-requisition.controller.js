const crypto = require('crypto');

function generateReqNumber() {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `REQ-${dateStr}-${rand}`;
}

function generateChallanNumber() {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `DC-${dateStr}-${rand}`;
}

function generateProformaNumber() {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `PI-${dateStr}-${rand}`;
}

// Helper to attach user info to requisitions
async function attachUsers(prisma, requisitions) {
    const userIds = new Set();
    requisitions.forEach(r => {
        if (r.requestedById) userIds.add(r.requestedById);
        if (r.approvedById) userIds.add(r.approvedById);
        if (r.dispatchedById) userIds.add(r.dispatchedById);
    });

    if (userIds.size === 0) return requisitions;

    const users = await prisma.user.findMany({
        where: { id: { in: Array.from(userIds) } },
        select: { id: true, name: true, email: true }
    });

    const userMap = new Map(users.map(u => [u.id, u]));

    return requisitions.map(r => ({
        ...r,
        requestedBy: userMap.get(r.requestedById) || { id: r.requestedById, name: `User #${r.requestedById}` },
        approvedBy: r.approvedById ? (userMap.get(r.approvedById) || { id: r.approvedById, name: `User #${r.approvedById}` }) : null,
        dispatchedBy: r.dispatchedById ? (userMap.get(r.dispatchedById) || { id: r.dispatchedById, name: `User #${r.dispatchedById}` }) : null,
        warehouse: r.targetWarehouse || null
    }));
}

// List all requisitions with filtering
exports.listRequisitions = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const { status, priority, warehouseId, myRequestsOnly, search } = req.query;

        const where = {
            ispId,
            ...(status && status !== 'ALL' ? { status } : {}),
            ...(priority && priority !== 'ALL' ? { priority } : {}),
            ...(warehouseId ? { targetWarehouseId: parseInt(warehouseId) } : {}),
            ...(myRequestsOnly === 'true' ? { requestedById: req.user.id } : {})
        };

        if (search) {
            where.OR = [
                { requisitionNumber: { contains: search, mode: 'insensitive' } },
                { purpose: { contains: search, mode: 'insensitive' } },
                { notes: { contains: search, mode: 'insensitive' } }
            ];
        }

        const rawRequisitions = await prisma.stockRequisition.findMany({
            where,
            include: {
                targetWarehouse: {
                    select: { id: true, name: true, code: true, type: true, address: true }
                },
                destinationWarehouse: {
                    select: { id: true, name: true, code: true, type: true }
                },
                items: true,
                challans: {
                    select: {
                        id: true,
                        challanNumber: true,
                        proformaNumber: true,
                        status: true,
                        totalItems: true,
                        createdAt: true,
                        deliveredAt: true
                    }
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const requisitions = await attachUsers(prisma, rawRequisitions);

        const stats = {
            total: requisitions.length,
            pending: requisitions.filter(r => r.status === 'PENDING').length,
            approved: requisitions.filter(r => r.status === 'APPROVED').length,
            dispatched: requisitions.filter(r => r.status === 'DISPATCHED').length,
            received: requisitions.filter(r => r.status === 'RECEIVED').length,
            rejected: requisitions.filter(r => r.status === 'REJECTED').length
        };

        return res.json({ success: true, requisitions, stats });
    } catch (error) {
        console.error('[listRequisitions] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Get single requisition details
exports.getRequisition = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const id = parseInt(req.params.id);

        const requisition = await prisma.stockRequisition.findFirst({
            where: { id, ispId },
            include: {
                targetWarehouse: true,
                destinationWarehouse: true,
                items: true,
                challans: {
                    include: {
                        items: true
                    }
                }
            }
        });

        if (!requisition) {
            return res.status(404).json({ success: false, error: 'Requisition not found' });
        }

        const enriched = (await attachUsers(prisma, [requisition]))[0];

        return res.json({ success: true, requisition: enriched });
    } catch (error) {
        console.error('[getRequisition] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Create new requisition (Field Staff / Branch Staff)
exports.createRequisition = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const branchId = req.user?.branchId || null;
        const userId = req.user?.id;

        const {
            targetWarehouseId,
            destinationWarehouseId,
            priority = 'NORMAL',
            purpose,
            notes,
            items = []
        } = req.body;

        if (!targetWarehouseId) {
            return res.status(400).json({ success: false, error: 'Source Warehouse is required' });
        }

        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one item is required in requisition' });
        }

        const requisitionNumber = generateReqNumber();

        const requisition = await prisma.stockRequisition.create({
            data: {
                requisitionNumber,
                ispId,
                branchId,
                targetWarehouseId: parseInt(targetWarehouseId),
                destinationWarehouseId: destinationWarehouseId ? parseInt(destinationWarehouseId) : null,
                requestedById: userId,
                priority: ['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(priority) ? priority : 'NORMAL',
                purpose: purpose || 'Field Deployment / Installation',
                notes,
                status: 'PENDING',
                items: {
                    create: items.map(item => ({
                        itemType: item.itemType || 'ONU_ONT',
                        model: item.model || '',
                        requestedQty: parseInt(item.requestedQty || item.quantityRequested) || 1,
                        approvedQty: parseInt(item.requestedQty || item.quantityRequested) || 1,
                        dispatchedQty: 0,
                        unitPrice: parseFloat(item.unitPrice) || 0,
                        notes: item.notes || item.remarks || ''
                    }))
                }
            },
            include: {
                targetWarehouse: true,
                items: true
            }
        });

        return res.status(201).json({
            success: true,
            message: `Requisition ${requisitionNumber} created and forwarded to manager/admin for approval.`,
            requisition
        });
    } catch (error) {
        console.error('[createRequisition] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Approve requisition (Manager / Admin user)
exports.approveRequisition = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;
        const id = parseInt(req.params.id);

        const { approvalNotes, itemApprovals = [] } = req.body;

        const requisition = await prisma.stockRequisition.findFirst({
            where: { id, ispId },
            include: { items: true }
        });

        if (!requisition) {
            return res.status(404).json({ success: false, error: 'Requisition not found' });
        }

        if (requisition.status !== 'PENDING') {
            return res.status(400).json({
                success: false,
                error: `Requisition is already in '${requisition.status}' status and cannot be approved.`
            });
        }

        // Process item approved quantities
        for (const item of requisition.items) {
            const approval = itemApprovals.find(a => a.itemId === item.id);
            const approvedQty = approval !== undefined ? parseInt(approval.approvedQty) : item.requestedQty;

            await prisma.stockRequisitionItem.update({
                where: { id: item.id },
                data: {
                    approvedQty: Math.max(0, approvedQty),
                    notes: approval?.notes || item.notes
                }
            });
        }

        const updated = await prisma.stockRequisition.update({
            where: { id },
            data: {
                status: 'APPROVED',
                approvedById: userId,
                approvedAt: new Date(),
                approvalNotes: approvalNotes || 'Approved by Manager/Admin'
            },
            include: {
                targetWarehouse: true,
                items: true
            }
        });

        return res.json({
            success: true,
            message: `Requisition ${updated.requisitionNumber} has been APPROVED and forwarded to Warehouse for dispatch.`,
            requisition: updated
        });
    } catch (error) {
        console.error('[approveRequisition] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Reject requisition (Manager / Admin user)
exports.rejectRequisition = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;
        const id = parseInt(req.params.id);
        const { rejectionReason } = req.body;

        if (!rejectionReason) {
            return res.status(400).json({ success: false, error: 'Reason for rejection is required' });
        }

        const requisition = await prisma.stockRequisition.findFirst({
            where: { id, ispId }
        });

        if (!requisition) {
            return res.status(404).json({ success: false, error: 'Requisition not found' });
        }

        if (requisition.status !== 'PENDING') {
            return res.status(400).json({
                success: false,
                error: `Requisition is already in '${requisition.status}' status.`
            });
        }

        const updated = await prisma.stockRequisition.update({
            where: { id },
            data: {
                status: 'REJECTED',
                rejectedById: userId,
                rejectedAt: new Date(),
                approvalNotes: rejectionReason
            },
            include: {
                items: true
            }
        });

        return res.json({
            success: true,
            message: `Requisition ${updated.requisitionNumber} has been rejected.`,
            requisition: updated
        });
    } catch (error) {
        console.error('[rejectRequisition] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Dispatch requisition from Warehouse (Warehouse Staff)
exports.dispatchRequisition = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;
        const id = parseInt(req.params.id);

        const {
            driverName = '',
            driverPhone = '',
            vehicleNumber = '',
            deliveryMethod = 'HAND_DELIVERY',
            notes = '',
            itemDispatches = [] // [{ reqItemId, dispatchedQty, serialNumbers: [], macAddresses: [] }]
        } = req.body;

        const requisition = await prisma.stockRequisition.findFirst({
            where: { id, ispId },
            include: { items: true, targetWarehouse: true }
        });

        if (!requisition) {
            return res.status(404).json({ success: false, error: 'Requisition not found' });
        }

        if (requisition.status !== 'APPROVED') {
            return res.status(400).json({
                success: false,
                error: `Only approved requisitions can be dispatched. Current status: ${requisition.status}`
            });
        }

        const challanNumber = generateChallanNumber();
        const proformaNumber = generateProformaNumber();

        const result = await prisma.$transaction(async (tx) => {
            const challanItemsToCreate = [];
            const allocatedSerialNumbers = [];
            let totalItems = 0;

            for (const reqItem of requisition.items) {
                const dispatchInfo = itemDispatches.find(d => d.reqItemId === reqItem.id);
                const qtyToDispatch = dispatchInfo ? parseInt(dispatchInfo.dispatchedQty) : reqItem.approvedQty;
                const serials = dispatchInfo?.serialNumbers || [];
                const macs = dispatchInfo?.macAddresses || [];

                totalItems += qtyToDispatch;

                // Update requisition item
                await tx.stockRequisitionItem.update({
                    where: { id: reqItem.id },
                    data: {
                        dispatchedQty: qtyToDispatch,
                        allocatedSerials: serials.join(', ')
                    }
                });

                challanItemsToCreate.push({
                    itemType: reqItem.itemType,
                    itemName: `${reqItem.itemType} - ${reqItem.model || 'Standard'}`,
                    model: reqItem.model || '',
                    qty: qtyToDispatch,
                    serialNumber: serials.join(', '),
                    macAddress: macs.join(', '),
                    condition: 'Good',
                    remarks: dispatchInfo?.remarks || ''
                });

                serials.forEach(s => allocatedSerialNumbers.push(s));
            }

            // If serials were dispatched, update inventory items to ASSIGNED
            if (allocatedSerialNumbers.length > 0) {
                const foundItems = await tx.inventoryItem.findMany({
                    where: { serialNumber: { in: allocatedSerialNumbers }, ispId }
                });

                if (foundItems.length > 0) {
                    for (const fi of foundItems) {
                        await tx.inventoryItem.update({
                            where: { id: fi.id },
                            data: {
                                status: 'ASSIGNED_TO_USER',
                                userId: requisition.requestedById,
                                customerId: null,
                                updatedAt: new Date()
                            }
                        });

                        await tx.inventoryLog.create({
                            data: {
                                inventoryItemId: fi.id,
                                fromStatus: fi.status,
                                toStatus: 'ASSIGNED_TO_USER',
                                toEntityId: requisition.requestedById,
                                entityType: 'USER',
                                actionByUserId: userId,
                                note: `Dispatched via Challan ${challanNumber} for Requisition ${requisition.requisitionNumber}`
                            }
                        });
                    }
                }
            }

            // Create Delivery Challan
            const challan = await tx.deliveryChallan.create({
                data: {
                    challanNumber,
                    proformaNumber,
                    ispId,
                    requisitionId: requisition.id,
                    fromWarehouseId: requisition.targetWarehouseId,
                    toWarehouseId: requisition.destinationWarehouseId || null,
                    issuedToUserId: requisition.requestedById,
                    issuedByUserId: userId,
                    deliveryMethod,
                    vehicleNumber,
                    driverName,
                    driverPhone,
                    status: 'IN_TRANSIT',
                    totalItems,
                    notes,
                    items: {
                        create: challanItemsToCreate
                    }
                },
                include: { items: true }
            });

            // Update Requisition status
            const updatedReq = await tx.stockRequisition.update({
                where: { id: requisition.id },
                data: {
                    status: 'DISPATCHED',
                    dispatchedById: userId,
                    dispatchedAt: new Date()
                },
                include: {
                    targetWarehouse: true,
                    items: true,
                    challans: true
                }
            });

            return { challan, updatedReq };
        });

        return res.json({
            success: true,
            message: `Requisition dispatched successfully! Delivery Challan ${result.challan.challanNumber} and Proforma ${result.challan.proformaNumber} generated.`,
            challan: result.challan,
            requisition: result.updatedReq
        });
    } catch (error) {
        console.error('[dispatchRequisition] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Acknowledge receipt of dispatched goods (Field Staff / Requesting User)
exports.acknowledgeReceipt = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const id = parseInt(req.params.id);
        const { receiverRemarks = '', challanId } = req.body;

        const requisition = await prisma.stockRequisition.findFirst({
            where: { id, ispId }
        });

        if (!requisition) {
            return res.status(404).json({ success: false, error: 'Requisition not found' });
        }

        if (requisition.status !== 'DISPATCHED') {
            return res.status(400).json({
                success: false,
                error: `Only dispatched requisitions can be acknowledged. Current status: ${requisition.status}`
            });
        }

        await prisma.$transaction(async (tx) => {
            // Update requisition
            await tx.stockRequisition.update({
                where: { id },
                data: {
                    status: 'RECEIVED',
                    receivedAt: new Date()
                }
            });

            // Update delivery challans linked
            const challanFilter = challanId ? { id: parseInt(challanId) } : { requisitionId: id };
            await tx.deliveryChallan.updateMany({
                where: challanFilter,
                data: {
                    status: 'DELIVERED',
                    deliveredAt: new Date(),
                    receivedBySignature: receiverRemarks || 'Received by Field Staff'
                }
            });
        });

        return res.json({
            success: true,
            message: `Requisition ${requisition.requisitionNumber} receipt acknowledged and marked as RECEIVED.`
        });
    } catch (error) {
        console.error('[acknowledgeReceipt] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

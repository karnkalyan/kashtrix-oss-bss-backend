const crypto = require('crypto');

function generateReconciliationNumber() {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `REC-${dateStr}-${rand}`;
}

async function attachUsersToReconciliations(prisma, reconciliations) {
    const userIds = new Set();
    reconciliations.forEach(r => {
        if (r.conductedById) userIds.add(r.conductedById);
    });

    if (userIds.size === 0) return reconciliations;

    const users = await prisma.user.findMany({
        where: { id: { in: Array.from(userIds) } },
        select: { id: true, name: true, email: true }
    });

    const userMap = new Map(users.map(u => [u.id, u]));

    return reconciliations.map(r => ({
        ...r,
        conductedBy: userMap.get(r.conductedById) || { id: r.conductedById, name: `User #${r.conductedById}` }
    }));
}

// List reconciliations and audits
exports.listReconciliations = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const { type, status, warehouseId, search } = req.query;

        const where = {
            ispId,
            ...(type && type !== 'ALL' ? { type } : {}),
            ...(status && status !== 'ALL' ? { status } : {}),
            ...(warehouseId ? { warehouseId: parseInt(warehouseId) } : {})
        };

        if (search) {
            where.OR = [
                { reconciliationNumber: { contains: search, mode: 'insensitive' } },
                { notes: { contains: search, mode: 'insensitive' } }
            ];
        }

        const rawReconciliations = await prisma.stockReconciliation.findMany({
            where,
            include: {
                warehouse: {
                    select: { id: true, name: true, code: true, type: true, address: true }
                },
                items: true,
                challan: {
                    select: { id: true, challanNumber: true, proformaNumber: true }
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const reconciliations = await attachUsersToReconciliations(prisma, rawReconciliations);

        const stats = {
            total: reconciliations.length,
            returns: reconciliations.filter(r => r.type === 'RETURN_FROM_FIELD').length,
            audits: reconciliations.filter(r => r.type === 'PHYSICAL_AUDIT').length,
            completed: reconciliations.filter(r => r.status === 'COMPLETED').length
        };

        return res.json({ success: true, reconciliations, stats });
    } catch (error) {
        console.error('[listReconciliations] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Get single reconciliation with line items
exports.getReconciliation = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const id = parseInt(req.params.id);

        const reconciliation = await prisma.stockReconciliation.findFirst({
            where: { id, ispId },
            include: {
                warehouse: true,
                items: true,
                challan: true
            }
        });

        if (!reconciliation) {
            return res.status(404).json({ success: false, error: 'Reconciliation record not found' });
        }

        const enriched = (await attachUsersToReconciliations(prisma, [reconciliation]))[0];

        return res.json({ success: true, reconciliation: enriched });
    } catch (error) {
        console.error('[getReconciliation] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Return unused / faulty equipment from Field Staff to Warehouse (Reconciliation / Field Returns)
exports.createReturnFromField = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;

        const {
            warehouseId,
            fromUserId, // Technician/Field staff returning items
            notes = '',
            items = [] // [{ itemType, itemName, serialNumber, condition: 'Good'|'Faulty'|'Scrapped', returnReason }]
        } = req.body;

        if (!warehouseId) {
            return res.status(400).json({ success: false, error: 'Target Warehouse is required' });
        }

        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one item must be returned' });
        }

        const reconciliationNumber = generateReconciliationNumber();

        const result = await prisma.$transaction(async (tx) => {
            const reconciliationItems = [];

            for (const item of items) {
                const condition = item.condition === 'Faulty' ? 'Faulty' : (item.condition === 'Scrapped' ? 'Scrapped' : 'Good');
                const newStatus = condition === 'Faulty' ? 'FAULTY' : (condition === 'Scrapped' ? 'SCRAPPED' : 'IN_STOCK');

                let matchedItem = null;
                if (item.serialNumber) {
                    matchedItem = await tx.inventoryItem.findFirst({
                        where: {
                            serialNumber: item.serialNumber.trim(),
                            ispId
                        }
                    });

                    if (matchedItem) {
                        // Restock device back into target warehouse
                        await tx.inventoryItem.update({
                            where: { id: matchedItem.id },
                            data: {
                                status: newStatus,
                                warehouseId: parseInt(warehouseId),
                                userId: null,
                                customerId: null,
                                updatedAt: new Date()
                            }
                        });

                        // Add inventory log
                        await tx.inventoryLog.create({
                            data: {
                                inventoryItemId: matchedItem.id,
                                fromStatus: matchedItem.status,
                                toStatus: newStatus,
                                actionByUserId: userId,
                                note: `Returned via reconciliation ${reconciliationNumber}. Reason: ${item.returnReason || 'Field Return'}. Condition: ${condition}`
                            }
                        });
                    }
                }

                reconciliationItems.push({
                    inventoryItemId: matchedItem?.id || null,
                    itemType: item.itemType || matchedItem?.itemType || 'ONU_ONT',
                    itemName: item.itemName || matchedItem?.model || 'Equipment Return',
                    serialNumber: item.serialNumber || '',
                    expectedQty: 1,
                    actualQty: 1,
                    variance: 0,
                    condition,
                    returnReason: item.returnReason || 'Unused field stock returned',
                    actionTaken: condition === 'Faulty' ? 'SENT_FOR_RMA' : (condition === 'Scrapped' ? 'SCRAPPED' : 'RESTOCKED')
                });
            }

            const rec = await tx.stockReconciliation.create({
                data: {
                    reconciliationNumber,
                    ispId,
                    warehouseId: parseInt(warehouseId),
                    conductedById: userId,
                    type: 'RETURN_FROM_FIELD',
                    notes: `Returned by user ID: ${fromUserId || userId}. ${notes}`,
                    status: 'COMPLETED',
                    discrepancyCount: 0,
                    items: {
                        create: reconciliationItems
                    }
                },
                include: { items: true, warehouse: true }
            });

            return rec;
        });

        return res.status(201).json({
            success: true,
            message: `Return & Reconciliation ${result.reconciliationNumber} completed. Items restocked to warehouse.`,
            reconciliation: result
        });
    } catch (error) {
        console.error('[createReturnFromField] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Physical Warehouse Count Audit / Reconciliation
exports.createPhysicalAudit = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;

        const {
            warehouseId,
            notes = '',
            items = [] // [{ itemType, itemName, serialNumber, expectedQty, actualQty, condition, returnReason }]
        } = req.body;

        if (!warehouseId) {
            return res.status(400).json({ success: false, error: 'Warehouse is required' });
        }

        const reconciliationNumber = generateReconciliationNumber();

        let discrepancyCount = 0;
        const reconciliationItems = items.map(it => {
            const exp = parseInt(it.expectedQty) || 0;
            const act = parseInt(it.actualQty) || 0;
            const variance = act - exp;
            if (variance !== 0) discrepancyCount++;

            return {
                itemType: it.itemType || 'ONU_ONT',
                itemName: it.itemName || it.itemType,
                serialNumber: it.serialNumber || '',
                expectedQty: exp,
                actualQty: act,
                variance,
                condition: it.condition || 'Good',
                returnReason: it.returnReason || (variance === 0 ? 'Match' : 'Variance discovered during physical audit'),
                actionTaken: variance === 0 ? 'RESTOCKED' : (variance > 0 ? 'SURPLUS_LOGGED' : 'SHORTAGE_LOGGED')
            };
        });

        const rec = await prisma.stockReconciliation.create({
            data: {
                reconciliationNumber,
                ispId,
                warehouseId: parseInt(warehouseId),
                conductedById: userId,
                type: 'PHYSICAL_AUDIT',
                notes,
                status: 'COMPLETED',
                discrepancyCount,
                items: {
                    create: reconciliationItems
                }
            },
            include: { items: true, warehouse: true }
        });

        return res.status(201).json({
            success: true,
            message: `Physical audit ${rec.reconciliationNumber} completed. Discrepancy count: ${discrepancyCount}`,
            reconciliation: rec
        });
    } catch (error) {
        console.error('[createPhysicalAudit] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

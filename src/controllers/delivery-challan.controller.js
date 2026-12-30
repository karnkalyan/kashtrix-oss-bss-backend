const crypto = require('crypto');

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

async function attachUsersToChallans(prisma, challans) {
    const userIds = new Set();
    challans.forEach(c => {
        if (c.issuedToUserId) userIds.add(c.issuedToUserId);
        if (c.issuedByUserId) userIds.add(c.issuedByUserId);
    });

    if (userIds.size === 0) {
        return challans.map(c => ({
            ...c,
            toWarehouse: c.targetWarehouse || c.toWarehouse || null,
            requisition: c.StockRequisition || c.requisition || null,
            warehouse: c.fromWarehouse || null
        }));
    }

    const users = await prisma.user.findMany({
        where: { id: { in: Array.from(userIds) } },
        select: { id: true, name: true, email: true }
    });

    const userMap = new Map(users.map(u => [u.id, u]));

    return challans.map(c => ({
        ...c,
        issuedToUser: userMap.get(c.issuedToUserId) || (c.issuedToUserId ? { id: c.issuedToUserId, name: `User #${c.issuedToUserId}` } : null),
        issuedByUser: userMap.get(c.issuedByUserId) || (c.issuedByUserId ? { id: c.issuedByUserId, name: `User #${c.issuedByUserId}` } : null),
        toWarehouse: c.targetWarehouse || c.toWarehouse || null,
        requisition: c.StockRequisition || c.requisition || null,
        warehouse: c.fromWarehouse || null
    }));
}

// List Delivery Challans & Proforma Invoices
exports.listChallans = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const { status, warehouseId, issuedToUserId, search } = req.query;

        const where = {
            ispId,
            ...(status && status !== 'ALL' ? { status } : {}),
            ...(warehouseId ? { fromWarehouseId: parseInt(warehouseId) } : {}),
            ...(issuedToUserId ? { issuedToUserId: parseInt(issuedToUserId) } : {})
        };

        if (search) {
            where.OR = [
                { challanNumber: { contains: search, mode: 'insensitive' } },
                { proformaNumber: { contains: search, mode: 'insensitive' } },
                { driverName: { contains: search, mode: 'insensitive' } },
                { vehicleNumber: { contains: search, mode: 'insensitive' } }
            ];
        }

        const rawChallans = await prisma.deliveryChallan.findMany({
            where,
            include: {
                fromWarehouse: {
                    select: { id: true, name: true, code: true, type: true, address: true, contactPhone: true }
                },
                targetWarehouse: {
                    select: { id: true, name: true, code: true, type: true }
                },
                StockRequisition: {
                    select: { id: true, requisitionNumber: true, purpose: true, priority: true }
                },
                items: true
            },
            orderBy: { createdAt: 'desc' }
        });

        const challans = await attachUsersToChallans(prisma, rawChallans);

        const stats = {
            total: challans.length,
            inTransit: challans.filter(c => c.status === 'IN_TRANSIT').length,
            delivered: challans.filter(c => c.status === 'DELIVERED').length,
            draft: challans.filter(c => c.status === 'DRAFT' || c.status === 'ISSUED').length,
            cancelled: challans.filter(c => c.status === 'CANCELLED').length
        };

        return res.json({ success: true, challans, stats });
    } catch (error) {
        console.error('[listChallans] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Get single challan with complete printable header and invoice data
exports.getChallan = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const id = parseInt(req.params.id);

        const challan = await prisma.deliveryChallan.findFirst({
            where: { id, ispId },
            include: {
                fromWarehouse: true,
                targetWarehouse: true,
                StockRequisition: {
                    include: {
                        targetWarehouse: true
                    }
                },
                items: true
            }
        });

        if (!challan) {
            return res.status(404).json({ success: false, error: 'Challan not found' });
        }

        const enriched = (await attachUsersToChallans(prisma, [challan]))[0];

        // Fetch company / ISP info for branding on printable format
        const ispInfo = await prisma.iSP.findFirst({
            where: { id: ispId },
            select: {
                id: true,
                companyName: true,
                contactPerson: true,
                phoneNumber: true,
                masterEmail: true,
                address: true,
                logoUrl: true
            }
        });

        return res.json({
            success: true,
            challan: enriched,
            company: ispInfo ? {
                id: ispInfo.id,
                name: ispInfo.companyName || 'KASHTRIX TELECOM & BROADBAND',
                contactPerson: ispInfo.contactPerson || null,
                contactPhone: ispInfo.phoneNumber || '+977-1-4XXXXXX',
                contactEmail: ispInfo.masterEmail || 'logistics@kashtrix.com',
                address: ispInfo.address || 'Central Logistics Center',
                logo: ispInfo.logoUrl || null
            } : {
                name: 'KASHTRIX TELECOM & BROADBAND',
                address: 'Central Logistics Center',
                contactPhone: '+977-1-4XXXXXX',
                contactEmail: 'logistics@kashtrix.com'
            }
        });
    } catch (error) {
        console.error('[getChallan] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Create direct Delivery Challan & Proforma
exports.createDirectChallan = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const userId = req.user?.id;

        const {
            fromWarehouseId,
            toWarehouseId,
            issuedToUserId,
            deliveryMethod = 'HAND_DELIVERY',
            driverName = '',
            driverPhone = '',
            vehicleNumber = '',
            notes = '',
            items = [] // [{ itemType, itemName, model, qty, unitPrice, serialNumber, macAddress, remarks }]
        } = req.body;

        if (!fromWarehouseId) {
            return res.status(400).json({ success: false, error: 'Source Warehouse is required' });
        }

        if (!issuedToUserId && !toWarehouseId) {
            return res.status(400).json({ success: false, error: 'Recipient staff or destination warehouse is required' });
        }

        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one line item is required' });
        }

        const challanNumber = generateChallanNumber();
        const proformaNumber = generateProformaNumber();

        const challan = await prisma.$transaction(async (tx) => {
            const allSerials = [];
            let totalItems = 0;
            let totalAmount = 0;

            const itemsToCreate = items.map(it => {
                const qty = parseInt(it.qty || it.quantity) || 1;
                const price = parseFloat(it.unitPrice) || 0;
                totalItems += qty;
                totalAmount += (qty * price);

                if (it.serialNumber) {
                    allSerials.push(...it.serialNumber.split(',').map(s => s.trim()).filter(Boolean));
                }

                return {
                    itemType: it.itemType || 'ONU_ONT',
                    itemName: it.itemName || `${it.itemType || 'ONU'} ${it.model || ''}`,
                    model: it.model || '',
                    qty,
                    unitPrice: price,
                    totalPrice: qty * price,
                    serialNumber: it.serialNumber || '',
                    macAddress: it.macAddress || '',
                    condition: it.condition || 'Good',
                    remarks: it.remarks || ''
                };
            });

            // Mark any serialized inventory items
            if (allSerials.length > 0) {
                const foundItems = await tx.inventoryItem.findMany({
                    where: { serialNumber: { in: allSerials }, ispId }
                });

                if (foundItems.length > 0) {
                    for (const f of foundItems) {
                        await tx.inventoryItem.update({
                            where: { id: f.id },
                            data: {
                                status: 'ASSIGNED_TO_USER',
                                userId: issuedToUserId ? parseInt(issuedToUserId) : null,
                                customerId: null,
                                updatedAt: new Date()
                            }
                        });

                        await tx.inventoryLog.create({
                            data: {
                                inventoryItemId: f.id,
                                fromStatus: f.status,
                                toStatus: 'ASSIGNED_TO_USER',
                                toEntityId: issuedToUserId ? parseInt(issuedToUserId) : null,
                                entityType: 'USER',
                                actionByUserId: userId,
                                note: `Dispatched directly via Challan ${challanNumber}`
                            }
                        });
                    }
                }
            }

            return await tx.deliveryChallan.create({
                data: {
                    challanNumber,
                    proformaNumber,
                    ispId,
                    fromWarehouseId: parseInt(fromWarehouseId),
                    toWarehouseId: toWarehouseId ? parseInt(toWarehouseId) : null,
                    issuedToUserId: issuedToUserId ? parseInt(issuedToUserId) : null,
                    issuedByUserId: userId,
                    deliveryMethod,
                    vehicleNumber,
                    driverName,
                    driverPhone,
                    status: 'IN_TRANSIT',
                    totalItems,
                    totalAmount,
                    notes,
                    items: {
                        create: itemsToCreate
                    }
                },
                include: { items: true, fromWarehouse: true }
            });
        });

        return res.status(201).json({
            success: true,
            message: `Delivery Challan ${challan.challanNumber} and Proforma ${challan.proformaNumber} generated successfully.`,
            challan
        });
    } catch (error) {
        console.error('[createDirectChallan] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

// Update Challan Status (e.g. DELIVERED / CANCELLED)
exports.updateChallanStatus = async (req, res) => {
    try {
        const prisma = req.prisma;
        const ispId = req.user?.ispId;
        const id = parseInt(req.params.id);
        const { status, receiverRemarks } = req.body;

        const challan = await prisma.deliveryChallan.findFirst({
            where: { id, ispId }
        });

        if (!challan) {
            return res.status(404).json({ success: false, error: 'Challan not found' });
        }

        const data = { status };
        if (status === 'DELIVERED') {
            data.deliveredAt = new Date();
            if (receiverRemarks) data.receivedBySignature = receiverRemarks;
        }

        const updated = await prisma.deliveryChallan.update({
            where: { id },
            data,
            include: { items: true, fromWarehouse: true }
        });

        return res.json({
            success: true,
            message: `Challan status updated to ${status}.`,
            challan: updated
        });
    } catch (error) {
        console.error('[updateChallanStatus] Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};

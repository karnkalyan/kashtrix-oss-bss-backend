/**
 * Get all inventory items with filtering
 */
function normalizeInventoryType(value) {
    if (!value) return undefined;
    const normalized = String(value).trim().toUpperCase();
    const aliases = {
        ROUTER: 'ROUTE',
        ROUTE: 'ROUTE',
        ONT: 'ONT',
        OLT: 'OLT',
        DROPWIRE: 'DROPWIRE',
        DROP_WIRE: 'DROPWIRE',
        SWITCH: 'SWITCH',
        STB: 'STB',
        OTHER: 'OTHER'
    };
    return aliases[normalized] || normalized;
}

function formatEponMacAddress(value) {
    if (!value) return value;
    const hex = String(value).replace(/[^a-fA-F0-9]/g, '').slice(0, 12).toLowerCase();
    if (hex.length !== 12) return String(value).trim();
    return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}`;
}

async function listInventoryItems(req, res, next) {
    try {
        const { type, status, statusFilter, branchId, userId, customerId, serialNumber, search, forProvisioning, itemGroup, page, limit } = req.query;
        const ispId = req.ispId;
        const normalizedType = normalizeInventoryType(type);

        const { getBranchFilter, getAllSubBranchIds, getResellerBranchContext } = require('../utils/branchHelper');
        const branchFilter = await getBranchFilter(req);

        const targetCheckBranchId = (branchId && branchId !== 'all' && !isNaN(Number(branchId)))
            ? Number(branchId)
            : (req.branchId || req.selectedBranchId || req.user?.branchId || null);
        const resellerCtx = await getResellerBranchContext(req.prisma, targetCheckBranchId);

        const where = {
            ispId,
            ...(normalizedType && { type: normalizedType }),
            ...(itemGroup && itemGroup !== 'ALL' && { itemGroup: String(itemGroup).trim() }),
            ...(userId && !forProvisioning && { userId: Number(userId) }),
            ...(customerId && { customerId: Number(customerId) }),
            ...(serialNumber && { serialNumber: { contains: serialNumber } })
        };

        if (forProvisioning === 'true') {
            where.customerId = null;
            if (resellerCtx.isReseller) {
                // Reseller branches/orgs manage and assign from their own reseller inventory pool (never HQ/non-reseller stock)
                where.status = { in: ['ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'IN_STOCK', 'RETURNED'] };
            } else if (branchFilter) {
                // Non-reseller branch-scoped users can ONLY provision devices assigned to their user
                where.status = 'ASSIGNED_TO_USER';
                where.userId = Number(req.user?.id);
            } else {
                // Admin & Global roles provisioning for non-reseller branches can access HQ/non-reseller stock
                where.status = { in: ['ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'IN_STOCK', 'RETURNED'] };
            }
        }

        if (resellerCtx.isReseller && resellerCtx.resellerRootBranchId) {
            const resellerSubIds = await getAllSubBranchIds(req.prisma, resellerCtx.resellerRootBranchId);
            where.branchId = { in: resellerSubIds };
        } else {
            if (branchFilter?.branchId) {
                where.branchId = branchFilter.branchId;
            }

            if (branchId && branchId !== 'all') {
                const requestedBranchId = Number(branchId);
                if (!isNaN(requestedBranchId)) {
                    const allowedBranchIds = branchFilter?.branchId?.in;

                    if (Array.isArray(allowedBranchIds) && !allowedBranchIds.includes(requestedBranchId)) {
                        return res.status(403).json({ error: 'Access denied for selected branch' });
                    }

                    const allSubBranchIds = await getAllSubBranchIds(req.prisma, requestedBranchId);
                    if (!(forProvisioning === 'true' && !branchFilter)) {
                        where.branchId = { in: allSubBranchIds };
                    }
                }
            }

            // Exclude reseller-owned inventory items from non-reseller provisioning/main views
            if (forProvisioning === 'true' || !branchFilter) {
                const resellerBranches = await req.prisma.Branch.findMany({
                    where: { ispId, isReseller: true, isDeleted: false },
                    select: { id: true }
                }).catch(() => []);
                const resellerIdsSet = new Set();
                for (const rb of resellerBranches) {
                    const subIds = await getAllSubBranchIds(req.prisma, rb.id);
                    subIds.forEach(sid => resellerIdsSet.add(sid));
                }
                const excludedResellerIds = Array.from(resellerIdsSet);
                if (excludedResellerIds.length > 0 && !where.branchId) {
                    where.AND = [...(where.AND || []), { OR: [{ branchId: null }, { branchId: { notIn: excludedResellerIds } }] }];
                }
            }
        }

        let searchOrConditions = null;
        if (search) {
            const rawSearch = String(search).trim();
            const normalizedSearch = rawSearch.replace(/[^a-zA-Z0-9]/g, '');
            searchOrConditions = [
                { name: { contains: rawSearch } },
                { model: { contains: rawSearch } },
                { serialNumber: { contains: rawSearch } },
                { ponSerialNumber: { contains: rawSearch } },
                { macAddress: { contains: rawSearch } },
            ];
            if (normalizedSearch && normalizedSearch !== rawSearch) {
                searchOrConditions.push(
                    { serialNumber: { contains: normalizedSearch } },
                    { ponSerialNumber: { contains: normalizedSearch } },
                    { macAddress: { contains: normalizedSearch } }
                );
            }
        }

        const statuses = Array.isArray(status) ? status : (status ? [status] : []);
        if (statuses.includes('IN_STOCK')) {
            const otherStatuses = statuses.filter(s => s !== 'IN_STOCK');
            const orConditions = [
                { status: 'IN_STOCK' },
                { status: 'ASSIGNED_TO_BRANCH' }
            ];
            if (req.user?.roleId) {
                orConditions.push({
                    status: 'ASSIGNED_TO_ROLE',
                    assignedRoleId: Number(req.user.roleId)
                });
            }
            if (otherStatuses.length > 0) {
                orConditions.push({ status: { in: otherStatuses } });
            }
            where.OR = orConditions;
        } else if (statuses.length === 1) {
            where.status = statuses[0];
        } else if (statuses.length > 1) {
            where.status = { in: statuses };
        }

        if (searchOrConditions) {
            where.AND = [
                ...(where.AND || []),
                { OR: searchOrConditions }
            ];
        }

        const baseWhereWithoutStatusFilter = { ...where };
        if (statusFilter && statusFilter !== 'all') {
            if (statusFilter === 'customer_assigned') {
                where.AND = [
                    ...(where.AND || []),
                    { OR: [{ customerId: { not: null } }, { status: 'ASSIGNED_TO_CUSTOMER' }] }
                ];
            } else if (statusFilter === 'user_assigned') {
                where.AND = [
                    ...(where.AND || []),
                    { OR: [{ userId: { not: null } }, { status: { in: ['ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE'] } }] }
                ];
            } else if (statusFilter === 'unassigned') {
                where.AND = [
                    ...(where.AND || []),
                    { customerId: null, userId: null, assignedRoleId: null, status: { in: ['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'RETURNED', 'REFURBISHED'] } }
                ];
            } else if (['FAULTY', 'DAMAGED', 'REFURBISHED'].includes(statusFilter)) {
                where.AND = [
                    ...(where.AND || []),
                    { status: statusFilter }
                ];
            }
        }

        const includeLogsFlag = req.query.includeLogs === 'true';
        const hasPagination = page !== undefined || limit !== undefined;
        const parsedPage = Math.max(1, parseInt(page, 10) || 1);
        const parsedLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 25));

        let items = [];
        let total = 0;
        let statusGroups = [];
        let breakdownGroups = [];

        if (hasPagination) {
            [items, total, statusGroups, breakdownGroups] = await Promise.all([
                req.prisma.InventoryItem.findMany({
                    where,
                    orderBy: { updatedAt: 'desc' },
                    skip: (parsedPage - 1) * parsedLimit,
                    take: parsedLimit
                }),
                req.prisma.InventoryItem.count({ where }),
                req.prisma.InventoryItem.groupBy({
                    by: ['status'],
                    where: baseWhereWithoutStatusFilter,
                    _count: { _all: true }
                }).catch(() => []),
                req.prisma.InventoryItem.groupBy({
                    by: ['itemGroup', 'type', 'status', 'branchId'],
                    where: baseWhereWithoutStatusFilter,
                    _sum: { qty: true },
                    _count: { _all: true }
                }).catch(() => [])
            ]);
        } else {
            items = await req.prisma.InventoryItem.findMany({
                where,
                orderBy: { updatedAt: 'desc' },
                ...(forProvisioning === 'true' ? { take: 1000 } : {})
            });
        }

        const branchIds = [...new Set(items.map(item => item.branchId).filter(Boolean))];
        const userIds = [...new Set(items.map(item => item.userId).filter(Boolean))];
        const customerIds = [...new Set(items.map(item => item.customerId).filter(Boolean))];
        const vendorIds = [...new Set(items.map(item => item.vendorId).filter(Boolean))];
        const itemIds = items.map(item => item.id);

        const [branches, users, customers, vendors, logs] = await Promise.all([
            branchIds.length
                ? req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
                : [],
            userIds.length
                ? req.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
                : [],
            customerIds.length
                ? req.prisma.customer.findMany({
                    where: { id: { in: customerIds } },
                    select: {
                        id: true,
                        customerUniqueId: true,
                        lead: { select: { firstName: true, lastName: true } }
                    }
                })
                : [],
            vendorIds.length
                ? req.prisma.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, name: true } })
                : [],
            includeLogsFlag && itemIds.length
                ? req.prisma.InventoryLog.findMany({
                    where: { inventoryItemId: { in: itemIds } },
                    orderBy: { createdAt: 'desc' }
                })
                : []
        ]);

        const branchById = new Map(branches.map(branch => [branch.id, branch]));
        const userById = new Map(users.map(user => [user.id, user]));
        const customerById = new Map(customers.map(customer => [customer.id, customer]));
        const vendorById = new Map(vendors.map(vendor => [vendor.id, vendor]));
        const logsByItemId = new Map();

        logs.forEach(log => {
            if (!logsByItemId.has(log.inventoryItemId)) logsByItemId.set(log.inventoryItemId, []);
            logsByItemId.get(log.inventoryItemId).push(log);
        });

        const enrichedItems = items.map(item => ({
            ...item,
            branch: item.branchId ? branchById.get(item.branchId) || null : null,
            user: item.userId ? userById.get(item.userId) || null : null,
            customer: item.customerId ? customerById.get(item.customerId) || null : null,
            vendor: item.vendorId ? vendorById.get(item.vendorId) || null : null,
            ...(includeLogsFlag && { logs: logsByItemId.get(item.id) || [] })
        }));

        // The frontend expects { success: true, data: items } for the lifecycle component
        if (includeLogsFlag) {
            return res.json({ success: true, data: enrichedItems });
        }

        if (hasPagination) {
            const countByStatus = new Map(statusGroups.map(g => [g.status, Number(g._count?._all || 0)]));
            const totalAll = Array.from(countByStatus.values()).reduce((s, c) => s + c, 0);
            const inStockCount = countByStatus.get('IN_STOCK') || 0;
            const branchAssignedCount = countByStatus.get('ASSIGNED_TO_BRANCH') || 0;
            const userAssignedCount = (countByStatus.get('ASSIGNED_TO_USER') || 0) + (countByStatus.get('ASSIGNED_TO_ROLE') || 0);
            const customerAssignedCount = (countByStatus.get('ASSIGNED_TO_CUSTOMER') || 0) + (countByStatus.get('INSTALLED_AT_CUSTOMER') || 0);
            const faultyCount = countByStatus.get('FAULTY') || 0;
            const returnedCount = countByStatus.get('RETURNED') || 0;

            const bdBranchIds = [...new Set(breakdownGroups.map(g => g.branchId).filter(Boolean))];
            const bdBranches = bdBranchIds.length
                ? await req.prisma.Branch.findMany({ where: { id: { in: bdBranchIds } }, select: { id: true, name: true } }).catch(() => [])
                : [];
            const bdBranchMap = new Map(bdBranches.map(b => [b.id, b.name]));

            const typeMap = new Map();
            const groupCountMap = new Map();
            for (const row of breakdownGroups) {
                const rawGroup = row.itemGroup ? String(row.itemGroup).trim() : '';
                const rawType = String(row.type || 'OTHER').toUpperCase().trim();
                const displayLabel = rawGroup || rawType;
                const mapKey = `${rawGroup ? 'G' : 'T'}:${displayLabel.toLowerCase()}`;
                const qty = Number(row._sum?.qty ?? row._count?._all ?? 0);
                const rowCount = Number(row._count?._all ?? 0);

                if (rawGroup) {
                    const gKey = rawGroup.toLowerCase();
                    const prev = groupCountMap.get(gKey) || { name: rawGroup, count: 0 };
                    prev.count += rowCount;
                    groupCountMap.set(gKey, prev);
                }

                if (!typeMap.has(mapKey)) {
                    typeMap.set(mapKey, {
                        type: displayLabel,
                        filterKind: rawGroup ? 'itemGroup' : 'type',
                        filterValue: displayLabel,
                        total: 0,
                        inStock: 0,
                        branch: 0,
                        customer: 0,
                        technician: 0,
                        faulty: 0,
                        branchMap: new Map()
                    });
                }
                const tb = typeMap.get(mapKey);
                tb.total += qty;
                const bId = row.branchId || null;
                const bName = bId ? (bdBranchMap.get(bId) || `Branch #${bId}`) : 'Main Office / HQ';
                const bKey = String(bId || bName);
                if (!tb.branchMap.has(bKey)) {
                    tb.branchMap.set(bKey, { branchId: bId, branchName: bName, total: 0, inStock: 0, branch: 0, customer: 0, technician: 0, faulty: 0 });
                }
                const be = tb.branchMap.get(bKey);
                be.total += qty;
                const st = row.status;
                if (st === 'IN_STOCK' || st === 'RETURNED') { tb.inStock += qty; be.inStock += qty; }
                else if (st === 'ASSIGNED_TO_BRANCH') { tb.branch += qty; be.branch += qty; }
                else if (st === 'ASSIGNED_TO_CUSTOMER' || st === 'INSTALLED_AT_CUSTOMER') { tb.customer += qty; be.customer += qty; }
                else if (st === 'ASSIGNED_TO_USER' || st === 'ASSIGNED_TO_ROLE') { tb.technician += qty; be.technician += qty; }
                else if (st === 'FAULTY') { tb.faulty += qty; be.faulty += qty; }
                else { tb.inStock += qty; be.inStock += qty; }
            }
            const breakdown = Array.from(typeMap.values()).map(tb => ({
                type: tb.type,
                filterKind: tb.filterKind,
                filterValue: tb.filterValue,
                total: tb.total,
                inStock: tb.inStock,
                branch: tb.branch,
                customer: tb.customer,
                technician: tb.technician,
                faulty: tb.faulty,
                branchBreakdown: Array.from(tb.branchMap.values()).sort((x, y) => y.total - x.total)
            })).sort((a, b) => b.total - a.total);
            const itemGroups = Array.from(groupCountMap.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

            return res.json({
                items: enrichedItems,
                pagination: {
                    total,
                    page: parsedPage,
                    limit: parsedLimit,
                    totalPages: Math.max(1, Math.ceil(total / parsedLimit))
                },
                stats: {
                    total: totalAll,
                    inStock: inStockCount,
                    installed: customerAssignedCount,
                    faulty: faultyCount,
                    customerAssigned: customerAssignedCount,
                    userAssigned: userAssignedCount,
                    unassigned: inStockCount + branchAssignedCount + returnedCount
                },
                breakdown,
                itemGroups
            });
        }

        res.json(enrichedItems);
    } catch (err) {
        next(err);
    }
}

async function listMyAssignedInventory(req, res, next) {
    try {
        const items = await req.prisma.InventoryItem.findMany({
            where: { ispId: req.ispId, userId: req.user.id },
            orderBy: { updatedAt: 'desc' }
        });
        res.json(items);
    } catch (err) {
        next(err);
    }
}

/**
 * Add a new inventory item
 */
async function addInventoryItem(req, res, next) {
    try {
        const {
            type, name, serialNumber, model, ponSerialNumber, ponVendorIdIncluded, macAddress, branchId, qty, vendorId,
            itemGroup, itemCode, accountingItemId, accountingItemKey, accountingProvider, unit, unitSymbol, salesRate, purchaseRate
        } = req.body;
        const normalizedType = normalizeInventoryType(type) || 'ONT';
        const ispId = req.ispId;

        // Verify serial number uniqueness only if provided
        if (serialNumber) {
            const existing = await req.prisma.InventoryItem.findUnique({
                where: { serialNumber }
            });

            if (existing) {
                return res.status(400).json({ error: 'Serial number already exists in inventory' });
            }
        }

        const { getBranchFilter } = require('../utils/branchHelper');
        const branchFilter = await getBranchFilter(req);
        const requestedBranchId = (branchId !== undefined && branchId !== null && branchId !== 'none' && branchId !== '')
            ? Number(branchId)
            : null;
        let targetBranchId = requestedBranchId;
        if (branchFilter?.branchId) {
            const allowedIds = Array.isArray(branchFilter.branchId.in) ? branchFilter.branchId.in : [];
            if (requestedBranchId && allowedIds.includes(requestedBranchId)) {
                targetBranchId = requestedBranchId;
            } else {
                targetBranchId = req.selectedBranchId || req.branchId || req.user?.branchId || allowedIds[0] || null;
            }
        } else if (branchId === 'none' || branchId === null) {
            targetBranchId = null;
        } else if (!targetBranchId) {
            targetBranchId = req.selectedBranchId || null;
        }
        const initialStatus = targetBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
        const itemQty = qty ? Number(qty) : 1;

        try {
            const item = await req.prisma.InventoryItem.create({
                data: {
                    type: normalizedType,
                    name,
                    serialNumber,
                    model,
                    ponSerialNumber,
                    ponVendorIdIncluded: ponVendorIdIncluded !== false,
                    macAddress: formatEponMacAddress(macAddress),
                    ispId,
                    branchId: targetBranchId,
                    vendorId: vendorId && vendorId !== 'none' ? Number(vendorId) : null,
                    status: initialStatus,
                    qty: itemQty,
                    availableQty: itemQty,
                    ...(itemGroup ? { itemGroup: String(itemGroup) } : {}),
                    ...(itemCode ? { itemCode: String(itemCode) } : {}),
                    ...(accountingItemId ? { accountingItemId: String(accountingItemId) } : {}),
                    ...(accountingItemKey ? { accountingItemKey: String(accountingItemKey) } : {}),
                    ...(accountingProvider ? { accountingProvider: String(accountingProvider) } : {}),
                    ...(unit ? { unit: String(unit) } : {}),
                    ...(unitSymbol ? { unitSymbol: String(unitSymbol) } : {}),
                    ...(salesRate !== undefined && salesRate !== null && salesRate !== '' ? { salesRate: Number(salesRate) } : {}),
                    ...(purchaseRate !== undefined && purchaseRate !== null && purchaseRate !== '' ? { purchaseRate: Number(purchaseRate) } : {}),
                    updatedAt: new Date()
                }
            });

            await req.prisma.InventoryLog.create({
                data: {
                    inventoryItemId: item.id,
                    toStatus: initialStatus,
                    toEntityId: targetBranchId,
                    entityType: 'BRANCH',
                    actionByUserId: req.user.id,
                    note: `Initial entry into system with quantity ${itemQty}`
                }
            });

            res.status(201).json(item);
        } catch (err) {
            if (err.code === 'P2002') {
                return res.status(400).json({ error: 'Serial number already exists' });
            }
            throw err;
        }
    } catch (err) {
        if (err.code === 'P2002') {
            return res.status(400).json({ error: 'Serial number already exists' });
        }
        next(err);
    }
}

async function updateInventoryItem(req, res, next) {
    try {
        const { itemId } = req.params;
        const { type, name, serialNumber, model, ponSerialNumber, ponVendorIdIncluded, macAddress, branchId, qty, condition, vendorId } = req.body;
        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        if (item.status === 'DAMAGED' || item.status === 'FAULTY') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const data = {
            ...(type !== undefined && { type: normalizeInventoryType(type) || item.type }),
            ...(name !== undefined && { name }),
            ...(serialNumber !== undefined && { serialNumber: serialNumber || null }),
            ...(model !== undefined && { model: model || null }),
            ...(ponSerialNumber !== undefined && { ponSerialNumber: ponSerialNumber || null }),
            ...(ponVendorIdIncluded !== undefined && { ponVendorIdIncluded: Boolean(ponVendorIdIncluded) }),
            ...(macAddress !== undefined && { macAddress: macAddress ? formatEponMacAddress(macAddress) : null }),
            ...(condition !== undefined && { condition: condition || null }),
            ...(vendorId !== undefined && { vendorId: vendorId === null || vendorId === '' || vendorId === 'none' ? null : Number(vendorId) }),
            updatedAt: new Date()
        };

        if (branchId !== undefined) {
            data.branchId = branchId === null || branchId === '' || branchId === 'none' ? null : Number(branchId);
            if (!item.customerId && !item.userId && !item.assignedRoleId) {
                data.status = data.branchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
            }
        }

        if (qty !== undefined) {
            const nextQty = Number(qty);
            if (!Number.isInteger(nextQty) || nextQty < 1) {
                return res.status(400).json({ error: 'Quantity must be a positive whole number' });
            }
            if (item.customerId || item.userId || item.assignedRoleId) {
                return res.status(400).json({ error: 'Quantity cannot be edited while item is assigned. Return it first.' });
            }
            data.qty = nextQty;
            data.availableQty = nextQty;
        }

        const updated = await req.prisma.InventoryItem.update({
            where: { id: Number(itemId) },
            data
        });

        await req.prisma.InventoryLog.create({
            data: {
                inventoryItemId: updated.id,
                fromStatus: item.status,
                toStatus: updated.status,
                toEntityId: updated.branchId,
                entityType: updated.branchId ? 'BRANCH' : 'HEAD_OFFICE',
                actionByUserId: req.user.id,
                note: 'Inventory item details updated'
            }
        });

        res.json(updated);
    } catch (err) {
        if (err.code === 'P2002') {
            return res.status(400).json({ error: 'Serial number already exists' });
        }
        next(err);
    }
}

async function deleteInventoryItem(req, res, next) {
    try {
        const { itemId } = req.params;
        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        if (item.status === 'DAMAGED' || item.status === 'FAULTY') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const linkedCustomerDevices = item.serialNumber || item.macAddress
            ? await req.prisma.CustomerDevice.findMany({
                where: {
                    OR: [
                        ...(item.serialNumber ? [{ serialNumber: item.serialNumber }] : []),
                        ...(item.macAddress ? [{ macAddress: item.macAddress }] : [])
                    ]
                },
                select: {
                    id: true,
                    customerId: true,
                    serialNumber: true,
                    macAddress: true,
                    customer: { select: { customerUniqueId: true } }
                }
            })
            : [];

        if (item.customerId || item.status === 'ASSIGNED_TO_CUSTOMER' || linkedCustomerDevices.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'Device is linked with a customer and cannot be deleted. Return/unassign the hardware first.',
                item: {
                    id: item.id,
                    name: item.name,
                    serialNumber: item.serialNumber,
                    macAddress: item.macAddress,
                    customerId: item.customerId
                },
                linkedCustomerDevices
            });
        }

        await req.prisma.$transaction([
            req.prisma.InventoryLog.deleteMany({
                where: { inventoryItemId: item.id }
            }),
            req.prisma.InventoryItem.delete({
                where: { id: item.id }
            })
        ]);

        res.json({ success: true, message: 'Inventory item deleted' });
    } catch (err) {
        next(err);
    }
}

/**
 * Transfer item ownership / status
 */
async function transferItem(req, res, next) {
    try {
        const { itemId } = req.params;
        const { toBranchId, toUserId, toCustomerId, status, note, qty } = req.body;

        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        if (item.status === 'DAMAGED' || item.status === 'FAULTY') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const reqQty = qty ? Number(qty) : 1;
        if (reqQty <= 0) {
            return res.status(400).json({ error: 'Quantity must be greater than 0' });
        }

        if (reqQty > item.availableQty) {
            return res.status(400).json({ error: `Requested quantity (${reqQty}) exceeds available quantity (${item.availableQty})` });
        }

        const fromStatus = item.status;
        const targetStatus = status || 'ASSIGNED_TO_BRANCH';
        let updated;

        if (reqQty < item.availableQty) {
            // Partial Transfer: Split the item
            const newParentAvailable = item.availableQty - reqQty;
            
            // 1. Update parent availableQty
            await req.prisma.InventoryItem.update({
                where: { id: item.id },
                data: {
                    availableQty: newParentAvailable,
                    updatedAt: new Date()
                }
            });

            // 2. Create parent log for the split
            await req.prisma.InventoryLog.create({
                data: {
                    inventoryItemId: item.id,
                    fromStatus,
                    toStatus: fromStatus,
                    toEntityId: item.branchId,
                    entityType: 'BRANCH',
                    actionByUserId: req.user.id,
                    note: `Split off ${reqQty} unit(s) for transfer. Remaining available: ${newParentAvailable}`
                }
            });

            // 3. Create new child item in target
            const childSerialNumber = item.serialNumber ? `${item.serialNumber}-part-${Date.now()}` : null;
            updated = await req.prisma.InventoryItem.create({
                data: {
                    type: item.type,
                    name: item.name,
                    serialNumber: childSerialNumber,
                    ponSerialNumber: item.ponSerialNumber,
                    macAddress: item.macAddress,
                    model: item.model,
                    condition: item.condition,
                    ispId: item.ispId,
                    status: targetStatus,
                    branchId: toBranchId ? Number(toBranchId) : null,
                    userId: toUserId ? Number(toUserId) : null,
                    customerId: toCustomerId ? Number(toCustomerId) : null,
                    qty: reqQty,
                    availableQty: reqQty,
                    updatedAt: new Date()
                }
            });
        } else {
            // Full Transfer
            updated = await req.prisma.InventoryItem.update({
                where: { id: Number(itemId) },
                data: {
                    status: targetStatus,
                    branchId: toBranchId ? Number(toBranchId) : null,
                    userId: toUserId ? Number(toUserId) : null,
                    customerId: toCustomerId ? Number(toCustomerId) : null,
                    updatedAt: new Date()
                }
            });
        }

        const toEntityId = toBranchId || toUserId || toCustomerId || null;
        const entityType = toBranchId ? 'BRANCH' : (toUserId ? 'USER' : (toCustomerId ? 'CUSTOMER' : 'HEAD_OFFICE'));

        await req.prisma.InventoryLog.create({
            data: {
                inventoryItemId: updated.id,
                fromStatus,
                toStatus: targetStatus,
                toEntityId,
                entityType,
                actionByUserId: req.user.id,
                note: note || `Transferred ${reqQty} unit(s) to ${entityType.toLowerCase()}`
            }
        });

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

/**
 * Get item history logs
 */
/**
 * Return item from customer/user to branch/HQ
 */
async function returnItem(req, res, next) {
    try {
        const { itemId } = req.params;
        const { status, note, toBranchId } = req.body || {}; // status: IN_STOCK, ASSIGNED_TO_BRANCH, or FAULTY

        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        if (item.status === 'DAMAGED' || item.status === 'FAULTY') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const fromStatus = item.status;
        const resolvedBranchId = toBranchId ? Number(toBranchId) : item.branchId;
        const targetStatus = status
            ? (status === 'IN_STOCK' && resolvedBranchId ? 'ASSIGNED_TO_BRANCH' : status)
            : (resolvedBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK');
        const deviceMatchOr = [{ inventoryItemId: Number(item.id) }];
        if (item.serialNumber) deviceMatchOr.push({ serialNumber: item.serialNumber });
        if (item.macAddress) deviceMatchOr.push({ macAddress: item.macAddress });

        const assignedDevice = item.customerId
            ? await req.prisma.CustomerDevice.findFirst({
                where: { customerId: item.customerId, OR: deviceMatchOr },
                select: { serialNumber: true, ponSerial: true }
            })
            : null;
        
        // Remove the linked CustomerDevice entry cleanly
        if (item.customerId) {
            await req.prisma.CustomerDevice.deleteMany({
                where: { 
                    customerId: item.customerId,
                    OR: deviceMatchOr
                }
            });
        }

        const tr069Serials = [...new Set([
            item.serialNumber,
            item.ponSerialNumber,
            assignedDevice?.serialNumber,
            assignedDevice?.ponSerial
        ].filter(Boolean))];
        if (tr069Serials.length > 0) {
            await req.prisma.tr069Device.updateMany({
                where: { ispId: req.ispId, serialNumber: { in: tr069Serials } },
                data: { leadId: null, updatedAt: new Date() }
            });
        }

        const updated = await req.prisma.InventoryItem.update({
            where: { id: Number(itemId) },
            data: {
                status: targetStatus,
                customerId: null,
                userId: null,
                branchId: toBranchId ? Number(toBranchId) : item.branchId, // Keep in same branch unless specified
                updatedAt: new Date()
            }
        });

        await req.prisma.InventoryLog.create({
            data: {
                inventoryItemId: updated.id,
                fromStatus,
                toStatus: targetStatus,
                toEntityId: toBranchId ? Number(toBranchId) : item.branchId,
                entityType: toBranchId ? 'BRANCH' : 'HEAD_OFFICE',
                actionByUserId: req.user.id,
                note: note || 'Returned from customer/user'
            }
        });

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

async function getItemLogs(req, res, next) {

    try {
        const { itemId } = req.params;
        const logs = await req.prisma.InventoryLog.findMany({
            where: { inventoryItemId: Number(itemId) },
            orderBy: { createdAt: 'desc' }
        });

        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) },
            select: { serialNumber: true, type: true }
        });

        res.json(logs.map(log => ({ ...log, item })));
    } catch (err) {
        next(err);
    }
}

/**
 * Bulk add inventory items
 */
async function bulkAddInventoryItems(req, res, next) {
    try {
        const { items, branchId } = req.body;
        const ispId = req.ispId;
        const userId = req.user.id;
        const selectedBranchId = branchId ? Number(branchId) : (req.selectedBranchId || null);

        const results = {
            successCount: 0,
            failedCount: 0,
            errors: []
        };

        for (const itemData of items) {
            try {
                const { type, name, serialNumber, model, ponSerialNumber, macAddress } = itemData;
                const normalizedType = normalizeInventoryType(type) || 'ONT';

                // Verify serial number uniqueness only if provided
                if (serialNumber) {
                    const existing = await req.prisma.InventoryItem.findUnique({
                        where: { serialNumber }
                    });

                    if (existing) {
                        throw new Error(`Serial number ${serialNumber} already exists`);
                    }
                }

                const created = await req.prisma.InventoryItem.create({
                    data: {
                        type: normalizedType,
                        name: name || `Device ${normalizedType}`,
                        serialNumber,
                        model,
                        ponSerialNumber,
                        macAddress: formatEponMacAddress(macAddress),
                        ispId,
                        branchId: selectedBranchId,
                        status: selectedBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK',
                        updatedAt: new Date()
                    }
                });

                await req.prisma.InventoryLog.create({
                    data: {
                        inventoryItemId: created.id,
                        toStatus: selectedBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK',
                        toEntityId: selectedBranchId,
                        entityType: 'BRANCH',
                        actionByUserId: userId,
                        note: 'Bulk Import'
                    }
                });

                results.successCount++;
            } catch (err) {
                results.failedCount++;
                results.errors.push({ serialNumber: itemData.serialNumber, error: err.message });
            }
        }

        res.json(results);
    } catch (err) {
        next(err);
    }
}

/**
 * Bulk transfer inventory items
 */
async function bulkTransferItems(req, res, next) {
    try {
        const { itemIds, toBranchId, toUserId, toCustomerId, status, note } = req.body;

        if (!itemIds || !Array.isArray(itemIds) || itemIds.length === 0) {
            return res.status(400).json({ error: 'No items provided for transfer' });
        }

        const items = await req.prisma.InventoryItem.findMany({
            where: { id: { in: itemIds.map(Number) }, ispId: req.ispId }
        });

        if (items.length !== itemIds.length) {
            return res.status(404).json({ error: 'One or more items not found or access denied' });
        }

        const resolvedStatus = status || (toCustomerId ? 'ASSIGNED_TO_CUSTOMER' : (toUserId ? 'ASSIGNED_TO_USER' : (toBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK')));

        const updateData = {
            status: resolvedStatus,
            branchId: toBranchId ? Number(toBranchId) : null,
            userId: toUserId ? Number(toUserId) : null,
            customerId: toCustomerId ? Number(toCustomerId) : null,
            updatedAt: new Date()
        };

        const entityType = toBranchId ? 'BRANCH' : (toUserId ? 'USER' : (toCustomerId ? 'CUSTOMER' : 'HEAD_OFFICE'));
        const toEntityId = toBranchId || toUserId || toCustomerId || null;

        await req.prisma.$transaction(items.flatMap(item => [
            req.prisma.InventoryItem.update({
                where: { id: item.id },
                data: updateData
            }),
            req.prisma.InventoryLog.create({
                data: {
                    inventoryItemId: item.id,
                    fromStatus: item.status,
                    toStatus: resolvedStatus,
                    toEntityId,
                    entityType,
                    actionByUserId: req.user.id,
                    note: note || `Bulk Assignment to ${entityType.toLowerCase()}`
                }
            })
        ]));

        if (toCustomerId) {
            for (const item of items) {
                try {
                    await req.prisma.CustomerDevice.create({
                        data: {
                            customerId: Number(toCustomerId),
                            deviceType: item.type || 'ONT',
                            brand: item.name || 'Unknown',
                            model: item.model || 'Unknown',
                            serialNumber: item.serialNumber || '',
                            macAddress: item.macAddress || '',
                            ponSerial: item.ponSerialNumber || item.serialNumber || '',
                            ponVendorIdIncluded: item.ponVendorIdIncluded !== false,
                            provisioningStatus: 'PENDING',
                            updatedAt: new Date()
                        }
                    });
                } catch (devErr) {
                    console.warn(`[BULK TRANSFER] Note creating customer device for item ${item.id}:`, devErr.message);
                }
            }
        }

        res.json({ message: 'Items assigned and transferred successfully', count: items.length });
    } catch (err) {
        next(err);
    }
}

async function assignInventoryItem(req, res, next) {
    try {
        const { itemId } = req.params;
        const { customerId, userId, branchId, assignedRoleId, note, qty } = req.body;

        let targetUserId = userId ? Number(userId) : null;
        let targetBranchId = branchId ? Number(branchId) : null;

        if (!targetUserId && targetBranchId) {
            // Find branch admin of this branch
            const branchAdmin = await req.prisma.user.findFirst({
                where: {
                    ispId: req.ispId,
                    isDeleted: false,
                    OR: [
                        { branchId: targetBranchId },
                        { userBranches: { some: { branchId: targetBranchId } } }
                    ],
                    role: { name: { contains: 'Branch Admin' } }
                }
            });
            if (branchAdmin) {
                targetUserId = branchAdmin.id;
            }
        }

        if (!customerId && !targetUserId && !assignedRoleId && !targetBranchId) {
            return res.status(400).json({ error: 'Customer ID, User ID, Branch ID, or Role ID is required' });
        }

        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        if (item.status === 'DAMAGED' || item.status === 'FAULTY') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const reqQty = qty ? Number(qty) : 1;
        if (reqQty <= 0) {
            return res.status(400).json({ error: 'Quantity must be greater than 0' });
        }

        if (reqQty > item.availableQty) {
            return res.status(400).json({ error: `Requested quantity (${reqQty}) exceeds available quantity (${item.availableQty})` });
        }

        const fromStatus = item.status;
        let toStatus;
        if (customerId) toStatus = 'ASSIGNED_TO_CUSTOMER';
        else if (targetUserId) toStatus = 'ASSIGNED_TO_USER';
        else if (targetBranchId) toStatus = 'ASSIGNED_TO_BRANCH';
        else if (assignedRoleId) toStatus = 'ASSIGNED_TO_ROLE';

        if (customerId) {
            const targetCustomerId = Number(customerId);
            if (item.status === 'ASSIGNED_TO_CUSTOMER' || item.customerId) {
                return res.status(400).json({
                    error: item.customerId === targetCustomerId
                        ? 'This hardware is already assigned to this customer.'
                        : 'This hardware is already assigned to a customer. Return it to stock, branch, or staff before assigning it to another customer.'
                });
            }

            const customerAssignableStatuses = new Set([
                'IN_STOCK',
                'ASSIGNED_TO_BRANCH',
                'ASSIGNED_TO_USER',
                'ASSIGNED_TO_ROLE',
                'RETURNED'
            ]);
            if (!customerAssignableStatuses.has(item.status)) {
                return res.status(400).json({
                    error: `Hardware in ${item.status.replace(/_/g, ' ')} status cannot be assigned to a customer. Return it to stock, branch, or staff first.`
                });
            }

            if (item.availableQty <= 0) {
                return res.status(400).json({
                    error: 'This hardware has no available quantity. Return it before assigning it to a customer.'
                });
            }
        }

        let updated;

        if (reqQty < item.availableQty) {
            // Partial Assignment: Split the item
            const newParentAvailable = item.availableQty - reqQty;
            
            // 1. Update parent item availableQty
            await req.prisma.InventoryItem.update({
                where: { id: item.id },
                data: {
                    availableQty: newParentAvailable,
                    updatedAt: new Date()
                }
            });

            // 2. Create parent log for the split
            await req.prisma.InventoryLog.create({
                data: {
                    inventoryItemId: item.id,
                    fromStatus,
                    toStatus: fromStatus,
                    toEntityId: targetBranchId || item.branchId,
                    entityType: 'BRANCH',
                    actionByUserId: req.user.id,
                    note: `Split off ${reqQty} unit(s) for assignment. Remaining available: ${newParentAvailable}`
                }
            });

            // 3. Create new child item representing assigned portion
            const childSerialNumber = item.serialNumber ? `${item.serialNumber}-part-${Date.now()}` : null;
            updated = await req.prisma.InventoryItem.create({
                data: {
                    type: item.type,
                    name: item.name,
                    serialNumber: childSerialNumber,
                    ponSerialNumber: item.ponSerialNumber,
                    macAddress: item.macAddress,
                    model: item.model,
                    condition: item.condition,
                    ispId: item.ispId,
                    branchId: targetBranchId || item.branchId,
                    status: toStatus,
                    qty: reqQty,
                    availableQty: reqQty,
                    customerId: customerId ? Number(customerId) : null,
                    userId: targetUserId,
                    assignedRoleId: assignedRoleId ? Number(assignedRoleId) : null,
                    updatedAt: new Date()
                }
            });
        } else {
            // Full Assignment: Update existing item
            updated = await req.prisma.InventoryItem.update({
                where: { id: Number(itemId) },
                data: {
                    status: toStatus,
                    branchId: targetBranchId !== null ? targetBranchId : item.branchId,
                    customerId: customerId ? Number(customerId) : null,
                    userId: targetUserId,
                    assignedRoleId: assignedRoleId ? Number(assignedRoleId) : null,
                    updatedAt: new Date()
                }
            });
        }

        await req.prisma.InventoryLog.create({
            data: {
                inventoryItemId: updated.id,
                fromStatus,
                toStatus,
                entityType: customerId ? 'CUSTOMER' : (targetUserId ? 'USER' : (targetBranchId ? 'BRANCH' : 'ROLE')),
                toEntityId: customerId ? Number(customerId) : (targetUserId ? Number(targetUserId) : (targetBranchId ? Number(targetBranchId) : Number(assignedRoleId))),
                actionByUserId: req.user.id,
                note: note || `Assigned ${reqQty} unit(s) to ${customerId ? 'customer' : (targetUserId ? 'user' : (targetBranchId ? 'branch' : 'role'))}`
            }
        });

        // If assigned to customer, also create a CustomerDevice entry for tracking
        if (customerId) {
            await req.prisma.CustomerDevice.create({
                data: {
                    customerId: Number(customerId),
                    deviceType: item.type,
                    brand: item.name || 'Unknown',
                    model: item.model || 'Unknown',
                    serialNumber: updated.serialNumber || '',
                    macAddress: updated.macAddress || '',
                    ponSerial: updated.ponSerialNumber || updated.serialNumber || '',
                    ponVendorIdIncluded: updated.ponVendorIdIncluded,
                    provisioningStatus: 'PENDING',
                    updatedAt: new Date()
                }
            });
        }

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

function mapAccountingGroupToInventoryType(itemGroup, itemName) {
    const raw = `${itemGroup || ''} ${itemName || ''}`.trim();
    if (/drop\s*wire/i.test(raw)) return 'DROPWIRE';
    if (/\bont\b|\bonu\b/i.test(raw)) return 'ONT';
    if (/\bolt\b/i.test(raw)) return 'OLT';
    if (/router/i.test(raw)) return 'ROUTE';
    if (/switch/i.test(raw)) return 'SWITCH';
    if (/\bstb\b|set\s*top\s*box/i.test(raw)) return 'STB';
    return 'OTHER';
}

async function listInventoryItemGroups(req, res, next) {
    try {
        const rows = await req.prisma.inventoryItem.findMany({
            where: { ispId: req.ispId, itemGroup: { not: null } },
            select: { itemGroup: true },
            distinct: ['itemGroup'],
            orderBy: { itemGroup: 'asc' }
        });
        const groups = rows.map(r => r.itemGroup).filter(Boolean);
        res.json({ itemGroups: groups });
    } catch (err) {
        next(err);
    }
}

async function syncItemsFromAccounting(req, res, next) {
    try {
        const { ServiceFactory } = require('../lib/clients/ServiceFactory');
        const billingClients = await ServiceFactory.getActiveBillingClients(req.ispId, req.prisma);
        if (!Array.isArray(billingClients) || billingClients.length === 0) {
            return res.status(400).json({ error: 'No active accounting integration (Tshul / Nepurix) is enabled for this ISP.' });
        }

        let totalSynced = 0;
        let createdCount = 0;
        let updatedCount = 0;
        const providers = [];
        const syncedGroups = new Set();

        for (const { code, client } of billingClients) {
            if (!client?.item?.list) continue;
            const rawResp = await client.item.list();
            const items = Array.isArray(rawResp)
                ? rawResp
                : (Array.isArray(rawResp?.Data) ? rawResp.Data : (Array.isArray(rawResp?.data) ? rawResp.data : []));
            if (!items.length) continue;
            providers.push(code);

            for (const src of items) {
                const extId = src.Id ?? src.id;
                const extKey = src.ItemKey ?? src.itemKey ?? src.ReferenceId ?? src.referenceId ?? null;
                const itemName = String(src.Name ?? src.name ?? '').trim();
                if (!itemName) continue;
                const itemGroup = src.ItemGroup ?? src.itemGroup ?? null;
                const itemCode = src.Code ?? src.code ?? null;
                const unit = src.Unit ?? src.unit ?? src.SalesUnit ?? src.PurchaseUnit ?? null;
                const unitSymbol = src.Symbol ?? src.symbol ?? src.UnitSymbol ?? src.unitSymbol ?? src.SalesUnitSymbol ?? src.PurchaseUnitSymbol ?? null;
                const rawQty = src.Quantity ?? src.StockQty ?? src.AvailableQty ?? src.CurrentStock ?? src.ClosingQty ?? src.Qty;
                const parsedQty = rawQty !== undefined && rawQty !== null && !isNaN(Number(rawQty)) ? Math.max(0, Math.round(Number(rawQty))) : null;
                const isTaxable = src.IsTaxable !== undefined ? Boolean(src.IsTaxable) : true;
                const isTscApplied = Boolean(src.IsTSCApplied ?? src.IsExcisable ?? false);
                const salesRate = src.SalesRate !== undefined && src.SalesRate !== null ? Number(src.SalesRate) : null;
                const purchaseRate = src.PurchaseRate !== undefined && src.PurchaseRate !== null ? Number(src.PurchaseRate) : null;
                const mappedType = mapAccountingGroupToInventoryType(itemGroup, itemName);
                if (itemGroup) syncedGroups.add(String(itemGroup));

                const orConds = [];
                if (extId !== undefined && extId !== null) {
                    orConds.push({ accountingItemId: String(extId), accountingProvider: code });
                }
                if (extKey) orConds.push({ accountingItemKey: String(extKey) });
                if (itemCode) orConds.push({ itemCode: String(itemCode), accountingProvider: code });

                const existing = orConds.length > 0
                    ? await req.prisma.inventoryItem.findFirst({
                        where: { ispId: req.ispId, customerId: null, status: { not: 'ASSIGNED_TO_CUSTOMER' }, OR: orConds }
                    })
                    : null;

                const anyExisting = existing || (orConds.length > 0
                    ? await req.prisma.inventoryItem.findFirst({
                        where: { ispId: req.ispId, OR: orConds },
                        select: { id: true }
                    })
                    : null);

                const metadataPayload = {
                    name: itemName,
                    type: existing ? (existing.accountingItemId ? mappedType : existing.type) : mappedType,
                    ...(parsedQty !== null ? { qty: Math.max(1, parsedQty), availableQty: parsedQty } : {}),
                    accountingItemId: extId !== undefined && extId !== null ? String(extId) : null,
                    accountingItemKey: extKey ? String(extKey) : null,
                    accountingProvider: code,
                    itemGroup: itemGroup ? String(itemGroup) : null,
                    itemCode: itemCode ? String(itemCode) : null,
                    unit: unit ? String(unit) : null,
                    unitSymbol: unitSymbol ? String(unitSymbol) : null,
                    isTaxable,
                    isTscApplied,
                    salesRate,
                    purchaseRate,
                    updatedAt: new Date()
                };

                if (existing) {
                    // Only update unassigned stock/catalog rows; never overwrite customer-assigned device records
                    await req.prisma.inventoryItem.update({
                        where: { id: existing.id },
                        data: metadataPayload
                    });
                    updatedCount++;
                } else if (!anyExisting) {
                    await req.prisma.inventoryItem.create({
                        data: {
                            ...metadataPayload,
                            type: mappedType,
                            status: 'IN_STOCK',
                            condition: 'Good',
                            ispId: req.ispId,
                            qty: 1,
                            availableQty: 1
                        }
                    });
                    createdCount++;
                }
                totalSynced++;
            }
        }

        res.json({
            success: true,
            providers,
            syncedCount: totalSynced,
            createdCount,
            updatedCount,
            itemGroups: Array.from(syncedGroups).sort()
        });
    } catch (err) {
        next(err);
    }
}

async function revalidateAccountingItems(req, res, next) {
    try {
        const { ServiceFactory } = require('../lib/clients/ServiceFactory');
        const billingClients = await ServiceFactory.getActiveBillingClients(req.ispId, req.prisma);

        const localItems = await req.prisma.inventoryItem.findMany({
            where: { ispId: req.ispId }
        });

        // Gather used item names / codes from local paid orders and accounting sales invoices
        const usedKeys = new Set();
        const localPaidOrderDetails = await req.prisma.orderDetail.findMany({
            where: {
                order: { customer: { ispId: req.ispId }, isDeleted: false, isActive: true }
            },
            select: { itemName: true, referenceId: true }
        }).catch(() => []);
        for (const d of localPaidOrderDetails) {
            if (d.itemName) usedKeys.add(String(d.itemName).trim().toLowerCase());
            if (d.referenceId) usedKeys.add(String(d.referenceId).trim().toUpperCase());
        }

        const accountingItemMap = new Map();
        for (const { code, client } of (billingClients || [])) {
            try {
                if (client?.item?.list) {
                    const rawResp = await client.item.list();
                    const extItems = Array.isArray(rawResp)
                        ? rawResp
                        : (Array.isArray(rawResp?.Data) ? rawResp.Data : (Array.isArray(rawResp?.data) ? rawResp.data : []));
                    for (const it of extItems) {
                        const kId = it.Id ?? it.id;
                        const kCode = String(it.Code ?? it.code ?? '').trim().toUpperCase();
                        const kName = String(it.Name ?? it.name ?? '').trim().toLowerCase();
                        if (kId !== undefined) accountingItemMap.set(`id:${code}:${kId}`, it);
                        if (kCode) accountingItemMap.set(`code:${kCode}`, it);
                        if (kName) accountingItemMap.set(`name:${kName}`, it);
                    }
                }
                if (client?.sales?.list) {
                    const rawSales = await client.sales.list().catch(() => []);
                    const salesList = Array.isArray(rawSales)
                        ? rawSales
                        : (Array.isArray(rawSales?.Data) ? rawSales.Data : (Array.isArray(rawSales?.data) ? rawSales.data : []));
                    for (const inv of salesList) {
                        const details = inv.Detail || inv.detail || inv.Details || inv.details || [];
                        if (Array.isArray(details)) {
                            for (const line of details) {
                                const n = line.Item || line.item || line.ItemName || line.itemName;
                                const ref = line.ItemReferenceId || line.itemReferenceId || line.Code || line.code;
                                if (n) usedKeys.add(String(n).trim().toLowerCase());
                                if (ref) usedKeys.add(String(ref).trim().toUpperCase());
                            }
                        }
                    }
                }
            } catch (err) {
                console.warn(`[Revalidate] Provider ${code} check warning:`, err.message);
            }
        }

        let revalidatedCount = 0;
        let usedCount = 0;
        for (const item of localItems) {
            const nameKey = String(item.name || '').trim().toLowerCase();
            const codeKey = String(item.itemCode || '').trim().toUpperCase();
            const extMatch =
                (item.accountingItemId && item.accountingProvider && accountingItemMap.get(`id:${item.accountingProvider}:${item.accountingItemId}`)) ||
                (codeKey && accountingItemMap.get(`code:${codeKey}`)) ||
                (nameKey && accountingItemMap.get(`name:${nameKey}`));

            const isUsed = Boolean(
                item.customerId ||
                item.status === 'ASSIGNED_TO_CUSTOMER' ||
                (nameKey && usedKeys.has(nameKey)) ||
                (codeKey && usedKeys.has(codeKey)) ||
                Boolean(extMatch?.IsUsed ?? extMatch?.isUsed)
            );
            const note = isUsed
                ? (item.customerId ? 'Assigned to customer & synced' : 'Used in accounting / invoice')
                : (extMatch ? 'Verified in accounting catalog' : null);

            await req.prisma.inventoryItem.update({
                where: { id: item.id },
                data: {
                    isUsedInAccounting: isUsed,
                    accountingUsedNote: note,
                    updatedAt: new Date()
                }
            });
            revalidatedCount++;
            if (isUsed) usedCount++;
        }

        res.json({ success: true, revalidatedCount, usedCount });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    listInventoryItems,
    listInventoryItemGroups,
    syncItemsFromAccounting,
    revalidateAccountingItems,
    addInventoryItem,
    updateInventoryItem,
    deleteInventoryItem,
    bulkAddInventoryItems,
    transferItem,
    bulkTransferItems,
    returnItem,
    getItemLogs,
    assignInventoryItem,
    listMyAssignedInventory
};

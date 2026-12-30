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

function isPrivilegedInventoryUser(req) {
    const roleLower = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    if (perms.includes('inventory_usage_approve')) return true;
    return (
        ['administrator', 'admin', 'super admin', 'superadmin', 'super_admin', 'isp_admin', 'isp admin', 'global manager', 'global support', 'branch admin'].includes(roleLower) ||
        roleLower.startsWith('global') ||
        roleLower.includes('inventory')
    );
}

async function assertCanModifyApprovedUsageItem(req, itemIds) {
    if (isPrivilegedInventoryUser(req)) return;
    const ids = (Array.isArray(itemIds) ? itemIds : [itemIds]).map(Number).filter(id => !isNaN(id) && id > 0);
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(',');
    const approvedRows = await req.prisma.$queryRawUnsafe(
        `SELECT id, inventoryItemId FROM \`inventory_usage_records\` WHERE ispId = ? AND status = 'APPROVED' AND inventoryItemId IN (${placeholders}) LIMIT 1`,
        Number(req.ispId),
        ...ids
    ).catch(() => []);
    if (Array.isArray(approvedRows) && approvedRows.length > 0) {
        throw Object.assign(
            new Error('Access denied: This item has an approved usage record. Only Admin, Global Support, Branch Admin, or Inventory users can edit, return, reassign, or change its status.'),
            { statusCode: 403 }
        );
    }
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

        const isOntOrRouterProvisioning =
            forProvisioning === 'true' && (normalizedType === 'ONT' || normalizedType === 'ROUTE');

        const where = {
            ispId,
            ...(isOntOrRouterProvisioning
                ? { type: { in: ['ONT', 'ROUTE'] } }
                : (normalizedType ? { type: normalizedType } : {})),
            ...(itemGroup && itemGroup !== 'ALL' && { itemGroup: String(itemGroup).trim() }),
            ...(userId && !forProvisioning && { userId: Number(userId) }),
            ...(customerId && { customerId: Number(customerId) }),
            ...(serialNumber && { serialNumber: { contains: serialNumber } })
        };

        if (forProvisioning === 'true') {
            const { isGlobalUnrestrictedProvisionUser } = require('../utils/nepurixBatchHelper');
            const isGlobalProvisioner = isGlobalUnrestrictedProvisionUser(req, branchFilter);
            where.customerId = null;
            if (isGlobalProvisioner) {
                // Global Admin / Global Support / Global Inventory / Global Accounts (not branch-scoped) can see all available devices
                where.status = { in: ['ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'IN_STOCK', 'RETURNED'] };
            } else if (resellerCtx.isReseller) {
                // Reseller branches/orgs manage and assign from their own reseller inventory pool (never HQ/non-reseller stock)
                where.status = { in: ['ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'IN_STOCK', 'RETURNED'] };
            } else {
                // Branch-scoped users can ONLY provision devices assigned to them
                where.status = 'ASSIGNED_TO_USER';
                where.userId = Number(req.user?.id);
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
                { itemCode: { contains: rawSearch } },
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

            // Also match items whose synced batches match by BatchNo (MAC), SNO, PON SNO, Item Name, or Batch ID
            const numericBatch = /^\d+$/.test(rawSearch) ? Number(rawSearch) : null;
            const batchSearchOr = [
                { batchNo: { contains: rawSearch } },
                { serialNumber: { contains: rawSearch } },
                { ponSerialNumber: { contains: rawSearch } },
                { itemName: { contains: rawSearch } }
            ];
            if (normalizedSearch && normalizedSearch !== rawSearch) {
                batchSearchOr.push(
                    { batchNo: { contains: normalizedSearch } },
                    { serialNumber: { contains: normalizedSearch } },
                    { ponSerialNumber: { contains: normalizedSearch } }
                );
            }
            if (numericBatch && Number.isInteger(numericBatch)) {
                batchSearchOr.push({ accountingBatchId: numericBatch });
            }
            const matchedBatches = await req.prisma.inventoryItemBatch.findMany({
                where: { ispId, OR: batchSearchOr },
                select: { inventoryItemId: true, accountingItemId: true },
                take: 250
            }).catch(() => []);
            const matchedInvIds = [...new Set(matchedBatches.map(b => b.inventoryItemId).filter(Boolean))];
            const matchedAccIds = [...new Set(matchedBatches.map(b => b.accountingItemId).filter(Boolean).map(String))];
            if (matchedInvIds.length) {
                searchOrConditions.push({ id: { in: matchedInvIds } });
            }
            if (matchedAccIds.length) {
                searchOrConditions.push({ accountingItemId: { in: matchedAccIds } });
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
                ...(forProvisioning === 'true' ? { take: 1000 } : (includeLogsFlag ? { take: search ? 500 : 300 } : {}))
            });
        }

        const branchIds = [...new Set(items.map(item => item.branchId).filter(Boolean))];
        const userIds = [...new Set(items.map(item => item.userId).filter(Boolean))];
        const customerIds = [...new Set(items.map(item => item.customerId).filter(Boolean))];
        const vendorIds = [...new Set(items.map(item => item.vendorId).filter(Boolean))];
        const itemIds = items.map(item => item.id);

        const accIds = [...new Set(items.map(i => i.accountingItemId).filter(Boolean).map(String))];
        const [branches, users, customers, vendors, logs, allItemBatches] = await Promise.all([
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
                : [],
            (itemIds.length || accIds.length)
                ? req.prisma.inventoryItemBatch.findMany({
                    where: {
                        ispId,
                        OR: [
                            ...(itemIds.length ? [{ inventoryItemId: { in: itemIds } }] : []),
                            ...(accIds.length ? [{ accountingItemId: { in: accIds } }] : [])
                        ]
                    },
                    select: { id: true, inventoryItemId: true, accountingItemId: true, stockQty: true, status: true, customerId: true }
                }).catch(() => [])
                : []
        ]);

        const { computeBatchQtySummary } = require('../utils/nepurixBatchHelper');
        const branchById = new Map(branches.map(branch => [branch.id, branch]));
        const userById = new Map(users.map(user => [user.id, user]));
        const customerById = new Map(customers.map(customer => [customer.id, customer]));
        const vendorById = new Map(vendors.map(vendor => [vendor.id, vendor]));
        const batchesByItemId = new Map();
        const batchesByAccId = new Map();
        for (const b of allItemBatches) {
            if (b.inventoryItemId) {
                if (!batchesByItemId.has(b.inventoryItemId)) batchesByItemId.set(b.inventoryItemId, []);
                batchesByItemId.get(b.inventoryItemId).push(b);
            }
            if (b.accountingItemId) {
                const k = String(b.accountingItemId);
                if (!batchesByAccId.has(k)) batchesByAccId.set(k, []);
                batchesByAccId.get(k).push(b);
            }
        }
        const logsByItemId = new Map();

        logs.forEach(log => {
            if (!logsByItemId.has(log.inventoryItemId)) logsByItemId.set(log.inventoryItemId, []);
            logsByItemId.get(log.inventoryItemId).push(log);
        });

        const enrichedItems = items.map(item => {
            const seenBatchIds = new Set();
            const mergedBatches = [];
            for (const b of (batchesByItemId.get(item.id) || [])) {
                if (!seenBatchIds.has(b.id)) {
                    seenBatchIds.add(b.id);
                    mergedBatches.push(b);
                }
            }
            if (item.accountingItemId) {
                for (const b of (batchesByAccId.get(String(item.accountingItemId)) || [])) {
                    if (!seenBatchIds.has(b.id)) {
                        seenBatchIds.add(b.id);
                        mergedBatches.push(b);
                    }
                }
            }
            const batchSummary = mergedBatches.length ? computeBatchQtySummary(mergedBatches) : null;
            const hasBatches = Boolean(batchSummary && batchSummary.batchCount > 0);
            const isMultiBatchParent = Boolean(batchSummary && batchSummary.batchCount > 1);
            const effectiveQty = hasBatches ? batchSummary.totalQty : Number(item.qty || 1);
            const effectiveAvail = hasBatches ? batchSummary.remainingQty : Number(item.availableQty ?? item.qty ?? 0);
            const effectiveUsed = hasBatches ? batchSummary.usedQty : Math.max(0, effectiveQty - effectiveAvail);

            return {
                ...item,
                ...(isMultiBatchParent ? {
                    serialNumber: null,
                    macAddress: null,
                    ponSerialNumber: null,
                    status: 'IN_STOCK',
                    branchId: null,
                    userId: null,
                    customerId: null,
                    assignedRoleId: null
                } : {}),
                qty: effectiveQty,
                availableQty: effectiveAvail,
                usedQty: effectiveUsed,
                batchCount: batchSummary ? batchSummary.batchCount : 0,
                batchAvailableCount: batchSummary ? batchSummary.batchAvailableCount : 0,
                batchUsedCount: batchSummary ? batchSummary.batchUsedCount : 0,
                batchTotalQty: batchSummary ? batchSummary.totalQty : 0,
                batchRemainingQty: batchSummary ? batchSummary.remainingQty : 0,
                batchUsedQty: batchSummary ? batchSummary.usedQty : 0,
                branch: isMultiBatchParent ? null : (item.branchId ? branchById.get(item.branchId) || null : null),
                user: isMultiBatchParent ? null : (item.userId ? userById.get(item.userId) || null : null),
                customer: isMultiBatchParent ? null : (item.customerId ? customerById.get(item.customerId) || null : null),
                vendor: item.vendorId ? vendorById.get(item.vendorId) || null : null,
                ...(includeLogsFlag && { logs: logsByItemId.get(item.id) || [] })
            };
        });

        // When provisioning hardware devices (ONT / Router / STB), only return items that have a Batch ID
        const finalEnrichedItems =
            forProvisioning === 'true' && normalizedType !== 'DROPWIRE'
                ? enrichedItems.filter(item => Number(item.batchCount || 0) > 0 || Boolean(item.accountingBatchId))
                : enrichedItems;

        // The frontend expects { success: true, data: items } for the lifecycle component
        if (includeLogsFlag) {
            const batchWhere = { ispId };
            if (where.branchId) batchWhere.branchId = where.branchId;
            if (search) {
                const rawSearch = String(search).trim();
                const normSearch = rawSearch.replace(/[^a-zA-Z0-9]/g, '');
                const numSearch = /^\d+$/.test(rawSearch) ? Number(rawSearch) : null;
                batchWhere.OR = [
                    { batchNo: { contains: rawSearch } },
                    { serialNumber: { contains: rawSearch } },
                    { ponSerialNumber: { contains: rawSearch } },
                    { itemName: { contains: rawSearch } },
                    ...(normSearch && normSearch !== rawSearch ? [
                        { batchNo: { contains: normSearch } },
                        { serialNumber: { contains: normSearch } },
                        { ponSerialNumber: { contains: normSearch } }
                    ] : []),
                    ...(numSearch ? [{ accountingBatchId: numSearch }] : [])
                ];
            }

            const lifecycleBatches = await req.prisma.inventoryItemBatch.findMany({
                where: batchWhere,
                orderBy: { updatedAt: 'desc' },
                take: 1500
            }).catch(() => []);

            const bParentIds = [...new Set(lifecycleBatches.map(b => b.inventoryItemId).filter(Boolean))];
            const bAccIds = [...new Set(lifecycleBatches.map(b => b.accountingItemId).filter(Boolean).map(String))];
            const bBranchIds = [...new Set(lifecycleBatches.map(b => b.branchId).filter(Boolean))];
            const bUserIds = [...new Set(lifecycleBatches.map(b => b.userId).filter(Boolean))];
            const bCustIds = [...new Set(lifecycleBatches.map(b => b.customerId).filter(Boolean))];

            const [bParents, bBranches, bUsers, bCustomers, bRawLogs] = await Promise.all([
                (bParentIds.length || bAccIds.length)
                    ? req.prisma.InventoryItem.findMany({
                        where: {
                            ispId,
                            OR: [
                                ...(bParentIds.length ? [{ id: { in: bParentIds } }] : []),
                                ...(bAccIds.length ? [{ accountingItemId: { in: bAccIds } }] : [])
                            ]
                        },
                        select: { id: true, name: true, type: true, itemCode: true, itemGroup: true, unit: true, unitSymbol: true, accountingItemId: true }
                    }).catch(() => [])
                    : [],
                bBranchIds.length ? req.prisma.Branch.findMany({ where: { id: { in: bBranchIds } }, select: { id: true, name: true } }).catch(() => []) : [],
                bUserIds.length ? req.prisma.user.findMany({ where: { id: { in: bUserIds } }, select: { id: true, name: true, email: true } }).catch(() => []) : [],
                bCustIds.length ? req.prisma.customer.findMany({
                    where: { id: { in: bCustIds } },
                    select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
                }).catch(() => []) : [],
                bParentIds.length
                    ? req.prisma.InventoryLog.findMany({
                        where: { inventoryItemId: { in: bParentIds } },
                        orderBy: { createdAt: 'desc' },
                        take: 2000
                    }).catch(() => [])
                    : []
            ]);

            const allLogsToEnrich = [...logs, ...bRawLogs];
            const enrichedLogMap = await enrichInventoryLogsWithActors(req.prisma, allLogsToEnrich);
            const enrichedParentItems = finalEnrichedItems.map(it => ({
                ...it,
                logs: (it.logs || []).map(l => enrichedLogMap.get(l.id) || l)
            }));

            const bParentById = new Map(bParents.map(p => [p.id, p]));
            const bParentByAcc = new Map(bParents.filter(p => p.accountingItemId).map(p => [String(p.accountingItemId), p]));
            const bBranchMap = new Map(bBranches.map(br => [br.id, br]));
            const bUserMap = new Map(bUsers.map(u => [u.id, u]));
            const bCustMap = new Map(bCustomers.map(c => [c.id, c]));

            const bLogsByParentId = new Map();
            for (const l of bRawLogs) {
                const enriched = enrichedLogMap.get(l.id) || l;
                if (!bLogsByParentId.has(l.inventoryItemId)) bLogsByParentId.set(l.inventoryItemId, []);
                bLogsByParentId.get(l.inventoryItemId).push(enriched);
            }

            const batchRows = lifecycleBatches.map(b => {
                const parent = (b.inventoryItemId && bParentById.get(b.inventoryItemId)) || (b.accountingItemId && bParentByAcc.get(String(b.accountingItemId))) || null;
                const parentId = parent?.id || b.inventoryItemId || null;
                const pLogs = parentId ? (bLogsByParentId.get(parentId) || []) : [];
                const matchedLogs = filterLogsForBatch(pLogs, b);
                const rawHex = String(b.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
                const formattedMac = rawHex.length === 12 ? formatEponMacAddress(rawHex) : null;
                return {
                    id: `batch-${b.id}`,
                    recordKind: 'BATCH',
                    batchId: b.id,
                    accountingBatchId: b.accountingBatchId,
                    inventoryItemId: parentId,
                    name: parent?.name || b.itemName || `Item #${b.accountingItemId || b.id}`,
                    type: parent?.type || 'ONT',
                    itemCode: parent?.itemCode || null,
                    itemGroup: parent?.itemGroup || null,
                    unit: parent?.unit || null,
                    unitSymbol: parent?.unitSymbol || null,
                    batchNo: b.batchNo || null,
                    serialNumber: b.serialNumber || null,
                    ponSerialNumber: b.ponSerialNumber || null,
                    macAddress: formattedMac || null,
                    qty: b.stockQty ?? 1,
                    status: b.status || 'IN_STOCK',
                    branch: b.branchId ? bBranchMap.get(b.branchId) || null : null,
                    user: b.userId ? bUserMap.get(b.userId) || null : null,
                    customer: b.customerId ? bCustMap.get(b.customerId) || null : null,
                    updatedAt: b.updatedAt,
                    logs: matchedLogs
                };
            });

            return res.json({ success: true, data: [...batchRows, ...enrichedParentItems] });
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
                items: finalEnrichedItems,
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

        res.json(finalEnrichedItems);
    } catch (err) {
        next(err);
    }
}

async function listMyAssignedInventory(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const userId = Number(req.user.id);

        const [currentUser, directItems, assignedBatches] = await Promise.all([
            req.prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    name: true,
                    branchId: true,
                    branch: { select: { id: true, name: true, parentBranchId: true } }
                }
            }).catch(() => null),
            req.prisma.InventoryItem.findMany({
                where: { ispId, userId, customerId: null },
                orderBy: { updatedAt: 'desc' }
            }),
            req.prisma.inventoryItemBatch.findMany({
                where: { ispId, userId, customerId: null },
                orderBy: { updatedAt: 'desc' }
            })
        ]);

        const parentItemIds = [...new Set(assignedBatches.map(b => b.inventoryItemId).filter(Boolean))];
        const parentAccIds = [...new Set(assignedBatches.map(b => b.accountingItemId).filter(Boolean).map(String))];
        const branchIds = [...new Set([
            ...directItems.map(i => i.branchId).filter(Boolean),
            ...assignedBatches.map(b => b.branchId).filter(Boolean),
            currentUser?.branchId
        ].filter(Boolean))];

        const [parentItems, branches, recentLogs] = await Promise.all([
            (parentItemIds.length || parentAccIds.length)
                ? req.prisma.InventoryItem.findMany({
                    where: {
                        ispId,
                        OR: [
                            ...(parentItemIds.length ? [{ id: { in: parentItemIds } }] : []),
                            ...(parentAccIds.length ? [{ accountingItemId: { in: parentAccIds } }] : [])
                        ]
                    },
                    select: { id: true, name: true, type: true, model: true, itemCode: true, unit: true, unitSymbol: true, accountingItemId: true }
                })
                : [],
            branchIds.length
                ? req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
                : [],
            (directItems.length || parentItemIds.length)
                ? req.prisma.InventoryLog.findMany({
                    where: {
                        inventoryItemId: { in: [...new Set([...directItems.map(i => i.id), ...parentItemIds])] },
                        toEntityId: userId,
                        entityType: 'USER'
                    },
                    orderBy: { createdAt: 'desc' },
                    take: 100
                }).catch(() => [])
                : []
        ]);

        const parentById = new Map(parentItems.map(p => [p.id, p]));
        const parentByAccId = new Map(parentItems.filter(p => p.accountingItemId).map(p => [String(p.accountingItemId), p]));
        const branchMap = new Map(branches.map(b => [b.id, b]));

        const returnTargetBranch = currentUser?.branchId
            ? { id: currentUser.branchId, name: currentUser.branch?.name || branchMap.get(currentUser.branchId)?.name || `Branch #${currentUser.branchId}` }
            : { id: null, name: 'Head Office' };

        const directMapped = directItems.map(item => {
            const latestLog = recentLogs.find(l => l.inventoryItemId === item.id);
            const itemBranch = item.branchId ? branchMap.get(item.branchId) || null : null;
            return {
                ...item,
                recordKind: 'ITEM',
                branch: itemBranch,
                custodyNote: latestLog?.note || null,
                returnTargetBranch: currentUser?.branchId
                    ? returnTargetBranch
                    : (itemBranch ? { id: itemBranch.id, name: itemBranch.name } : { id: null, name: 'Head Office' })
            };
        });

        const batchMapped = assignedBatches.map(b => {
            const parent = (b.inventoryItemId && parentById.get(b.inventoryItemId)) || (b.accountingItemId && parentByAccId.get(String(b.accountingItemId))) || null;
            const batchBranch = b.branchId ? branchMap.get(b.branchId) || null : null;
            const latestLog = recentLogs.find(l =>
                l.inventoryItemId === (parent?.id || b.inventoryItemId) &&
                (!b.batchNo || String(l.note || '').includes(String(b.batchNo)) || String(l.note || '').includes(`#${b.accountingBatchId}`))
            ) || recentLogs.find(l => l.inventoryItemId === (parent?.id || b.inventoryItemId));
            const rawHex = String(b.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
            const formattedMac = rawHex.length === 12 ? formatEponMacAddress(rawHex) : null;
            return {
                id: b.id,
                recordKind: 'BATCH',
                batchId: b.id,
                accountingBatchId: b.accountingBatchId,
                inventoryItemId: parent?.id || b.inventoryItemId || null,
                name: parent?.name || b.itemName || `Item #${b.accountingItemId || b.id}`,
                type: parent?.type || 'ONT',
                model: parent?.model || null,
                itemCode: parent?.itemCode || null,
                unit: parent?.unit || null,
                unitSymbol: parent?.unitSymbol || null,
                batchNo: b.batchNo,
                serialNumber: b.serialNumber || null,
                ponSerialNumber: b.ponSerialNumber || null,
                macAddress: formattedMac || null,
                qty: b.stockQty ?? 1,
                availableQty: b.stockQty ?? 1,
                status: b.status || 'ASSIGNED_TO_USER',
                branchId: b.branchId,
                branch: batchBranch,
                userId: b.userId,
                updatedAt: b.updatedAt,
                custodyNote: latestLog?.note || null,
                returnTargetBranch: currentUser?.branchId
                    ? returnTargetBranch
                    : (batchBranch ? { id: batchBranch.id, name: batchBranch.name } : { id: null, name: 'Head Office' })
            };
        });

        const combined = [...batchMapped, ...directMapped].sort(
            (a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime()
        );

        if (String(req.query?.includeMeta || '').toLowerCase() === 'true') {
            return res.json({
                success: true,
                items: combined,
                returnTargetBranch
            });
        }
        res.json(combined);
    } catch (err) {
        next(err);
    }
}

/**
 * Staff member returns their OWN assigned device/batch strictly to their parent branch / sub-branch (never to another user).
 */
async function returnMyAssignedDevice(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const userId = Number(req.user.id);
        const { recordKind, id, note } = req.body || {};
        const numericId = Number(id);
        if (!Number.isInteger(numericId) || numericId <= 0) {
            return res.status(400).json({ error: 'Valid device or batch ID is required.' });
        }

        const currentUser = await req.prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                name: true,
                email: true,
                branchId: true,
                branch: { select: { id: true, name: true } }
            }
        });
        if (!currentUser) {
            return res.status(404).json({ error: 'User not found' });
        }
        const actorName = currentUser.name || currentUser.email || `User #${userId}`;
        const cleanNote = String(note || '').trim();
        const kind = String(recordKind || 'ITEM').toUpperCase();

        if (kind === 'BATCH') {
            const batch = await req.prisma.inventoryItemBatch.findFirst({
                where: { id: numericId, ispId, userId, customerId: null }
            });
            if (!batch) {
                return res.status(404).json({ error: 'Assigned batch device not found in your custody.' });
            }

            const targetBranchId = currentUser.branchId || batch.branchId || null;
            const targetBranch = targetBranchId
                ? await req.prisma.Branch.findUnique({ where: { id: Number(targetBranchId) }, select: { id: true, name: true } }).catch(() => null)
                : null;
            const targetStatus = targetBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
            const destLabel = targetBranch ? `${targetBranch.name} (Branch Stock)` : 'Head Office (In Stock)';

            const { recalculateInventoryItemQtyFromBatches } = require('../utils/nepurixBatchHelper');

            const updated = await req.prisma.$transaction(async (tx) => {
                const saved = await tx.inventoryItemBatch.update({
                    where: { id: batch.id },
                    data: {
                        userId: null,
                        branchId: targetBranchId ? Number(targetBranchId) : null,
                        status: targetStatus,
                        stockQty: Number(batch.stockQty || 0) <= 0 ? 1 : Number(batch.stockQty)
                    }
                });

                let parentItemId = batch.inventoryItemId || null;
                if (!parentItemId && batch.accountingItemId) {
                    const p = await tx.InventoryItem.findFirst({
                        where: { ispId, accountingItemId: String(batch.accountingItemId) },
                        select: { id: true }
                    }).catch(() => null);
                    parentItemId = p?.id || null;
                }
                if (parentItemId) {
                    await recalculateInventoryItemQtyFromBatches(tx, ispId, parentItemId, batch.accountingItemId);
                    await tx.InventoryLog.create({
                        data: {
                            inventoryItemId: parentItemId,
                            fromStatus: batch.status || 'ASSIGNED_TO_USER',
                            toStatus: targetStatus,
                            fromEntityId: userId,
                            toEntityId: targetBranchId ? Number(targetBranchId) : null,
                            entityType: targetBranchId ? 'BRANCH' : 'HEAD_OFFICE',
                            actionByUserId: userId,
                            note: `Returned to ${destLabel} | Batch: ${batch.batchNo || `#${batch.accountingBatchId}`} (#${batch.accountingBatchId}) | Returned By: ${actorName} (#${userId})${cleanNote ? ` | Note: ${cleanNote}` : ''}`
                        }
                    });
                }
                return saved;
            });

            return res.json({
                success: true,
                message: `Device returned to ${destLabel}`,
                data: updated
            });
        }

        // Direct non-batch InventoryItem assigned to this user
        const item = await req.prisma.InventoryItem.findFirst({
            where: { id: numericId, ispId, userId, customerId: null }
        });
        if (!item) {
            return res.status(404).json({ error: 'Assigned device not found in your custody.' });
        }

        const targetBranchId = currentUser.branchId || item.branchId || null;
        const targetBranch = targetBranchId
            ? await req.prisma.Branch.findUnique({ where: { id: Number(targetBranchId) }, select: { id: true, name: true } }).catch(() => null)
            : null;
        const targetStatus = targetBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
        const destLabel = targetBranch ? `${targetBranch.name} (Branch Stock)` : 'Head Office (In Stock)';

        const updated = await req.prisma.$transaction(async (tx) => {
            const saved = await tx.InventoryItem.update({
                where: { id: item.id },
                data: {
                    userId: null,
                    branchId: targetBranchId ? Number(targetBranchId) : null,
                    status: targetStatus,
                    updatedAt: new Date()
                }
            });

            await tx.InventoryLog.create({
                data: {
                    inventoryItemId: item.id,
                    fromStatus: item.status,
                    toStatus: targetStatus,
                    fromEntityId: userId,
                    toEntityId: targetBranchId ? Number(targetBranchId) : null,
                    entityType: targetBranchId ? 'BRANCH' : 'HEAD_OFFICE',
                    actionByUserId: userId,
                    note: `Returned to ${destLabel} | Returned By: ${actorName} (#${userId})${cleanNote ? ` | Note: ${cleanNote}` : ''}`
                }
            });
            return saved;
        });

        return res.json({
            success: true,
            message: `Device returned to ${destLabel}`,
            data: updated
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Add a new inventory item
 */
async function addInventoryItem(req, res, next) {
    try {
        const { getMasterInventorySettings } = require('../utils/nepurixBatchHelper');
        const masterSettings = await getMasterInventorySettings(req.prisma, req.ispId);
        if (!masterSettings.allowLocalInventoryItemCreation) {
            return res.status(403).json({
                error: 'Local inventory item creation is disabled in System Settings. Items must be pulled from Accounting Service.'
            });
        }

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
        const {
            type, name, serialNumber, model, ponSerialNumber, ponVendorIdIncluded, macAddress, branchId, qty, condition, vendorId,
            unit, unitSymbol, itemGroup, itemCode
        } = req.body;
        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        await assertCanModifyApprovedUsageItem(req, item.id);
        if ((item.status === 'DAMAGED' || item.status === 'FAULTY') && req.body?.status !== 'REFURBISHED') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const { getItemBatchCount } = require('../utils/nepurixBatchHelper');
        const itemBatchCount = await getItemBatchCount(req.prisma, req.ispId, item);
        const isMultiBatch = itemBatchCount > 1;

        const data = {
            ...(type !== undefined && { type: normalizeInventoryType(type) || item.type }),
            ...(name !== undefined && { name }),
            ...(!isMultiBatch && serialNumber !== undefined && { serialNumber: serialNumber || null }),
            ...(model !== undefined && { model: model || null }),
            ...(!isMultiBatch && ponSerialNumber !== undefined && { ponSerialNumber: ponSerialNumber || null }),
            ...(ponVendorIdIncluded !== undefined && { ponVendorIdIncluded: Boolean(ponVendorIdIncluded) }),
            ...(!isMultiBatch && macAddress !== undefined && { macAddress: macAddress ? formatEponMacAddress(macAddress) : null }),
            ...(condition !== undefined && { condition: condition || null }),
            ...(unit !== undefined && { unit: unit ? String(unit) : null }),
            ...(unitSymbol !== undefined && { unitSymbol: unitSymbol ? String(unitSymbol) : null }),
            ...(itemGroup !== undefined && { itemGroup: itemGroup ? String(itemGroup) : null }),
            ...(itemCode !== undefined && { itemCode: itemCode ? String(itemCode) : null }),
            ...(vendorId !== undefined && { vendorId: vendorId === null || vendorId === '' || vendorId === 'none' ? null : Number(vendorId) }),
            updatedAt: new Date()
        };

        if (!isMultiBatch && branchId !== undefined) {
            data.branchId = branchId === null || branchId === '' || branchId === 'none' ? null : Number(branchId);
            if (!item.customerId && !item.userId && !item.assignedRoleId) {
                data.status = data.branchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
            }
        }

        if (!isMultiBatch && qty !== undefined) {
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
        await assertCanModifyApprovedUsageItem(req, item.id);
        if ((item.status === 'DAMAGED' || item.status === 'FAULTY') && req.body?.status !== 'REFURBISHED') {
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
        await assertCanModifyApprovedUsageItem(req, item.id);
        const { getItemBatchCount } = require('../utils/nepurixBatchHelper');
        const transferBatchCount = await getItemBatchCount(req.prisma, req.ispId, item);
        if (transferBatchCount > 1) {
            return res.status(400).json({
                error: `"${item.name || 'This item'}" has ${transferBatchCount} batches. Please assign/transfer individual batches from View Batch Details or Stock Issue instead of assigning the parent item.`
            });
        }
        if ((item.status === 'DAMAGED' || item.status === 'FAULTY') && req.body?.status !== 'REFURBISHED') {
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
        const { status, note, toBranchId, receivedByUserId, returnTarget } = req.body || {}; // status: IN_STOCK, ASSIGNED_TO_BRANCH, or FAULTY

        const item = await req.prisma.InventoryItem.findUnique({
            where: { id: Number(itemId) }
        });

        if (!item || item.ispId !== req.ispId) {
            return res.status(404).json({ error: 'Item not found' });
        }
        await assertCanModifyApprovedUsageItem(req, item.id);
        if ((item.status === 'DAMAGED' || item.status === 'FAULTY') && req.body?.status !== 'REFURBISHED') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const {
            validateStaffReceiver,
            findMatchingBatchForDevice,
            recalculateInventoryItemQtyFromBatches,
            getItemBatchCount,
            buildCustodyReturnNote
        } = require('../utils/nepurixBatchHelper');

        const actorUser = req.user?.id
            ? await req.prisma.user.findUnique({ where: { id: Number(req.user.id) }, select: { id: true, name: true, email: true } }).catch(() => null)
            : null;
        const actorName = actorUser?.name || req.user?.name || req.user?.email || `User #${req.user?.id || ''}`;

        let receiver = null;
        if (receivedByUserId !== undefined && receivedByUserId !== null && receivedByUserId !== '') {
            try {
                receiver = await validateStaffReceiver(req.prisma, req.ispId, receivedByUserId);
            } catch (valErr) {
                return res.status(valErr.statusCode || 400).json({ error: valErr.message });
            }
        }

        const fromStatus = item.status;
        const oldCustomerId = item.customerId;
        const oldCustomer = oldCustomerId
            ? await req.prisma.customer.findUnique({ where: { id: oldCustomerId }, select: { customerUniqueId: true } }).catch(() => null)
            : null;

        const assignToReceiverCustody = Boolean(receiver && status !== 'FAULTY' && String(returnTarget || '').toUpperCase() !== 'STOCK');
        const resolvedBranchId = toBranchId
            ? Number(toBranchId)
            : (receiver?.branchId || item.branchId || null);
        const targetStatus = assignToReceiverCustody
            ? 'ASSIGNED_TO_USER'
            : (status
                ? (status === 'IN_STOCK' && resolvedBranchId ? 'ASSIGNED_TO_BRANCH' : status)
                : (resolvedBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK'));

        const deviceMatchOr = [{ inventoryItemId: Number(item.id) }];
        if (item.serialNumber) deviceMatchOr.push({ serialNumber: item.serialNumber });
        if (item.macAddress) deviceMatchOr.push({ macAddress: item.macAddress });

        const assignedDevice = oldCustomerId
            ? await req.prisma.CustomerDevice.findFirst({
                where: { customerId: oldCustomerId, OR: deviceMatchOr },
                select: { id: true, serialNumber: true, ponSerial: true, macAddress: true, accountingBatchId: true, inventoryItemId: true }
            })
            : null;

        // Remove the linked CustomerDevice entry cleanly
        if (oldCustomerId) {
            await req.prisma.CustomerDevice.deleteMany({
                where: {
                    customerId: oldCustomerId,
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

        // Also release linked batch if one exists
        const matchedBatch = await findMatchingBatchForDevice(
            req.prisma,
            req.ispId,
            assignedDevice || {
                inventoryItemId: item.id,
                accountingBatchId: item.accountingBatchId,
                serialNumber: item.serialNumber,
                ponSerial: item.ponSerialNumber,
                macAddress: item.macAddress
            },
            oldCustomerId
        );
        if (matchedBatch && (matchedBatch.customerId === oldCustomerId || matchedBatch.userId === item.userId)) {
            await req.prisma.inventoryItemBatch.update({
                where: { id: matchedBatch.id },
                data: {
                    customerId: null,
                    userId: assignToReceiverCustody ? receiver.id : null,
                    branchId: resolvedBranchId,
                    status: targetStatus,
                    stockQty: Number(matchedBatch.stockQty || 0) <= 0 ? 1 : Number(matchedBatch.stockQty)
                }
            }).catch(() => { });
        }

        const itemBatchCount = await getItemBatchCount(req.prisma, req.ispId, item);
        let updated = item;
        if (itemBatchCount > 1) {
            await recalculateInventoryItemQtyFromBatches(req.prisma, req.ispId, item.id, item.accountingItemId);
            updated = await req.prisma.InventoryItem.findUnique({ where: { id: Number(itemId) } });
        } else {
            updated = await req.prisma.InventoryItem.update({
                where: { id: Number(itemId) },
                data: {
                    status: targetStatus,
                    customerId: null,
                    userId: assignToReceiverCustody ? receiver.id : null,
                    branchId: resolvedBranchId,
                    ...(['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'RETURNED', 'REFURBISHED'].includes(targetStatus) && Number(item.availableQty || 0) === 0
                        ? { availableQty: Math.max(1, Number(item.qty || 1)) }
                        : {}),
                    updatedAt: new Date()
                }
            });
            if (itemBatchCount === 1) {
                await recalculateInventoryItemQtyFromBatches(req.prisma, req.ispId, item.id, item.accountingItemId);
            }
        }

        const finalNote = receiver
            ? buildCustodyReturnNote({
                actionLabel: oldCustomerId ? 'Returned from Customer' : 'Device Returned',
                actorName,
                actorId: req.user?.id,
                receiverName: receiver.name,
                receiverId: receiver.id,
                customerUniqueId: oldCustomer?.customerUniqueId || (oldCustomerId ? `Customer #${oldCustomerId}` : null),
                batchNo: matchedBatch?.batchNo || null,
                accountingBatchId: matchedBatch?.accountingBatchId || null,
                serialNumber: item.serialNumber || assignedDevice?.serialNumber || null,
                destinationLabel: assignToReceiverCustody ? `${receiver.name} (My Assigned Devices)` : (resolvedBranchId ? 'Branch Stock' : 'Head Office Stock'),
                extraNote: note
            })
            : (note || 'Returned from customer/user');

        await req.prisma.InventoryLog.create({
            data: {
                inventoryItemId: updated.id,
                fromStatus,
                toStatus: targetStatus,
                fromEntityId: oldCustomerId || item.userId || null,
                toEntityId: assignToReceiverCustody ? receiver.id : resolvedBranchId,
                entityType: assignToReceiverCustody ? 'USER' : (resolvedBranchId ? 'BRANCH' : 'HEAD_OFFICE'),
                actionByUserId: req.user.id,
                note: finalNote
            }
        });

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

async function enrichInventoryLogsWithActors(prisma, logs) {
    const map = new Map();
    if (!Array.isArray(logs) || logs.length === 0) return map;

    const userIds = [...new Set([
        ...logs.map(l => l.actionByUserId).filter(Boolean),
        ...logs.filter(l => l.entityType === 'USER').map(l => l.toEntityId).filter(Boolean)
    ])];
    const branchIds = [...new Set(logs.filter(l => l.entityType === 'BRANCH').map(l => l.toEntityId).filter(Boolean))];
    const [users, branches] = await Promise.all([
        userIds.length
            ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }).catch(() => [])
            : [],
        branchIds.length
            ? prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } }).catch(() => [])
            : []
    ]);
    const userMap = new Map(users.map(u => [u.id, u]));
    const branchMap = new Map(branches.map(b => [b.id, b]));

    for (const log of logs) {
        map.set(log.id, {
            ...log,
            actionByUser: log.actionByUserId ? userMap.get(log.actionByUserId) || null : null,
            toUser: log.entityType === 'USER' && log.toEntityId ? userMap.get(log.toEntityId) || null : null,
            toBranch: log.entityType === 'BRANCH' && log.toEntityId ? branchMap.get(log.toEntityId) || null : null
        });
    }
    return map;
}

function filterLogsForBatch(logs, batch) {
    if (!Array.isArray(logs) || !batch) return [];
    const tokens = [
        batch.batchNo ? String(batch.batchNo).trim().toLowerCase() : null,
        batch.accountingBatchId ? `#${batch.accountingBatchId}` : null,
        batch.serialNumber ? String(batch.serialNumber).trim().toLowerCase() : null,
        batch.ponSerialNumber ? String(batch.ponSerialNumber).trim().toLowerCase() : null
    ].filter(Boolean);
    if (tokens.length === 0) return [];

    return logs.filter(l => {
        const note = String(l.note || '').toLowerCase();
        return tokens.some(tok => note.includes(tok));
    });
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
            select: { serialNumber: true, type: true, name: true }
        });

        const enrichedMap = await enrichInventoryLogsWithActors(req.prisma, logs);
        res.json(logs.map(log => ({
            ...(enrichedMap.get(log.id) || log),
            item
        })));
    } catch (err) {
        next(err);
    }
}

async function getBatchLogs(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const batchId = Number(req.params.batchId);
        const batch = await req.prisma.inventoryItemBatch.findFirst({
            where: { id: batchId, ispId }
        });
        if (!batch) {
            return res.status(404).json({ error: 'Inventory batch not found' });
        }

        let parentItemId = batch.inventoryItemId || null;
        if (!parentItemId && batch.accountingItemId) {
            const parent = await req.prisma.InventoryItem.findFirst({
                where: { ispId, accountingItemId: String(batch.accountingItemId) },
                select: { id: true }
            }).catch(() => null);
            parentItemId = parent?.id || null;
        }

        const rawLogs = parentItemId
            ? await req.prisma.InventoryLog.findMany({
                where: { inventoryItemId: parentItemId },
                orderBy: { createdAt: 'desc' },
                take: 1000
            })
            : [];
        const matchedLogs = filterLogsForBatch(rawLogs, batch);

        // Also recover customer-assignment logs when a cleanup/return log identifies the previous customerId
        const relatedCustomerIds = new Set();
        if (batch.customerId) relatedCustomerIds.add(Number(batch.customerId));
        for (const ml of matchedLogs) {
            if (ml.fromEntityId && String(ml.note || '').includes('Cleanup repair')) {
                relatedCustomerIds.add(Number(ml.fromEntityId));
            }
        }
        if (relatedCustomerIds.size > 0) {
            const seenIds = new Set(matchedLogs.map(m => m.id));
            for (const l of rawLogs) {
                if (seenIds.has(l.id)) continue;
                if (l.entityType === 'CUSTOMER' && l.toEntityId && relatedCustomerIds.has(Number(l.toEntityId))) {
                    matchedLogs.push(l);
                    seenIds.add(l.id);
                }
            }
        }

        const enrichedMap = await enrichInventoryLogsWithActors(req.prisma, matchedLogs);
        const timeline = matchedLogs.map(l => enrichedMap.get(l.id) || l);

        // Pull Stock Issue / Stock Receive history for this batch
        const issueWhereConds = [`si.ispId = ?`];
        const issueParams = [ispId];
        const batchOrConds = [`sii.accountingBatchId = ?`];
        issueParams.push(Number(batch.accountingBatchId));
        if (batch.batchNo) {
            batchOrConds.push(`sii.batchInfo LIKE ?`);
            issueParams.push(`%${String(batch.batchNo).trim()}%`);
        }
        issueWhereConds.push(`(${batchOrConds.join(' OR ')})`);

        const stockIssues = await req.prisma.$queryRawUnsafe(
            `SELECT si.id, si.issueNo, si.status, si.fromBranchId, si.toBranchId, si.issuedById, si.handledById, si.handledByName, si.receivedById, si.receivedByName, si.createdAt, si.receivedAt, si.remarks, sii.issueQty, sii.receivedQty
             FROM stock_issue_items sii
             JOIN stock_issues si ON si.id = sii.issueId
             WHERE ${issueWhereConds.join(' AND ')}
             ORDER BY si.createdAt DESC
             LIMIT 20`,
            ...issueParams
        ).catch(() => []);

        if (Array.isArray(stockIssues) && stockIssues.length > 0) {
            const siBranchIds = [...new Set(stockIssues.flatMap(s => [s.fromBranchId, s.toBranchId]).filter(Boolean).map(Number))];
            const siUserIds = [...new Set(stockIssues.flatMap(s => [s.issuedById, s.handledById, s.receivedById]).filter(Boolean).map(Number))];
            const [siBranches, siUsers] = await Promise.all([
                siBranchIds.length ? req.prisma.Branch.findMany({ where: { id: { in: siBranchIds } }, select: { id: true, name: true } }).catch(() => []) : [],
                siUserIds.length ? req.prisma.user.findMany({ where: { id: { in: siUserIds } }, select: { id: true, name: true, email: true } }).catch(() => []) : []
            ]);
            const siBranchMap = new Map(siBranches.map(b => [b.id, b]));
            const siUserMap = new Map(siUsers.map(u => [u.id, u]));

            for (const s of stockIssues) {
                const toBr = s.toBranchId ? siBranchMap.get(Number(s.toBranchId)) : null;
                const fromBr = s.fromBranchId ? siBranchMap.get(Number(s.fromBranchId)) : null;
                const issuedBy = s.issuedById ? siUserMap.get(Number(s.issuedById)) : null;
                const handledBy = s.handledById ? siUserMap.get(Number(s.handledById)) : (s.handledByName ? { name: s.handledByName } : null);
                const receivedBy = s.receivedById ? siUserMap.get(Number(s.receivedById)) : (s.receivedByName ? { name: s.receivedByName } : null);

                timeline.push({
                    id: `stock-issue-${s.id}`,
                    toStatus: `STOCK_ISSUE_${String(s.status || '').toUpperCase()}`,
                    createdAt: s.receivedAt || s.createdAt,
                    actionByUser: issuedBy || null,
                    toUser: receivedBy || handledBy || null,
                    toBranch: toBr || null,
                    note: `Stock Issue ${s.issueNo} (${s.status}) | From: ${fromBr?.name || 'Head Office'} → To: ${toBr?.name || 'Branch'}${handledBy?.name ? ` | Handled By: ${handledBy.name}` : ''}${receivedBy?.name ? ` | Received By: ${receivedBy.name}` : ''}${s.remarks ? ` | Note: ${s.remarks}` : ''}`
                });
            }
        }

        // Pull AuditLog records mentioning this batchNo / SNO / PON SNO
        const rawHex = String(batch.batchNo || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
        const dottedMac = rawHex.length === 12 ? rawHex.match(/.{1,4}/g).join('.') : null;
        const auditTokens = [...new Set([
            batch.batchNo ? String(batch.batchNo).trim() : null,
            dottedMac,
            batch.serialNumber ? String(batch.serialNumber).trim() : null,
            batch.ponSerialNumber ? String(batch.ponSerialNumber).trim() : null
        ].filter(Boolean))];

        if (auditTokens.length > 0) {
            const audits = await req.prisma.auditLog.findMany({
                where: {
                    action: { in: ['CUSTOMER_CREATE', 'CUSTOMER_DEVICE_DELETE', 'CUSTOMER_DEVICE_UPDATE', 'CUSTOMER_DELETE_REVERT_LEAD'] },
                    OR: auditTokens.map(t => ({ details: { contains: t } }))
                },
                include: { user: { select: { id: true, name: true, email: true } } },
                orderBy: { timestamp: 'desc' },
                take: 20
            }).catch(() => []);

            for (const a of audits) {
                let parsed = {};
                try { parsed = JSON.parse(a.details || '{}'); } catch {}
                timeline.push({
                    id: `audit-${a.id}`,
                    toStatus: a.action,
                    createdAt: a.timestamp,
                    actionByUser: a.user || null,
                    toUser: parsed.receivedByName ? { name: parsed.receivedByName } : null,
                    note: `${a.action.replace(/_/g, ' ')}${parsed.customerUniqueId ? ` (${parsed.customerUniqueId})` : (parsed.customerId ? ` (Customer #${parsed.customerId})` : '')}${parsed.receivedByName ? ` | Received By: ${parsed.receivedByName}` : ''}${parsed.note ? ` | Note: ${parsed.note}` : ''}`
                });
            }
        }

        timeline.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

        return res.json({
            success: true,
            batch,
            logs: timeline
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Bulk add inventory items
 */
async function bulkAddInventoryItems(req, res, next) {
    try {
        const { getMasterInventorySettings } = require('../utils/nepurixBatchHelper');
        const masterSettings = await getMasterInventorySettings(req.prisma, req.ispId);
        if (!masterSettings.allowLocalInventoryItemCreation) {
            return res.status(403).json({
                error: 'Local inventory item creation/import is disabled in System Settings. Items must be pulled from Accounting Service.'
            });
        }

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

        await assertCanModifyApprovedUsageItem(req, items.map(i => i.id));

        const { getItemBatchCount } = require('../utils/nepurixBatchHelper');
        for (const it of items) {
            const bCount = await getItemBatchCount(req.prisma, req.ispId, it);
            if (bCount > 1) {
                return res.status(400).json({
                    error: `"${it.name || `Item #${it.id}`}" is a batch-tracked item (${bCount} batches). Please assign individual batches from View Batch Details or Stock Issue instead of bulk-assigning the parent item.`
                });
            }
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
        const {
            customerId,
            userId,
            branchId,
            assignedRoleId,
            note,
            qty,
            accountingBatchId,
            serialNumber,
            macAddress,
            ponSerial,
            ponVendorIdIncluded,
            deviceType,
            notes
        } = req.body;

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
        await assertCanModifyApprovedUsageItem(req, item.id);
        if ((item.status === 'DAMAGED' || item.status === 'FAULTY') && req.body?.status !== 'REFURBISHED') {
            return res.status(400).json({ error: `Cannot assign item marked as ${item.status}. Mark it as Refurbished first if reusable.` });
        }

        const { getItemBatchCount, recalculateInventoryItemQtyFromBatches } = require('../utils/nepurixBatchHelper');
        const itemBatchCount = await getItemBatchCount(req.prisma, req.ispId, item);
        const requestedAccBatchId = accountingBatchId && Number(accountingBatchId) > 0 ? Number(accountingBatchId) : null;

        // Batch-tracked item path: assign strictly on InventoryItemBatch, NEVER pollute parent InventoryItem!
        if (requestedAccBatchId || itemBatchCount > 0) {
            if (!requestedAccBatchId) {
                return res.status(400).json({
                    error: `"${item.name || 'This item'}" has ${itemBatchCount} batch(es). Please select a specific batch unit (BatchNo / MAC / SNO) to assign.`
                });
            }

            const batch = await req.prisma.inventoryItemBatch.findFirst({
                where: {
                    ispId: req.ispId,
                    accountingBatchId: requestedAccBatchId
                }
            });
            if (!batch) {
                return res.status(404).json({ error: `Selected batch #${requestedAccBatchId} was not found.` });
            }
            if (customerId && (batch.customerId || batch.status === 'ASSIGNED_TO_CUSTOMER')) {
                return res.status(409).json({
                    error: `Batch ${batch.batchNo || `#${requestedAccBatchId}`} is already assigned to a customer. Return or reassign it first.`
                });
            }

            const reqQty = qty ? Math.max(1, Number(qty)) : 1;
            const availBatchQty = Number(batch.stockQty ?? 0);
            if (availBatchQty <= 0) {
                return res.status(400).json({ error: `Batch ${batch.batchNo || `#${requestedAccBatchId}`} has 0 available stock.` });
            }
            if (reqQty > availBatchQty && String(item.type || '').toUpperCase() !== 'DROPWIRE') {
                return res.status(400).json({ error: `Requested quantity (${reqQty}) exceeds batch stock (${availBatchQty}).` });
            }

            const rawBatchHex = String(batch.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
            const derivedMac = macAddress
                ? formatEponMacAddress(String(macAddress))
                : (rawBatchHex.length === 12 ? formatEponMacAddress(rawBatchHex) : null);
            const derivedSn = String(serialNumber || batch.serialNumber || '').trim() || null;
            const derivedPon = String(ponSerial || batch.ponSerialNumber || derivedSn || '').trim() || null;

            if (customerId) {
                const dupOr = [];
                if (derivedMac) dupOr.push({ macAddress: derivedMac });
                if (derivedSn) dupOr.push({ serialNumber: derivedSn });
                if (dupOr.length > 0) {
                    const existingDev = await req.prisma.CustomerDevice.findFirst({
                        where: { OR: dupOr },
                        include: { customer: { select: { id: true, customerUniqueId: true } } }
                    });
                    if (existingDev) {
                        const ownerLabel = existingDev.customer?.customerUniqueId || (existingDev.customerId ? `Customer #${existingDev.customerId}` : 'another customer');
                        return res.status(409).json({
                            error: `This device (${derivedMac ? `MAC: ${derivedMac}` : `S/N: ${derivedSn}`}) is already assigned to ${ownerLabel}. Please select a different batch unit.`
                        });
                    }
                }
            }

            const nextBatchStatus = customerId
                ? 'ASSIGNED_TO_CUSTOMER'
                : (targetUserId ? 'ASSIGNED_TO_USER' : (targetBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK'));
            const nextStockQty = customerId ? Math.max(0, availBatchQty - reqQty) : availBatchQty;

            const result = await req.prisma.$transaction(async (tx) => {
                const updatedBatch = await tx.inventoryItemBatch.update({
                    where: { id: batch.id },
                    data: {
                        status: nextBatchStatus,
                        customerId: customerId ? Number(customerId) : null,
                        userId: customerId ? null : targetUserId,
                        branchId: targetBranchId !== null ? targetBranchId : batch.branchId,
                        stockQty: nextStockQty
                    }
                });

                await recalculateInventoryItemQtyFromBatches(tx, req.ispId, item.id, item.accountingItemId || batch.accountingItemId);

                await tx.InventoryLog.create({
                    data: {
                        inventoryItemId: item.id,
                        fromStatus: batch.status || 'IN_STOCK',
                        toStatus: nextBatchStatus,
                        entityType: customerId ? 'CUSTOMER' : (targetUserId ? 'USER' : (targetBranchId ? 'BRANCH' : 'ROLE')),
                        toEntityId: customerId ? Number(customerId) : (targetUserId ? Number(targetUserId) : (targetBranchId ? Number(targetBranchId) : Number(assignedRoleId || 0) || null)),
                        actionByUserId: req.user.id,
                        note: `${note || `Assigned batch ${batch.batchNo || `#${batch.accountingBatchId}`} (#${batch.accountingBatchId})`} (${reqQty} unit(s))`
                    }
                });

                if (customerId) {
                    const normalizedDevType = String(deviceType || item.type || 'ONT').toUpperCase();
                    await tx.CustomerDevice.create({
                        data: {
                            customerId: Number(customerId),
                            deviceType: normalizedDevType === 'ROUTE' ? 'ROUTER' : normalizedDevType,
                            brand: item.name || 'Unknown',
                            model: item.model || item.name || 'Unknown',
                            serialNumber: derivedSn,
                            macAddress: derivedMac,
                            ponSerial: derivedPon,
                            ponVendorIdIncluded: ponVendorIdIncluded !== undefined ? Boolean(ponVendorIdIncluded) : item.ponVendorIdIncluded,
                            inventoryItemId: item.id,
                            accountingItemId: item.accountingItemId ? String(item.accountingItemId) : (batch.accountingItemId ? String(batch.accountingItemId) : null),
                            accountingBatchId: Number(batch.accountingBatchId),
                            accountingItemName: item.name || batch.itemName || null,
                            quantity: reqQty,
                            notes: notes ? String(notes).trim() : null,
                            provisioningStatus: 'PENDING',
                            updatedAt: new Date()
                        }
                    });
                }

                return updatedBatch;
            });

            return res.json({ success: true, batch: result, itemId: item.id });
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

        // If assigning to a customer, validate BEFORE mutating inventory so duplicate MAC/SNO never leaves orphan splits
        if (customerId) {
            const cleanMac = String(item.macAddress || '').trim() || null;
            const cleanSn = String(item.serialNumber || '').trim() || null;
            const dupOr = [];
            if (cleanMac) dupOr.push({ macAddress: cleanMac });
            if (cleanSn && reqQty >= item.availableQty) dupOr.push({ serialNumber: cleanSn });
            if (dupOr.length > 0) {
                const existingDev = await req.prisma.CustomerDevice.findFirst({
                    where: { OR: dupOr },
                    include: {
                        customer: { select: { id: true, customerUniqueId: true } }
                    }
                });
                if (existingDev) {
                    const ownerLabel = existingDev.customer?.customerUniqueId || (existingDev.customerId ? `Customer #${existingDev.customerId}` : 'another customer');
                    return res.status(409).json({
                        error: `This device (${cleanMac ? `MAC: ${cleanMac}` : `S/N: ${cleanSn}`}) is already assigned to ${ownerLabel}. Please select a different device or batch unit.`
                    });
                }
            }
        }

        updated = await req.prisma.$transaction(async (tx) => {
            let assignedItem;
            if (reqQty < item.availableQty) {
                // Partial Assignment: Split the item atomically
                const newParentAvailable = item.availableQty - reqQty;

                await tx.InventoryItem.update({
                    where: { id: item.id },
                    data: {
                        availableQty: newParentAvailable,
                        updatedAt: new Date()
                    }
                });

                await tx.InventoryLog.create({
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

                const childSerialNumber = item.serialNumber ? `${item.serialNumber}-part-${Date.now()}` : null;
                assignedItem = await tx.InventoryItem.create({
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
                assignedItem = await tx.InventoryItem.update({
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

            await tx.InventoryLog.create({
                data: {
                    inventoryItemId: assignedItem.id,
                    fromStatus,
                    toStatus,
                    entityType: customerId ? 'CUSTOMER' : (targetUserId ? 'USER' : (targetBranchId ? 'BRANCH' : 'ROLE')),
                    toEntityId: customerId ? Number(customerId) : (targetUserId ? Number(targetUserId) : (targetBranchId ? Number(targetBranchId) : Number(assignedRoleId))),
                    actionByUserId: req.user.id,
                    note: note || `Assigned ${reqQty} unit(s) to ${customerId ? 'customer' : (targetUserId ? 'user' : (targetBranchId ? 'branch' : 'role'))}`
                }
            });

            if (customerId) {
                await tx.CustomerDevice.create({
                    data: {
                        customerId: Number(customerId),
                        deviceType: item.type,
                        brand: item.name || 'Unknown',
                        model: item.model || 'Unknown',
                        serialNumber: assignedItem.serialNumber || null,
                        macAddress: assignedItem.macAddress ? String(assignedItem.macAddress).trim() : null,
                        ponSerial: assignedItem.ponSerialNumber || assignedItem.serialNumber || null,
                        ponVendorIdIncluded: assignedItem.ponVendorIdIncluded,
                        inventoryItemId: assignedItem.id,
                        accountingItemId: item.accountingItemId ? String(item.accountingItemId) : null,
                        accountingBatchId: item.accountingBatchId ? Number(item.accountingBatchId) : null,
                        accountingItemName: item.name || null,
                        provisioningStatus: 'PENDING',
                        updatedAt: new Date()
                    }
                });
            }

            return assignedItem;
        });

        res.json(updated);
    } catch (err) {
        if (err?.code === 'P2002') {
            const target = String(err?.meta?.target || '');
            if (target.includes('macAddress')) {
                return res.status(409).json({ error: 'A device with this MAC address is already assigned to a customer. Please select a different device or batch.' });
            }
            if (target.includes('serialNumber')) {
                return res.status(409).json({ error: 'A device with this Serial Number is already assigned to a customer. Please select a different device or batch.' });
            }
            return res.status(409).json({ error: 'This device or identifier is already assigned to an existing record.' });
        }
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
        const { parseAccountingItemTaxFlags } = require('../services/accountingInvoice.service');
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
                const { isTaxable, isTscApplicable: isTscApplied } = parseAccountingItemTaxFlags(src, true, false);
                const salesRate = src.SalesRate !== undefined && src.SalesRate !== null ? Number(src.SalesRate) : null;
                const purchaseRate = src.PurchaseRate !== undefined && src.PurchaseRate !== null ? Number(src.PurchaseRate) : null;
                const mappedType = mapAccountingGroupToInventoryType(itemGroup, itemName);
                if (itemGroup) syncedGroups.add(String(itemGroup));

                const orConds = [{ name: itemName }];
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

                let savedItemId = existing?.id || null;
                if (existing) {
                    // Only update unassigned stock/catalog rows; never overwrite customer-assigned device records
                    await req.prisma.inventoryItem.update({
                        where: { id: existing.id },
                        data: metadataPayload
                    });
                    updatedCount++;
                } else if (!anyExisting) {
                    const createdItem = await req.prisma.inventoryItem.create({
                        data: {
                            ...metadataPayload,
                            type: mappedType,
                            status: 'IN_STOCK',
                            condition: 'Good',
                            ispId: req.ispId,
                            qty: parsedQty !== null ? Math.max(1, parsedQty) : 1,
                            availableQty: parsedQty !== null ? parsedQty : 1
                        }
                    });
                    savedItemId = createdItem.id;
                    createdCount++;
                }

                // If item uses batches in Nepurix (or is ONT/ROUTER/STB) and has an external ID, sync its batches too
                const shouldSyncBatches =
                    extId !== undefined &&
                    extId !== null &&
                    client?.itemBatch?.list &&
                    (Boolean(src.IsBatchApplied ?? src.isBatchApplied) || ['ONT', 'ROUTER', 'STB'].includes(mappedType));
                if (shouldSyncBatches && savedItemId) {
                    try {
                        const { syncBatchesForAccountingItem } = require('../utils/nepurixBatchHelper');
                        await syncBatchesForAccountingItem(req.prisma, req.ispId, {
                            accountingItemId: String(extId),
                            inventoryItemId: savedItemId,
                            itemName,
                            client,
                            providerCode: code
                        });
                    } catch (batchErr) {
                        console.warn(`[INVENTORY SYNC] Batch sync skipped for item ${itemName} (${extId}):`, batchErr.message);
                    }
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

async function getItemBatches(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const itemId = Number(req.params.itemId);
        const refresh = String(req.query.refresh || '').toLowerCase() === 'true';
        const forProvisioning = String(req.query.forProvisioning || '').toLowerCase() === 'true';
        const search = String(req.query.search || '').trim();

        const item = await req.prisma.inventoryItem.findFirst({
            where: { id: itemId, ispId }
        });
        if (!item) {
            return res.status(404).json({ error: 'Inventory item not found' });
        }

        const {
            syncBatchesForAccountingItem,
            isGlobalUnrestrictedProvisionUser,
            parseNepurixBatchAttributes
        } = require('../utils/nepurixBatchHelper');
        const { getBranchFilter, getAllSubBranchIds, getResellerBranchContext } = require('../utils/branchHelper');
        const branchFilter = await getBranchFilter(req);

        const existingCount = await req.prisma.inventoryItemBatch.count({
            where: {
                ispId,
                OR: [
                    { inventoryItemId: item.id },
                    ...(item.accountingItemId ? [{ accountingItemId: String(item.accountingItemId) }] : [])
                ]
            }
        });

        let syncedFromAccounting = false;
        let syncWarning = null;
        if (item.accountingItemId && (refresh || existingCount === 0)) {
            try {
                const syncRes = await syncBatchesForAccountingItem(req.prisma, ispId, {
                    accountingItemId: String(item.accountingItemId),
                    inventoryItemId: item.id,
                    itemName: item.name
                });
                syncedFromAccounting = true;
                if (syncRes.skippedReason) syncWarning = syncRes.skippedReason;
            } catch (err) {
                syncWarning = err.message;
            }
        }

        const where = {
            ispId,
            OR: [
                { inventoryItemId: item.id },
                ...(item.accountingItemId ? [{ accountingItemId: String(item.accountingItemId) }] : [])
            ]
        };

        if (forProvisioning) {
            const isGlobalProvisioner = isGlobalUnrestrictedProvisionUser(req, branchFilter);
            const targetCheckBranchId = req.query.branchId && req.query.branchId !== 'all' && !isNaN(Number(req.query.branchId))
                ? Number(req.query.branchId)
                : (req.branchId || req.selectedBranchId || req.user?.branchId || null);
            const resellerCtx = await getResellerBranchContext(req.prisma, targetCheckBranchId);

            where.customerId = null;
            where.stockQty = { gt: 0 };

            if (isGlobalProvisioner) {
                // Global Admin / Global Support / Global Inventory / Global Accounts (not branch-scoped) see all available batches
                where.status = { in: ['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'RETURNED'] };
            } else if (resellerCtx.isReseller && resellerCtx.resellerRootBranchId) {
                const resellerSubIds = await getAllSubBranchIds(req.prisma, resellerCtx.resellerRootBranchId);
                where.branchId = { in: resellerSubIds };
                where.status = { in: ['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_USER', 'ASSIGNED_TO_ROLE', 'RETURNED'] };
            } else {
                // Branch-scoped users / field staff see only batches assigned to them
                where.status = 'ASSIGNED_TO_USER';
                where.userId = Number(req.user?.id);
            }
        }

        if (search) {
            const clean = search.replace(/[^a-zA-Z0-9]/g, '');
            where.AND = [
                ...(where.AND || []),
                {
                    OR: [
                        { batchNo: { contains: search } },
                        { serialNumber: { contains: search } },
                        { ponSerialNumber: { contains: search } },
                        ...(clean && clean !== search ? [{ batchNo: { contains: clean } }] : [])
                    ]
                }
            ];
        }

        const batches = await req.prisma.inventoryItemBatch.findMany({
            where,
            orderBy: [{ accountingBatchId: 'asc' }]
        });

        const branchIds = [...new Set(batches.map(b => b.branchId).filter(Boolean))];
        const userIds = [...new Set(batches.map(b => b.userId).filter(Boolean))];
        const customerIds = [...new Set(batches.map(b => b.customerId).filter(Boolean))];

        const [branches, users, customers] = await Promise.all([
            branchIds.length ? req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } }) : [],
            userIds.length ? req.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [],
            customerIds.length ? req.prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, customerUniqueId: true } }) : []
        ]);

        const branchMap = new Map(branches.map(b => [b.id, b]));
        const userMap = new Map(users.map(u => [u.id, u]));
        const customerMap = new Map(customers.map(c => [c.id, c]));

        const data = batches.map(b => {
            const parsed = parseNepurixBatchAttributes(b.rawAttributesJson);
            const hasPonSerial = Boolean(b.ponSerialNumber && String(b.ponSerialNumber).trim());
            const rawHex = String(b.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
            const formattedMac = rawHex.length === 12 ? formatEponMacAddress(rawHex) : null;
            return {
                ...b,
                formattedMac,
                attributes: parsed.attributes,
                hasPonSerial,
                ponMissingNotice: hasPonSerial ? null : 'PON SNO is missing. Please update PON SNO in Inventory → Batch Details.',
                branch: b.branchId ? branchMap.get(b.branchId) || null : null,
                user: b.userId ? userMap.get(b.userId) || null : null,
                customer: b.customerId ? customerMap.get(b.customerId) || null : null
            };
        });

        return res.json({
            success: true,
            item: {
                id: item.id,
                name: item.name,
                type: item.type,
                itemCode: item.itemCode,
                itemGroup: item.itemGroup,
                accountingItemId: item.accountingItemId,
                accountingProvider: item.accountingProvider
            },
            syncedFromAccounting,
            syncWarning,
            total: data.length,
            data
        });
    } catch (err) {
        next(err);
    }
}

async function syncItemBatches(req, res, next) {
    req.query.refresh = 'true';
    return getItemBatches(req, res, next);
}

async function assignItemBatch(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const batchId = Number(req.params.batchId);
        const { branchId, userId, status, reassign, receivedByUserId, note } = req.body || {};

        const {
            canGlobalReturnOrReassignBatch,
            validateStaffReceiver,
            recalculateInventoryItemQtyFromBatches,
            buildCustodyReturnNote
        } = require('../utils/nepurixBatchHelper');

        const batch = await req.prisma.inventoryItemBatch.findFirst({
            where: { id: batchId, ispId }
        });
        if (!batch) {
            return res.status(404).json({ error: 'Inventory batch not found' });
        }

        const wasAssignedToCustomer = Boolean(batch.customerId || batch.status === 'ASSIGNED_TO_CUSTOMER');
        let receiver = null;
        if (wasAssignedToCustomer) {
            if (!canGlobalReturnOrReassignBatch(req) || !reassign) {
                return res.status(400).json({ error: 'This batch device is already assigned to a customer. Only Global Admin or Global Support can return or reassign it.' });
            }
            try {
                receiver = await validateStaffReceiver(req.prisma, ispId, receivedByUserId);
            } catch (valErr) {
                return res.status(valErr.statusCode || 400).json({ error: valErr.message });
            }
        }

        const nextUserId = userId !== undefined && userId !== null && userId !== '' && userId !== 'none' ? Number(userId) : null;
        const nextBranchId = branchId !== undefined && branchId !== null && branchId !== '' && branchId !== 'none' ? Number(branchId) : null;
        const nextStatus = status || (nextUserId ? 'ASSIGNED_TO_USER' : (nextBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK'));

        const actorUser = req.user?.id
            ? await req.prisma.user.findUnique({ where: { id: Number(req.user.id) }, select: { id: true, name: true, email: true } }).catch(() => null)
            : null;
        const actorName = actorUser?.name || req.user?.name || req.user?.email || `User #${req.user?.id || ''}`;
        const oldCustomer = batch.customerId
            ? await req.prisma.customer.findUnique({ where: { id: batch.customerId }, select: { id: true, customerUniqueId: true } }).catch(() => null)
            : null;

        const updated = await req.prisma.$transaction(async (tx) => {
            // If detaching from a customer, also clean up matching CustomerDevice + TR-069 link
            if (batch.customerId) {
                const rawHex = String(batch.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
                const dottedMac = rawHex.length === 12 ? formatEponMacAddress(rawHex) : null;
                const matchOr = [
                    { accountingBatchId: Number(batch.accountingBatchId) },
                    ...(batch.serialNumber ? [{ serialNumber: batch.serialNumber }] : []),
                    ...(batch.ponSerialNumber ? [{ ponSerial: batch.ponSerialNumber }] : []),
                    ...(dottedMac ? [{ macAddress: dottedMac }] : []),
                    ...(batch.batchNo ? [{ macAddress: batch.batchNo }] : [])
                ];
                await tx.customerDevice.deleteMany({
                    where: { customerId: batch.customerId, OR: matchOr }
                }).catch(() => { });

                const tr069Serials = [...new Set([batch.serialNumber, batch.ponSerialNumber].filter(Boolean))];
                if (tr069Serials.length > 0) {
                    await tx.tr069Device.updateMany({
                        where: { ispId, serialNumber: { in: tr069Serials } },
                        data: { leadId: null, updatedAt: new Date() }
                    }).catch(() => { });
                }
            }

            const saved = await tx.inventoryItemBatch.update({
                where: { id: batch.id },
                data: {
                    customerId: null,
                    branchId: nextBranchId,
                    userId: nextUserId,
                    status: nextStatus,
                    ...(wasAssignedToCustomer && Number(batch.stockQty || 0) <= 0 ? { stockQty: 1 } : {})
                }
            });

            let parentItemId = batch.inventoryItemId || null;
            if (!parentItemId && batch.accountingItemId) {
                const p = await tx.InventoryItem.findFirst({
                    where: { ispId, accountingItemId: String(batch.accountingItemId) },
                    select: { id: true }
                }).catch(() => null);
                parentItemId = p?.id || null;
            }
            if (parentItemId) {
                await recalculateInventoryItemQtyFromBatches(tx, ispId, parentItemId, batch.accountingItemId);
                const targetUser = nextUserId
                    ? await tx.user.findUnique({ where: { id: nextUserId }, select: { name: true, email: true } }).catch(() => null)
                    : null;
                const targetBranch = nextBranchId
                    ? await tx.Branch.findUnique({ where: { id: nextBranchId }, select: { name: true } }).catch(() => null)
                    : null;
                const destLabel = targetUser
                    ? `${targetUser.name || targetUser.email} (Staff)`
                    : (targetBranch ? `${targetBranch.name} (Branch)` : 'Head Office (In Stock)');

                await tx.InventoryLog.create({
                    data: {
                        inventoryItemId: parentItemId,
                        fromStatus: batch.status || 'IN_STOCK',
                        toStatus: nextStatus,
                        fromEntityId: batch.customerId || batch.userId || batch.branchId || null,
                        toEntityId: nextUserId || nextBranchId || null,
                        entityType: nextUserId ? 'USER' : (nextBranchId ? 'BRANCH' : 'HEAD_OFFICE'),
                        actionByUserId: req.user?.id || null,
                        note: buildCustodyReturnNote({
                            actionLabel: wasAssignedToCustomer ? 'Batch Reassigned from Customer' : 'Batch Assigned',
                            actorName,
                            actorId: req.user?.id,
                            receiverName: receiver?.name || null,
                            receiverId: receiver?.id || null,
                            customerUniqueId: oldCustomer?.customerUniqueId || (batch.customerId ? `Customer #${batch.customerId}` : null),
                            batchNo: batch.batchNo,
                            accountingBatchId: batch.accountingBatchId,
                            destinationLabel: destLabel,
                            extraNote: note
                        })
                    }
                });
            }

            return saved;
        });

        return res.json({ success: true, data: updated });
    } catch (err) {
        next(err);
    }
}

/**
 * Return an assigned batch device (Admin & Global Support only).
 * Compulsorily records who physically received the device + who performed the return.
 */
async function returnItemBatch(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const batchId = Number(req.params.batchId);
        const { receivedByUserId, returnMode, targetBranchId, note } = req.body || {};

        const {
            canGlobalReturnOrReassignBatch,
            validateStaffReceiver,
            recalculateInventoryItemQtyFromBatches,
            buildCustodyReturnNote
        } = require('../utils/nepurixBatchHelper');

        if (!canGlobalReturnOrReassignBatch(req)) {
            return res.status(403).json({ error: 'Only Global Admin or Global Support can return batch devices.' });
        }

        let receiver;
        try {
            receiver = await validateStaffReceiver(req.prisma, ispId, receivedByUserId);
        } catch (valErr) {
            return res.status(valErr.statusCode || 400).json({ error: valErr.message });
        }

        const batch = await req.prisma.inventoryItemBatch.findFirst({
            where: { id: batchId, ispId }
        });
        if (!batch) {
            return res.status(404).json({ error: 'Inventory batch not found' });
        }

        const actorUser = req.user?.id
            ? await req.prisma.user.findUnique({ where: { id: Number(req.user.id) }, select: { id: true, name: true, email: true } }).catch(() => null)
            : null;
        const actorName = actorUser?.name || req.user?.name || req.user?.email || `User #${req.user?.id || ''}`;
        const oldCustomer = batch.customerId
            ? await req.prisma.customer.findUnique({ where: { id: batch.customerId }, select: { id: true, customerUniqueId: true } }).catch(() => null)
            : null;

        const mode = String(returnMode || 'USER_CUSTODY').toUpperCase();
        let nextUserId = receiver.id;
        let nextBranchId = receiver.branchId || batch.branchId || null;
        let nextStatus = 'ASSIGNED_TO_USER';
        let destLabel = `${receiver.name} (My Assigned Devices)`;

        if (mode === 'BRANCH_STOCK') {
            nextUserId = null;
            nextBranchId = targetBranchId && targetBranchId !== 'none' ? Number(targetBranchId) : (receiver.branchId || batch.branchId || null);
            nextStatus = nextBranchId ? 'ASSIGNED_TO_BRANCH' : 'IN_STOCK';
            const br = nextBranchId
                ? await req.prisma.Branch.findUnique({ where: { id: Number(nextBranchId) }, select: { name: true } }).catch(() => null)
                : null;
            destLabel = br ? `${br.name} (Branch Stock)` : 'Head Office (In Stock)';
        } else if (mode === 'HEAD_OFFICE') {
            nextUserId = null;
            nextBranchId = null;
            nextStatus = 'IN_STOCK';
            destLabel = 'Head Office (In Stock)';
        }

        const updated = await req.prisma.$transaction(async (tx) => {
            if (batch.customerId) {
                const rawHex = String(batch.batchNo || '').replace(/[^a-fA-F0-9]/g, '');
                const dottedMac = rawHex.length === 12 ? formatEponMacAddress(rawHex) : null;
                const matchOr = [
                    { accountingBatchId: Number(batch.accountingBatchId) },
                    ...(batch.serialNumber ? [{ serialNumber: batch.serialNumber }] : []),
                    ...(batch.ponSerialNumber ? [{ ponSerial: batch.ponSerialNumber }] : []),
                    ...(dottedMac ? [{ macAddress: dottedMac }] : []),
                    ...(batch.batchNo ? [{ macAddress: batch.batchNo }] : [])
                ];
                await tx.customerDevice.deleteMany({
                    where: { customerId: batch.customerId, OR: matchOr }
                }).catch(() => { });

                const tr069Serials = [...new Set([batch.serialNumber, batch.ponSerialNumber].filter(Boolean))];
                if (tr069Serials.length > 0) {
                    await tx.tr069Device.updateMany({
                        where: { ispId, serialNumber: { in: tr069Serials } },
                        data: { leadId: null, updatedAt: new Date() }
                    }).catch(() => { });
                }
            }

            const saved = await tx.inventoryItemBatch.update({
                where: { id: batch.id },
                data: {
                    customerId: null,
                    userId: nextUserId,
                    branchId: nextBranchId,
                    status: nextStatus,
                    stockQty: Number(batch.stockQty || 0) <= 0 ? 1 : Number(batch.stockQty)
                }
            });

            let parentItemId = batch.inventoryItemId || null;
            if (!parentItemId && batch.accountingItemId) {
                const p = await tx.InventoryItem.findFirst({
                    where: { ispId, accountingItemId: String(batch.accountingItemId) },
                    select: { id: true }
                }).catch(() => null);
                parentItemId = p?.id || null;
            }
            if (parentItemId) {
                await recalculateInventoryItemQtyFromBatches(tx, ispId, parentItemId, batch.accountingItemId);
                await tx.InventoryLog.create({
                    data: {
                        inventoryItemId: parentItemId,
                        fromStatus: batch.status || 'ASSIGNED_TO_CUSTOMER',
                        toStatus: nextStatus,
                        fromEntityId: batch.customerId || batch.userId || batch.branchId || null,
                        toEntityId: nextUserId || nextBranchId || null,
                        entityType: nextUserId ? 'USER' : (nextBranchId ? 'BRANCH' : 'HEAD_OFFICE'),
                        actionByUserId: req.user?.id || null,
                        note: buildCustodyReturnNote({
                            actionLabel: batch.customerId ? 'Batch Returned from Customer' : 'Batch Returned',
                            actorName,
                            actorId: req.user?.id,
                            receiverName: receiver.name,
                            receiverId: receiver.id,
                            customerUniqueId: oldCustomer?.customerUniqueId || (batch.customerId ? `Customer #${batch.customerId}` : null),
                            batchNo: batch.batchNo,
                            accountingBatchId: batch.accountingBatchId,
                            destinationLabel: destLabel,
                            extraNote: note
                        })
                    }
                });
            }

            return saved;
        });

        return res.json({
            success: true,
            message: `Batch returned and assigned to ${destLabel}`,
            data: updated
        });
    } catch (err) {
        next(err);
    }
}

async function updateItemBatch(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const batchId = Number(req.params.batchId);
        const { ponSerialNumber, serialNumber, batchNo } = req.body || {};

        const batch = await req.prisma.inventoryItemBatch.findFirst({
            where: { id: batchId, ispId }
        });
        if (!batch) {
            return res.status(404).json({ error: 'Inventory batch not found' });
        }

        const updateData = {};
        if (ponSerialNumber !== undefined) {
            const cleanPon = String(ponSerialNumber || '').trim();
            updateData.ponSerialNumber = cleanPon || null;
        }
        if (serialNumber !== undefined) {
            const cleanSn = String(serialNumber || '').trim();
            updateData.serialNumber = cleanSn || null;
        }
        if (batchNo !== undefined) {
            const cleanBatchNo = String(batchNo || '').trim();
            updateData.batchNo = cleanBatchNo || null;
        }

        const updated = await req.prisma.inventoryItemBatch.update({
            where: { id: batch.id },
            data: updateData
        });

        return res.json({ success: true, data: updated });
    } catch (err) {
        next(err);
    }
}

async function listAllInventoryBatches(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const { search, status, itemId, branchId } = req.query || {};
        const pageNum = Math.max(1, Number(req.query?.page) || 1);
        const limitNum = Math.min(100, Math.max(1, Number(req.query?.limit) || 25));

        const where = { ispId };
        if (itemId && !isNaN(Number(itemId))) {
            const parent = await req.prisma.InventoryItem.findFirst({
                where: { id: Number(itemId), ispId },
                select: { id: true, accountingItemId: true }
            });
            if (parent) {
                where.OR = [
                    { inventoryItemId: parent.id },
                    ...(parent.accountingItemId ? [{ accountingItemId: String(parent.accountingItemId) }] : [])
                ];
            } else {
                where.inventoryItemId = Number(itemId);
            }
        }

        if (branchId && branchId !== 'all' && !isNaN(Number(branchId))) {
            where.branchId = Number(branchId);
        }

        const stUpper = String(status || '').trim().toUpperCase();
        if (stUpper && stUpper !== 'ALL') {
            if (stUpper === 'IN_STOCK') {
                where.customerId = null;
                where.status = { in: ['IN_STOCK', 'ASSIGNED_TO_BRANCH'] };
            } else if (stUpper === 'ASSIGNED_TO_CUSTOMER') {
                where.AND = [...(where.AND || []), { OR: [{ customerId: { not: null } }, { status: 'ASSIGNED_TO_CUSTOMER' }] }];
            } else {
                where.status = stUpper;
            }
        }

        if (search && String(search).trim()) {
            const raw = String(search).trim();
            const norm = raw.replace(/[^a-zA-Z0-9]/g, '');
            const num = /^\d+$/.test(raw) ? Number(raw) : null;

            const [matchingParents, matchingCustomers] = await Promise.all([
                req.prisma.InventoryItem.findMany({
                    where: {
                        ispId,
                        OR: [
                            { name: { contains: raw } },
                            { itemCode: { contains: raw } },
                            { itemGroup: { contains: raw } }
                        ]
                    },
                    select: { id: true, accountingItemId: true },
                    take: 200
                }).catch(() => []),
                req.prisma.customer.findMany({
                    where: {
                        ispId,
                        OR: [
                            { customerUniqueId: { contains: raw } },
                            { lead: { firstName: { contains: raw } } },
                            { lead: { lastName: { contains: raw } } }
                        ]
                    },
                    select: { id: true },
                    take: 100
                }).catch(() => [])
            ]);

            const orList = [
                { batchNo: { contains: raw } },
                { serialNumber: { contains: raw } },
                { ponSerialNumber: { contains: raw } },
                { itemName: { contains: raw } }
            ];
            if (norm && norm !== raw) {
                orList.push(
                    { batchNo: { contains: norm } },
                    { serialNumber: { contains: norm } },
                    { ponSerialNumber: { contains: norm } }
                );
            }
            if (num && Number.isInteger(num)) {
                orList.push({ accountingBatchId: num });
            }
            const pIds = matchingParents.map(p => p.id);
            const pAccIds = matchingParents.map(p => p.accountingItemId).filter(Boolean).map(String);
            if (pIds.length) orList.push({ inventoryItemId: { in: pIds } });
            if (pAccIds.length) orList.push({ accountingItemId: { in: pAccIds } });
            const cIds = matchingCustomers.map(c => c.id);
            if (cIds.length) orList.push({ customerId: { in: cIds } });

            where.AND = [...(where.AND || []), { OR: orList }];
        }

        const [total, batches, totalAll, usedCount, missingPonCount] = await Promise.all([
            req.prisma.inventoryItemBatch.count({ where }),
            req.prisma.inventoryItemBatch.findMany({
                where,
                orderBy: [{ updatedAt: 'desc' }, { accountingBatchId: 'desc' }],
                skip: (pageNum - 1) * limitNum,
                take: limitNum
            }),
            req.prisma.inventoryItemBatch.count({ where: { ispId } }),
            req.prisma.inventoryItemBatch.count({
                where: { ispId, OR: [{ customerId: { not: null } }, { status: 'ASSIGNED_TO_CUSTOMER' }] }
            }),
            req.prisma.inventoryItemBatch.count({
                where: { ispId, OR: [{ ponSerialNumber: null }, { ponSerialNumber: '' }] }
            })
        ]);

        const invIds = [...new Set(batches.map(b => b.inventoryItemId).filter(Boolean))];
        const accIds = [...new Set(batches.map(b => b.accountingItemId).filter(Boolean).map(String))];
        const branchIds = [...new Set(batches.map(b => b.branchId).filter(Boolean))];
        const userIds = [...new Set(batches.map(b => b.userId).filter(Boolean))];
        const customerIds = [...new Set(batches.map(b => b.customerId).filter(Boolean))];

        const [parentItems, branches, users, customers] = await Promise.all([
            (invIds.length || accIds.length)
                ? req.prisma.InventoryItem.findMany({
                    where: {
                        ispId,
                        OR: [
                            ...(invIds.length ? [{ id: { in: invIds } }] : []),
                            ...(accIds.length ? [{ accountingItemId: { in: accIds } }] : [])
                        ]
                    },
                    select: { id: true, name: true, itemCode: true, type: true, itemGroup: true, unit: true, unitSymbol: true, accountingItemId: true }
                })
                : [],
            branchIds.length ? req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } }) : [],
            userIds.length ? req.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [],
            customerIds.length ? req.prisma.customer.findMany({
                where: { id: { in: customerIds } },
                select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
            }) : []
        ]);

        const parentById = new Map(parentItems.map(p => [p.id, p]));
        const parentByAcc = new Map(parentItems.filter(p => p.accountingItemId).map(p => [String(p.accountingItemId), p]));
        const branchById = new Map(branches.map(b => [b.id, b]));
        const userById = new Map(users.map(u => [u.id, u]));
        const customerById = new Map(customers.map(c => [c.id, c]));

        const enriched = batches.map(b => {
            const parent = (b.inventoryItemId ? parentById.get(b.inventoryItemId) : null)
                || (b.accountingItemId ? parentByAcc.get(String(b.accountingItemId)) : null)
                || null;
            return {
                ...b,
                parentItem: parent,
                branch: b.branchId ? branchById.get(b.branchId) || null : null,
                user: b.userId ? userById.get(b.userId) || null : null,
                customer: b.customerId ? customerById.get(b.customerId) || null : null,
                hasPonSerial: Boolean(b.ponSerialNumber && String(b.ponSerialNumber).trim())
            };
        });

        return res.json({
            success: true,
            data: enriched,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total,
                totalPages: Math.max(1, Math.ceil(total / limitNum))
            },
            stats: {
                total: totalAll,
                available: Math.max(0, totalAll - usedCount),
                used: usedCount,
                missingPon: missingPonCount
            }
        });
    } catch (err) {
        next(err);
    }
}

async function createLocalItemBatch(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const itemId = Number(req.params.itemId);
        const { getMasterInventorySettings, recalculateInventoryItemQtyFromBatches } = require('../utils/nepurixBatchHelper');

        const settings = await getMasterInventorySettings(req.prisma, ispId);
        if (!settings.allowLocalInventoryItemCreation) {
            return res.status(403).json({
                error: 'Local inventory & batch creation is disabled in System Settings. Enable "Allow Local Inventory Item Creation" in System Settings to add batches manually.'
            });
        }

        const item = await req.prisma.InventoryItem.findFirst({
            where: { id: itemId, ispId }
        });
        if (!item) {
            return res.status(404).json({ error: 'Inventory item not found' });
        }

        const rawRows = Array.isArray(req.body?.batches) ? req.body.batches : [req.body || {}];
        const validRows = rawRows.filter((r) => r && (String(r.batchNo || '').trim() || String(r.serialNumber || '').trim()));
        if (!validRows.length) {
            return res.status(400).json({ error: 'Batch No is required.' });
        }

        // Next unique accountingBatchId under provider='LOCAL' (never collides with accounting provider IDs)
        const latestLocal = await req.prisma.inventoryItemBatch.findFirst({
            where: { ispId, accountingProvider: 'LOCAL' },
            orderBy: { accountingBatchId: 'desc' },
            select: { accountingBatchId: true }
        });
        let nextLocalBatchId = Math.max(900000, Number(latestLocal?.accountingBatchId || 0)) + 1;

        const created = [];
        for (const row of validRows) {
            const batchNo = String(row.batchNo || '').trim() || null;
            const serialNumber = String(row.serialNumber || '').trim() || null;
            const ponSerialNumber = String(row.ponSerialNumber || '').trim() || null;
            const stockQty = row.stockQty !== undefined && row.stockQty !== null && !isNaN(Number(row.stockQty))
                ? Math.max(1, Number(row.stockQty))
                : 1;

            let rawAttributesJson = null;
            if (Array.isArray(row.attributes) && row.attributes.length > 0) {
                const cleaned = row.attributes
                    .map((a) => ({
                        Attribute: String(a.attribute || a.Attribute || '').trim(),
                        Value: String(a.value || a.Value || '').trim()
                    }))
                    .filter((a) => a.Attribute || a.Value);
                if (cleaned.length) rawAttributesJson = JSON.stringify(cleaned);
            } else if (serialNumber || ponSerialNumber) {
                const attrs = [];
                if (serialNumber) attrs.push({ Attribute: 'SNO', Value: serialNumber });
                if (ponSerialNumber) attrs.push({ Attribute: 'PON SNO', Value: ponSerialNumber });
                rawAttributesJson = JSON.stringify(attrs);
            }

            const batchRow = await req.prisma.inventoryItemBatch.create({
                data: {
                    ispId,
                    inventoryItemId: item.id,
                    accountingItemId: String(item.accountingItemId || `LOCAL-${item.id}`),
                    accountingBatchId: nextLocalBatchId++,
                    accountingProvider: 'LOCAL',
                    itemName: item.name || null,
                    batchNo,
                    serialNumber,
                    ponSerialNumber,
                    stockQty,
                    rawAttributesJson,
                    status: 'IN_STOCK',
                    lastSyncedAt: new Date()
                }
            });
            created.push(batchRow);
        }

        if (!item.accountingBatchId && created[0]?.accountingBatchId) {
            await req.prisma.InventoryItem.update({
                where: { id: item.id },
                data: { accountingBatchId: created[0].accountingBatchId }
            }).catch(() => { });
        }

        await recalculateInventoryItemQtyFromBatches(req.prisma, ispId, item.id, item.accountingItemId);

        return res.status(201).json({
            success: true,
            createdCount: created.length,
            data: created.length === 1 ? created[0] : created
        });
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
    getBatchLogs,
    assignInventoryItem,
    listMyAssignedInventory,
    returnMyAssignedDevice,
    getItemBatches,
    listAllInventoryBatches,
    syncItemBatches,
    createLocalItemBatch,
    assignItemBatch,
    returnItemBatch,
    updateItemBatch
};

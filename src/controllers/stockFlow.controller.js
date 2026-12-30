const { convertToNepaliDate } = require('../utils/dateHelper');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { createSystemNotification } = require('../utils/notificationHelper');

function getRoleNameLower(user) {
    const raw = typeof user?.role === 'string' ? user.role : (user?.role?.name || '');
    return String(raw || '').trim().toLowerCase();
}

function isAdminOrGlobalReviewer(user) {
    if (user?.isPlatformSuperAdmin) return true;
    const roleName = getRoleNameLower(user);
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
        roleName.startsWith('global') ||
        roleName.includes('global')
    );
}

/**
 * Admin, Global Support / Global Manager, Account / Finance, and Inventory roles
 * may create a Stock Requisition on behalf of any Organization/Branch.
 * Branch-level users always default to their own Organization / Branch.
 */
function canChooseFromEntity(user) {
    const roleName = getRoleNameLower(user);
    if (!roleName) return false;
    if (roleName.includes('branch')) return false;
    return (
        isAdminOrGlobalReviewer(user) ||
        roleName.includes('account') ||
        roleName.includes('finance') ||
        roleName.includes('inventory')
    );
}

function canIssueOrApproveStock(user) {
    const roleName = getRoleNameLower(user);
    const perms = Array.isArray(user?.permissions) ? user.permissions : [];
    if (perms.includes('inventory_manage') || perms.includes('finance_request_approvals')) return true;
    return canChooseFromEntity(user) || roleName.includes('branch admin');
}

function getTodayDateMeta() {
    const now = new Date();
    const npt = new Date(now.getTime() + 5.75 * 3600 * 1000);
    const todayAd = npt.toISOString().slice(0, 10);
    const todayBs = convertToNepaliDate(todayAd, 'YYYY-MM-DD') || '2083-01-01';
    const parts = todayBs.split('-').map(Number);
    const bsYear = parts[0] || 2083;
    const bsMonth = parts[1] || 1;
    const startYearShort = (bsMonth >= 4 ? bsYear : bsYear - 1) % 100;
    const endYearShort = (startYearShort + 1) % 100;
    const fiscalYear = `${String(startYearShort).padStart(2, '0')}/${String(endYearShort).padStart(2, '0')}`;
    return { todayAd, todayBs, fiscalYear };
}

async function generateNextDocNo(prisma, ispId, table, column, prefix, fiscalYear) {
    const rows = await prisma.$queryRawUnsafe(
        `SELECT \`${column}\` AS docNo FROM \`${table}\` WHERE ispId = ? AND \`${column}\` LIKE ? ORDER BY id DESC LIMIT 100`,
        Number(ispId),
        `${prefix}-%-${fiscalYear}`
    ).catch(() => []);
    let maxSeq = 0;
    const re = new RegExp(`^${prefix}-(\\d+)-${fiscalYear.replace('/', '\\/')}$`);
    for (const r of rows) {
        const m = String(r.docNo || '').match(re);
        if (m) {
            const num = parseInt(m[1], 10);
            if (!isNaN(num) && num > maxSeq) maxSeq = num;
        }
    }
    return `${prefix}-${String(maxSeq + 1).padStart(5, '0')}-${fiscalYear}`;
}

function buildFinTagLabel(entityType, orgId, branchId, branchMap, companyName) {
    if (entityType === 'GLOBAL_ADMIN' || entityType === 'HEAD_OFFICE' || (!orgId && !branchId)) {
        return {
            entityType: entityType || 'GLOBAL_ADMIN',
            orgName: companyName || 'Head Office',
            orgCode: 'HQ',
            branchName: 'Global Admin / Head Office',
            branchCode: 'GLOBAL',
            tags: [companyName ? companyName.split(' ')[0] : 'Arrownet', 'Global Admin']
        };
    }
    const branch = branchId ? branchMap.get(Number(branchId)) : null;
    const org = orgId
        ? branchMap.get(Number(orgId))
        : (branch?.parentId ? branchMap.get(Number(branch.parentId)) : branch);

    const tags = [];
    if (org) tags.push(org.code || org.name);
    if (branch && (!org || branch.id !== org.id)) tags.push(branch.code || branch.name);
    else if (org) tags.push(org.name);

    return {
        entityType: branch && org && branch.id !== org.id ? 'BRANCH' : 'ORGANIZATION',
        orgId: org?.id || null,
        orgName: org?.name || null,
        orgCode: org?.code || null,
        branchId: branch?.id || org?.id || null,
        branchName: branch?.name || org?.name || null,
        branchCode: branch?.code || org?.code || null,
        tags
    };
}

function normalizeTargetSelection(bodyPrefix, payload, branchMap, fallbackEntityType = 'GLOBAL_ADMIN') {
    const rawType = String(payload?.[`${bodyPrefix}EntityType`] || '').trim().toUpperCase();
    const rawOrgId = payload?.[`${bodyPrefix}OrgId`] ? Number(payload[`${bodyPrefix}OrgId`]) : null;
    const rawBranchId = payload?.[`${bodyPrefix}BranchId`] ? Number(payload[`${bodyPrefix}BranchId`]) : null;

    if (rawBranchId && branchMap.has(rawBranchId)) {
        const b = branchMap.get(rawBranchId);
        const resolvedOrgId = rawOrgId || (b.parentId ? Number(b.parentId) : b.id);
        return {
            entityType: b.parentId ? 'BRANCH' : 'ORGANIZATION',
            orgId: resolvedOrgId,
            branchId: b.id
        };
    }
    if (rawOrgId && branchMap.has(rawOrgId)) {
        return {
            entityType: 'ORGANIZATION',
            orgId: rawOrgId,
            branchId: rawOrgId
        };
    }
    if (rawType === 'HEAD_OFFICE' || rawType === 'GLOBAL_ADMIN') {
        return { entityType: rawType, orgId: null, branchId: null };
    }
    return { entityType: fallbackEntityType, orgId: null, branchId: null };
}

async function getBranchLookup(prisma, ispId) {
    const [branches, isp] = await Promise.all([
        prisma.Branch.findMany({
            where: { ispId: Number(ispId), isDeleted: false },
            select: { id: true, name: true, code: true, parentId: true, isReseller: true },
            orderBy: [{ parentId: 'asc' }, { name: 'asc' }]
        }),
        prisma.iSP.findUnique({
            where: { id: Number(ispId) },
            select: { id: true, companyName: true, address: true, phoneNumber: true }
        })
    ]);
    const branchMap = new Map(branches.map(b => [Number(b.id), b]));
    return { branches, branchMap, isp };
}

async function isCatalogAccountingOnly(prisma, ispId) {
    try {
        const setting = await prisma.iSPSettings.findFirst({
            where: { ispId: Number(ispId), key: 'inventoryCatalogAccountingOnly' },
            select: { value: true }
        });
        if (!setting || setting.value === undefined || setting.value === null) return true; // default: Accounting only
        return String(setting.value).trim().toLowerCase() !== 'false';
    } catch {
        return true;
    }
}

async function buildCatalogItems(prisma, ispId, sourceBranchId = null, accountingOnlyOverride = null) {
    const accountingOnly = accountingOnlyOverride !== null
        ? Boolean(accountingOnlyOverride)
        : await isCatalogAccountingOnly(prisma, ispId);

    // Include every distinct item matching accountingOnly setting so Stock Requisition can request even 0-stock items
    const items = await prisma.inventoryItem.findMany({
        where: {
            ispId: Number(ispId),
            ...(accountingOnly
                ? { OR: [{ accountingItemId: { not: null } }, { accountingProvider: { not: null } }] }
                : {})
        },
        select: {
            id: true,
            name: true,
            type: true,
            itemGroup: true,
            itemCode: true,
            unit: true,
            unitSymbol: true,
            qty: true,
            availableQty: true,
            branchId: true,
            customerId: true,
            salesRate: true,
            purchaseRate: true,
            serialNumber: true,
            status: true,
            updatedAt: true
        },
        orderBy: [{ name: 'asc' }, { id: 'desc' }]
    });

    const AVAILABLE_STATUSES = new Set(['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'RETURNED', 'REFURBISHED']);
    const catalogMap = new Map();
    for (const item of items) {
        const cleanName = String(item.name || '').trim();
        if (!cleanName) continue;
        const key = item.itemCode
            ? `code:${String(item.itemCode).trim().toLowerCase()}`
            : `name:${cleanName.toLowerCase()}`;

        const isCountable = item.customerId == null && AVAILABLE_STATUSES.has(item.status);
        const available = isCountable ? Math.max(0, Number(item.availableQty ?? item.qty ?? 0)) : 0;
        const branchMatch = sourceBranchId
            ? Number(item.branchId || 0) === Number(sourceBranchId)
            : !item.branchId;

        if (!catalogMap.has(key)) {
            catalogMap.set(key, {
                inventoryItemId: item.id,
                name: cleanName,
                type: item.type || 'OTHER',
                itemGroup: item.itemGroup || item.type || 'General',
                itemCode: item.itemCode || null,
                unit: item.unit || 'Pieces',
                unitSymbol: item.unitSymbol || item.unit || 'Pcs',
                salesRate: Number(item.salesRate ?? item.purchaseRate ?? 0),
                purchaseRate: Number(item.purchaseRate ?? item.salesRate ?? 0),
                totalStockQty: 0,
                sourceStockQty: 0,
                hqStockQty: 0
            });
        }
        const entry = catalogMap.get(key);
        if (isCountable) {
            entry.totalStockQty += available;
            if (!item.branchId) entry.hqStockQty += available;
            if (branchMatch) {
                entry.sourceStockQty += available;
                if (available > 0) entry.inventoryItemId = item.id;
            }
        }
        if (!entry.unit && item.unit) entry.unit = item.unit;
        if (!entry.unitSymbol && (item.unitSymbol || item.unit)) entry.unitSymbol = item.unitSymbol || item.unit;
        if (!entry.itemGroup && item.itemGroup) entry.itemGroup = item.itemGroup;
        if (!entry.salesRate && (item.salesRate || item.purchaseRate)) entry.salesRate = Number(item.salesRate ?? item.purchaseRate ?? 0);
    }

    return Array.from(catalogMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

async function buildAvailableBatches(prisma, ispId, sourceBranchId = null) {
    const batches = await prisma.inventoryItemBatch.findMany({
        where: {
            ispId: Number(ispId),
            customerId: null,
            NOT: { status: 'ASSIGNED_TO_CUSTOMER' },
            stockQty: { gt: 0 },
            ...(sourceBranchId ? { branchId: Number(sourceBranchId) } : { branchId: null })
        },
        select: {
            accountingBatchId: true,
            accountingItemId: true,
            inventoryItemId: true,
            itemName: true,
            batchNo: true,
            serialNumber: true,
            ponSerialNumber: true,
            stockQty: true,
            status: true,
            branchId: true
        },
        orderBy: [{ itemName: 'asc' }, { accountingBatchId: 'asc' }],
        take: 5000
    });

    if (!batches.length) return [];

    const invIds = [...new Set(batches.map((b) => b.inventoryItemId).filter(Boolean).map(Number))];
    const accItemIds = [...new Set(batches.map((b) => b.accountingItemId).filter(Boolean).map(String))];

    const parents = await prisma.inventoryItem.findMany({
        where: {
            ispId: Number(ispId),
            OR: [
                ...(invIds.length ? [{ id: { in: invIds } }] : []),
                ...(accItemIds.length ? [{ accountingItemId: { in: accItemIds } }] : [])
            ]
        },
        select: {
            id: true,
            name: true,
            type: true,
            itemGroup: true,
            itemCode: true,
            accountingItemId: true,
            unit: true,
            unitSymbol: true,
            salesRate: true,
            purchaseRate: true
        }
    });

    const parentById = new Map(parents.map((p) => [p.id, p]));
    const parentByAccId = new Map();
    for (const p of parents) {
        if (p.accountingItemId && !parentByAccId.has(String(p.accountingItemId))) {
            parentByAccId.set(String(p.accountingItemId), p);
        }
    }

    return batches.map((b) => {
        const parent =
            (b.inventoryItemId ? parentById.get(Number(b.inventoryItemId)) : null) ||
            (b.accountingItemId ? parentByAccId.get(String(b.accountingItemId)) : null) ||
            null;
        return {
            accountingBatchId: b.accountingBatchId,
            batchNo: b.batchNo || String(b.accountingBatchId),
            serialNumber: b.serialNumber || null,
            ponSerialNumber: b.ponSerialNumber || null,
            stockQty: Number(b.stockQty ?? 0),
            inventoryItemId: parent?.id || b.inventoryItemId || null,
            accountingItemId: b.accountingItemId ? String(b.accountingItemId) : null,
            itemName: parent?.name || b.itemName || `Item #${b.accountingItemId}`,
            itemCode: parent?.itemCode || null,
            itemGroup: parent?.itemGroup || parent?.type || 'Inventory',
            unit: parent?.unit || 'Pieces',
            unitSymbol: parent?.unitSymbol || parent?.unit || 'Pcs',
            unitPrice: Number(parent?.salesRate ?? parent?.purchaseRate ?? 0)
        };
    });
}

async function getStockFlowContext(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { todayAd, todayBs, fiscalYear } = getTodayDateMeta();
        const { branches, branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const canChooseFrom = canChooseFromEntity(req.user);
        const sourceBranchId = req.query.sourceBranchId && req.query.sourceBranchId !== 'GLOBAL_ADMIN' && req.query.sourceBranchId !== 'HEAD_OFFICE'
            ? Number(req.query.sourceBranchId)
            : null;

        const accountingOnly = await isCatalogAccountingOnly(req.prisma, req.ispId);
        const [nextRequisitionNo, nextIssueNo, catalogItems, availableBatches, staffUsers] = await Promise.all([
            generateNextDocNo(req.prisma, req.ispId, 'stock_requisitions', 'requisitionNo', 'SR', fiscalYear),
            generateNextDocNo(req.prisma, req.ispId, 'stock_issues', 'issueNo', 'STKISU', fiscalYear),
            buildCatalogItems(req.prisma, req.ispId, sourceBranchId, accountingOnly),
            buildAvailableBatches(req.prisma, req.ispId, sourceBranchId).catch(() => []),
            req.prisma.user.findMany({
                where: {
                    ispId: Number(req.ispId),
                    isDeleted: false,
                    isPlatformSuperAdmin: false,
                    customerId: null,
                    OR: [
                        { role: null },
                        { role: { name: { notIn: ['customer', 'Customer', 'CUSTOMER'] } } }
                    ]
                },
                select: { id: true, name: true, email: true, branchId: true },
                orderBy: { name: 'asc' }
            }).catch(() => [])
        ]);

        const userBranchId = req.branchId || req.user?.branchId || null;
        let defaultFrom = { entityType: 'HEAD_OFFICE', orgId: null, branchId: null };
        if (userBranchId && branchMap.has(Number(userBranchId))) {
            const ub = branchMap.get(Number(userBranchId));
            defaultFrom = {
                entityType: ub.parentId ? 'BRANCH' : 'ORGANIZATION',
                orgId: ub.parentId ? Number(ub.parentId) : Number(ub.id),
                branchId: Number(ub.id)
            };
        }

        res.json({
            todayAd,
            todayBs,
            fiscalYear,
            nextRequisitionNo,
            nextIssueNo,
            canChooseFrom,
            defaultFrom,
            defaultTo: { entityType: 'GLOBAL_ADMIN', orgId: null, branchId: null },
            companyInfo: isp,
            branches,
            catalogItems,
            availableBatches,
            users: staffUsers,
            inventoryCatalogAccountingOnly: accountingOnly
        });
    } catch (err) {
        next(err);
    }
}

async function listRequisitions(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { search = '', status = 'ALL', requestType = 'ALL', period = 'THIS_YEAR', page, limit } = req.query;
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const isGlobal = isAdminOrGlobalReviewer(req.user) || canChooseFromEntity(req.user);
        const userBranchId = req.branchId || req.user?.branchId || null;

        let dateFilterSql = '';
        if (period === 'THIS_MONTH') {
            dateFilterSql = ` AND r.createdAt >= DATE_FORMAT(NOW(), '%Y-%m-01')`;
        } else if (period === 'THIS_YEAR') {
            dateFilterSql = ` AND r.createdAt >= DATE_SUB(NOW(), INTERVAL 365 DAY)`;
        }

        const rawRows = await req.prisma.$queryRawUnsafe(
            `SELECT r.* FROM \`stock_requisitions\` r
             WHERE r.ispId = ?${dateFilterSql}
             ORDER BY r.createdAt DESC`,
            Number(req.ispId)
        );

        const reqIds = rawRows.map(r => Number(r.id));
        const itemRows = reqIds.length
            ? await req.prisma.$queryRawUnsafe(
                `SELECT * FROM \`stock_requisition_items\` WHERE requisitionId IN (${reqIds.map(() => '?').join(',')}) ORDER BY lineOrder ASC, id ASC`,
                ...reqIds
            )
            : [];

        // Live stock map across ISP so "Current Qty" in list is always accurate
        const catalog = await buildCatalogItems(req.prisma, req.ispId, null);
        const stockByName = new Map(catalog.map(c => [c.name.toLowerCase(), c.totalStockQty]));
        const stockByCode = new Map(catalog.filter(c => c.itemCode).map(c => [String(c.itemCode).toLowerCase(), c.totalStockQty]));

        const itemsByReq = new Map();
        for (const it of itemRows) {
            const rid = Number(it.requisitionId);
            if (!itemsByReq.has(rid)) itemsByReq.set(rid, []);
            const liveStock = (it.itemCode && stockByCode.get(String(it.itemCode).toLowerCase()))
                ?? stockByName.get(String(it.itemName || '').toLowerCase())
                ?? Number(it.inStockQty || 0);
            itemsByReq.get(rid).push({
                ...it,
                currentStockQty: liveStock
            });
        }

        // Include legacy BranchRequest rows that are not mirrored into stock_requisitions
        const migratedLegacyIds = new Set(rawRows.map(r => r.legacyBranchRequestId).filter(Boolean).map(Number));
        const legacyRows = await req.prisma.branchRequest.findMany({
            where: {
                ispId: Number(req.ispId),
                ...(!isGlobal && userBranchId ? { branchId: Number(userBranchId) } : {})
            },
            include: {
                branch: { select: { id: true, name: true, code: true, parentId: true } },
                customer: { include: { lead: true } }
            },
            orderBy: { createdAt: 'desc' }
        }).catch(() => []);

        const allUserIds = Array.from(new Set([
            ...rawRows.flatMap(r => [r.requestedById, r.approvedById].filter(Boolean)),
            ...legacyRows.flatMap(r => [r.requestedBy, r.approvedBy].filter(Boolean))
        ]));
        const users = allUserIds.length
            ? await req.prisma.user.findMany({ where: { id: { in: allUserIds } }, select: { id: true, name: true, email: true } })
            : [];
        const userMap = new Map(users.map(u => [u.id, u.name || u.email]));

        const mappedNew = rawRows
            .filter(r => {
                if (isGlobal || !userBranchId) return true;
                return Number(r.fromBranchId) === Number(userBranchId)
                    || Number(r.fromOrgId) === Number(userBranchId)
                    || Number(r.toBranchId) === Number(userBranchId)
                    || Number(r.toOrgId) === Number(userBranchId)
                    || Number(r.requestedById) === Number(req.user?.id);
            })
            .map(r => {
                const lines = itemsByReq.get(Number(r.id)) || [];
                const categories = Array.from(new Set(lines.map(l =>
                    r.requestType === 'BALANCE_TOPUP' ? 'Balance Top Up' : (l.itemGroup || 'Inventory')
                )));
                return {
                    id: Number(r.id),
                    isLegacy: false,
                    requisitionNo: r.requisitionNo,
                    requestType: r.requestType,
                    dateAd: r.dateAd,
                    dateBs: r.dateBs,
                    from: buildFinTagLabel(r.fromEntityType, r.fromOrgId, r.fromBranchId, branchMap, isp?.companyName),
                    to: buildFinTagLabel(r.toEntityType, r.toOrgId, r.toBranchId, branchMap, isp?.companyName),
                    fromOrgId: r.fromOrgId,
                    fromBranchId: r.fromBranchId,
                    toOrgId: r.toOrgId,
                    toBranchId: r.toBranchId,
                    status: r.status,
                    paymentMethod: r.paymentMethod,
                    referenceNumber: r.referenceNumber,
                    autoCreditWallet: Boolean(r.autoCreditWallet),
                    remarks: r.remarks || '',
                    rejectionReason: r.rejectionReason || null,
                    categories,
                    items: lines,
                    requestedById: r.requestedById,
                    requestedByName: userMap.get(r.requestedById) || `User #${r.requestedById}`,
                    approvedByName: r.approvedById ? (userMap.get(r.approvedById) || `User #${r.approvedById}`) : null,
                    createdAt: r.createdAt,
                    updatedAt: r.updatedAt
                };
            });

        const mappedLegacy = legacyRows
            .filter(r => !migratedLegacyIds.has(Number(r.id)))
            .map(r => {
                let details = {};
                try {
                    details = typeof r.details === 'string' ? JSON.parse(r.details) : (r.details || {});
                } catch { details = {}; }
                const dateAd = new Date(r.createdAt).toISOString().slice(0, 10);
                const dateBs = convertToNepaliDate(dateAd, 'YYYY-MM-DD') || dateAd;
                const statusTitle = r.status === 'PENDING' ? 'Requested' : (r.status === 'APPROVED' ? 'Approved' : (r.status === 'REJECTED' ? 'Rejected' : r.status));
                const legacyItemName = r.type === 'BALANCE_TOPUP'
                    ? 'Balance Top Up'
                    : (details.model || details.materialName || details.subject || details.itemName || r.type.replace(/_/g, ' '));
                const legacyQty = r.type === 'BALANCE_TOPUP'
                    ? Number(details.amount || 0)
                    : Number(details.quantity || 1);
                return {
                    id: `legacy-${r.id}`,
                    legacyId: r.id,
                    isLegacy: true,
                    requisitionNo: `REQ-${String(r.id).padStart(5, '0')}`,
                    requestType: r.type,
                    dateAd,
                    dateBs,
                    from: buildFinTagLabel('BRANCH', r.branch?.parentId || r.branchId, r.branchId, branchMap, isp?.companyName),
                    to: buildFinTagLabel('GLOBAL_ADMIN', null, null, branchMap, isp?.companyName),
                    fromOrgId: r.branch?.parentId || r.branchId,
                    fromBranchId: r.branchId,
                    toOrgId: null,
                    toBranchId: null,
                    status: statusTitle,
                    paymentMethod: details.paymentMethod || null,
                    referenceNumber: details.referenceNumber || null,
                    remarks: r.reason || details.notes || details.subject || '',
                    categories: [r.type === 'BALANCE_TOPUP' ? 'Balance Top Up' : (details.deviceType || r.type.replace(/_/g, ' '))],
                    items: [{
                        id: `legacy-item-${r.id}`,
                        itemName: legacyItemName,
                        itemGroup: r.type === 'BALANCE_TOPUP' ? 'Balance Top Up' : (details.deviceType || r.type),
                        unit: r.type === 'BALANCE_TOPUP' ? 'NPR' : (details.unit || 'Pcs'),
                        unitSymbol: r.type === 'BALANCE_TOPUP' ? 'NPR' : (details.unit || 'Pcs'),
                        inStockQty: 0,
                        currentStockQty: 0,
                        requestedQty: legacyQty,
                        issuedQty: 0,
                        receivedQty: 0,
                        urgency: 'Standard'
                    }],
                    legacyDetails: details,
                    requestedById: r.requestedBy,
                    requestedByName: userMap.get(r.requestedBy) || `User #${r.requestedBy}`,
                    approvedByName: r.approvedBy ? (userMap.get(r.approvedBy) || `User #${r.approvedBy}`) : null,
                    createdAt: r.createdAt,
                    updatedAt: r.updatedAt
                };
            });

        let combined = [...mappedNew, ...mappedLegacy].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

        if (status && status !== 'ALL') {
            combined = combined.filter(r => String(r.status || '').toLowerCase() === String(status).toLowerCase());
        }
        if (requestType && requestType !== 'ALL') {
            const rt = String(requestType).toUpperCase();
            if (rt === 'STOCK') {
                combined = combined.filter(r => ['STOCK', 'MIXED'].includes(String(r.requestType || '').toUpperCase()));
            } else if (rt === 'BALANCE_TOPUP') {
                combined = combined.filter(r => ['BALANCE_TOPUP', 'MIXED'].includes(String(r.requestType || '').toUpperCase()));
            } else {
                combined = combined.filter(r => String(r.requestType || '').toUpperCase() === rt);
            }
        }
        if (search && String(search).trim()) {
            const q = String(search).trim().toLowerCase();
            combined = combined.filter(r => {
                const hay = [
                    r.requisitionNo,
                    r.requestType,
                    r.status,
                    r.remarks,
                    r.requestedByName,
                    ...(r.from?.tags || []),
                    ...(r.to?.tags || []),
                    ...(r.items || []).map(i => `${i.itemName} ${i.itemGroup || ''} ${i.itemCode || ''}`)
                ].filter(Boolean).join(' ').toLowerCase();
                return hay.includes(q);
            });
        }

        const total = combined.length;
        if (page !== undefined || limit !== undefined) {
            const p = Math.max(1, parseInt(page, 10) || 1);
            const l = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
            const start = (p - 1) * l;
            return res.json({
                data: combined.slice(start, start + l),
                pagination: { page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) }
            });
        }

        res.json({ data: combined, pagination: { page: 1, limit: total || 50, total, totalPages: 1 } });
    } catch (err) {
        next(err);
    }
}

async function getRequisitionById(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { id } = req.params;
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_requisitions\` WHERE id = ? AND ispId = ? LIMIT 1`,
            Number(id),
            Number(req.ispId)
        );
        const r = rows?.[0];
        if (!r) return res.status(404).json({ error: 'Stock requisition not found' });

        const forIssue = req.query.forIssue === 'true';
        const items = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_requisition_items\` WHERE requisitionId = ?${forIssue ? ` AND (itemCode IS NULL OR itemCode != 'BAL-TOPUP')` : ''} ORDER BY lineOrder ASC, id ASC`,
            r.id
        );
        const catalog = await buildCatalogItems(req.prisma, req.ispId, r.toBranchId || null);
        const stockByName = new Map(catalog.map(c => [c.name.toLowerCase(), c]));
        const stockByCode = new Map(catalog.filter(c => c.itemCode).map(c => [String(c.itemCode).toLowerCase(), c]));

        const enrichedItems = items.map(it => {
            const cat = (it.itemCode && stockByCode.get(String(it.itemCode).toLowerCase()))
                || stockByName.get(String(it.itemName || '').toLowerCase());
            return {
                ...it,
                onHandQty: cat ? (r.toBranchId ? cat.sourceStockQty : cat.totalStockQty) : Number(it.inStockQty || 0),
                unitPrice: cat ? cat.salesRate : 0,
                unit: it.unit || cat?.unit || 'Pieces',
                unitSymbol: it.unitSymbol || cat?.unitSymbol || 'Pcs'
            };
        });

        res.json({
            ...r,
            from: buildFinTagLabel(r.fromEntityType, r.fromOrgId, r.fromBranchId, branchMap, isp?.companyName),
            to: buildFinTagLabel(r.toEntityType, r.toOrgId, r.toBranchId, branchMap, isp?.companyName),
            items: enrichedItems
        });
    } catch (err) {
        next(err);
    }
}

async function createRequisition(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const { todayAd, todayBs, fiscalYear } = getTodayDateMeta();
        const allowFromPick = canChooseFromEntity(req.user);

        const body = req.body || {};
        const requestType = String(body.requestType || 'STOCK').trim().toUpperCase();
        const status = body.saveAsDraft ? 'Draft' : 'Requested';
        const remarks = String(body.remarks || '').trim();
        if (!remarks && status !== 'Draft') {
            return res.status(400).json({ error: 'Remarks is required' });
        }

        const dateAd = String(body.dateAd || todayAd).slice(0, 10);
        const dateBs = String(body.dateBs || convertToNepaliDate(dateAd, 'YYYY-MM-DD') || todayBs).slice(0, 10);

        let fromSel;
        if (allowFromPick && (body.fromBranchId || body.fromOrgId || body.fromEntityType)) {
            fromSel = normalizeTargetSelection('from', body, branchMap, 'HEAD_OFFICE');
        } else {
            const userBranchId = req.branchId || req.user?.branchId || null;
            if (userBranchId && branchMap.has(Number(userBranchId))) {
                const ub = branchMap.get(Number(userBranchId));
                fromSel = {
                    entityType: ub.parentId ? 'BRANCH' : 'ORGANIZATION',
                    orgId: ub.parentId ? Number(ub.parentId) : Number(ub.id),
                    branchId: Number(ub.id)
                };
            } else if (allowFromPick) {
                fromSel = { entityType: 'HEAD_OFFICE', orgId: null, branchId: null };
            } else {
                return res.status(400).json({ error: 'Your user is not assigned to a Branch or Organization' });
            }
        }

        const toSel = normalizeTargetSelection('to', body, branchMap, 'GLOBAL_ADMIN');
        const rawItems = Array.isArray(body.items) ? body.items : [];
        let normalizedItems = [];

        if (requestType === 'BALANCE_TOPUP') {
            const first = rawItems[0] || {};
            const amt = Number(first.requestedQty || body.amount || 0);
            if (!amt || isNaN(amt) || amt <= 0) {
                return res.status(400).json({ error: 'Please enter a valid Balance Top Up amount' });
            }
            normalizedItems = [{
                inventoryItemId: null,
                itemName: 'Balance Top Up',
                itemCode: 'BAL-TOPUP',
                itemGroup: 'Balance Top Up',
                unit: 'NPR',
                unitSymbol: 'NPR',
                narration: first.narration || `${body.paymentMethod || 'BANK_TRANSFER'}${body.referenceNumber ? ` Ref:${body.referenceNumber}` : ''}`,
                inStockQty: 0,
                requestedQty: amt,
                requiredByAd: first.requiredByAd || null,
                requiredByBs: first.requiredByBs || null,
                urgency: first.urgency || 'Standard'
            }];
        } else {
            const catalog = await buildCatalogItems(req.prisma, req.ispId, toSel.branchId || null);
            const catById = new Map(catalog.map(c => [Number(c.inventoryItemId), c]));
            const catByName = new Map(catalog.map(c => [c.name.toLowerCase(), c]));

            for (const row of rawItems) {
                if (row.itemCode === 'BAL-TOPUP') continue;
                const qty = Number(row.requestedQty || 0);
                const name = String(row.itemName || '').trim();
                if (!name && qty <= 0) continue;
                if (!name) return res.status(400).json({ error: 'Item name is required on each requisition row' });
                if (qty <= 0) return res.status(400).json({ error: `Requested quantity must be greater than 0 for "${name}"` });

                const cat = (row.inventoryItemId && catById.get(Number(row.inventoryItemId))) || catByName.get(name.toLowerCase());
                normalizedItems.push({
                    inventoryItemId: cat?.inventoryItemId || (row.inventoryItemId ? Number(row.inventoryItemId) : null),
                    itemName: cat?.name || name,
                    itemCode: row.itemCode || cat?.itemCode || null,
                    itemGroup: row.itemGroup || cat?.itemGroup || 'Inventory',
                    unit: row.unit || cat?.unit || 'Pieces',
                    unitSymbol: row.unitSymbol || cat?.unitSymbol || 'Pcs',
                    narration: row.narration ? String(row.narration).trim() : null,
                    inStockQty: Number(cat ? (toSel.branchId ? cat.sourceStockQty : cat.totalStockQty) : (row.inStockQty || 0)),
                    requestedQty: qty,
                    requiredByAd: row.requiredByAd || null,
                    requiredByBs: row.requiredByBs || (row.requiredByAd ? convertToNepaliDate(row.requiredByAd, 'YYYY-MM-DD') : null),
                    urgency: ['Urgent', 'High', 'Standard'].includes(row.urgency) ? row.urgency : 'Standard'
                });
            }

            const extraBalanceAmt = Number(body.balanceTopupAmount || 0);
            if (extraBalanceAmt > 0) {
                normalizedItems.push({
                    inventoryItemId: null,
                    itemName: 'Balance Top Up',
                    itemCode: 'BAL-TOPUP',
                    itemGroup: 'Balance Top Up',
                    unit: 'NPR',
                    unitSymbol: 'NPR',
                    narration: `${body.paymentMethod || 'BANK_TRANSFER'}${body.referenceNumber ? ` Ref:${body.referenceNumber}` : ''}`,
                    inStockQty: 0,
                    requestedQty: extraBalanceAmt,
                    requiredByAd: body.balanceRequiredByAd || null,
                    requiredByBs: body.balanceRequiredByBs || (body.balanceRequiredByAd ? convertToNepaliDate(body.balanceRequiredByAd, 'YYYY-MM-DD') : null),
                    urgency: ['Urgent', 'High', 'Standard'].includes(body.balanceUrgency) ? body.balanceUrgency : 'Standard'
                });
            }

            if (normalizedItems.length === 0) {
                return res.status(400).json({ error: 'Please add at least one item or balance top-up amount' });
            }
        }

        const effectiveRequestType = (requestType === 'MIXED' || (requestType === 'STOCK' && Number(body.balanceTopupAmount || 0) > 0))
            ? 'MIXED'
            : requestType;
        const hasBalanceComponent = effectiveRequestType === 'BALANCE_TOPUP' || effectiveRequestType === 'MIXED';

        const requisitionNo = body.requisitionNo
            ? String(body.requisitionNo).trim()
            : await generateNextDocNo(req.prisma, req.ispId, 'stock_requisitions', 'requisitionNo', 'SR', fiscalYear);

        const createdId = await req.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
                `INSERT INTO \`stock_requisitions\`
                 (ispId, requisitionNo, requestType, dateAd, dateBs, fromEntityType, fromOrgId, fromBranchId, toEntityType, toOrgId, toBranchId, status, paymentMethod, referenceNumber, autoCreditWallet, remarks, requestedById, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
                Number(req.ispId),
                requisitionNo,
                effectiveRequestType,
                dateAd,
                dateBs,
                fromSel.entityType,
                fromSel.orgId,
                fromSel.branchId,
                toSel.entityType,
                toSel.orgId,
                toSel.branchId,
                status,
                hasBalanceComponent ? String(body.paymentMethod || 'BANK_TRANSFER').toUpperCase() : null,
                hasBalanceComponent ? (body.referenceNumber ? String(body.referenceNumber).trim() : null) : null,
                hasBalanceComponent ? (body.autoCreditWallet === false ? 0 : 1) : 0,
                remarks,
                Number(req.user.id)
            );
            const idRes = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
            const reqId = Number(idRes?.[0]?.id || 0);

            for (let i = 0; i < normalizedItems.length; i++) {
                const it = normalizedItems[i];
                await tx.$executeRawUnsafe(
                    `INSERT INTO \`stock_requisition_items\`
                     (requisitionId, lineOrder, inventoryItemId, itemName, itemCode, itemGroup, unit, unitSymbol, narration, inStockQty, requestedQty, requiredByAd, requiredByBs, urgency, createdAt)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                    reqId, i, it.inventoryItemId, it.itemName, it.itemCode, it.itemGroup,
                    it.unit, it.unitSymbol, it.narration, it.inStockQty, it.requestedQty,
                    it.requiredByAd, it.requiredByBs, it.urgency
                );
            }
            return reqId;
        });

        try {
            const wsManager = req.app.get('webSocketManager');
            const ispUsers = await req.prisma.user.findMany({
                where: { ispId: Number(req.ispId), isDeleted: false },
                select: { id: true, branchId: true, role: { select: { name: true } } }
            });
            const recipients = ispUsers.filter(u =>
                u.id !== req.user.id && (
                    isAdminOrGlobalReviewer(u) ||
                    (toSel.branchId && Number(u.branchId) === Number(toSel.branchId))
                )
            );
            const fromMeta = buildFinTagLabel(fromSel.entityType, fromSel.orgId, fromSel.branchId, branchMap, isp?.companyName);
            await Promise.all(recipients.map(u =>
                createSystemNotification(req.prisma, {
                    userId: u.id,
                    ispId: Number(req.ispId),
                    branchId: toSel.branchId || fromSel.branchId || null,
                    type: 'info',
                    title: `New Stock Requisition ${requisitionNo}`,
                    description: `${fromMeta.tags.join(' / ')} submitted ${requestType === 'BALANCE_TOPUP' ? 'Balance Top Up' : `${normalizedItems.length} item(s)`} requisition.`,
                    link: '/inventory/requisitions',
                    wsManager
                }).catch(() => null)
            ));
        } catch (_) {}

        res.status(201).json({ success: true, id: createdId, requisitionNo });
    } catch (err) {
        next(err);
    }
}

async function updateRequisition(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const id = Number(req.params.id);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_requisitions\` WHERE id = ? AND ispId = ? LIMIT 1`,
            id,
            Number(req.ispId)
        );
        const existing = rows?.[0];
        if (!existing) return res.status(404).json({ error: 'Stock requisition not found' });
        if (!['Draft', 'Requested'].includes(existing.status)) {
            return res.status(400).json({ error: `Cannot edit requisition with status ${existing.status}` });
        }

        const { branchMap } = await getBranchLookup(req.prisma, req.ispId);
        const body = req.body || {};
        const allowFromPick = canChooseFromEntity(req.user);
        const requestType = String(body.requestType || existing.requestType || 'STOCK').toUpperCase();
        const status = body.saveAsDraft ? 'Draft' : 'Requested';
        const remarks = String(body.remarks ?? existing.remarks ?? '').trim();
        if (!remarks && status !== 'Draft') {
            return res.status(400).json({ error: 'Remarks is required' });
        }

        const fromSel = allowFromPick && (body.fromBranchId || body.fromOrgId || body.fromEntityType)
            ? normalizeTargetSelection('from', body, branchMap, existing.fromEntityType)
            : { entityType: existing.fromEntityType, orgId: existing.fromOrgId, branchId: existing.fromBranchId };
        const toSel = normalizeTargetSelection('to', body, branchMap, existing.toEntityType || 'GLOBAL_ADMIN');
        const dateAd = String(body.dateAd || existing.dateAd).slice(0, 10);
        const dateBs = String(body.dateBs || convertToNepaliDate(dateAd, 'YYYY-MM-DD') || existing.dateBs).slice(0, 10);

        const rawItems = Array.isArray(body.items) ? body.items : [];
        const catalog = await buildCatalogItems(req.prisma, req.ispId, toSel.branchId || null);
        const catById = new Map(catalog.map(c => [Number(c.inventoryItemId), c]));
        const catByName = new Map(catalog.map(c => [c.name.toLowerCase(), c]));

        const normalizedItems = [];
        if (requestType === 'BALANCE_TOPUP') {
            const first = rawItems[0] || {};
            const amt = Number(first.requestedQty || body.amount || 0);
            if (!amt || amt <= 0) return res.status(400).json({ error: 'Valid Balance Top Up amount is required' });
            normalizedItems.push({
                inventoryItemId: null,
                itemName: 'Balance Top Up',
                itemCode: 'BAL-TOPUP',
                itemGroup: 'Balance Top Up',
                unit: 'NPR',
                unitSymbol: 'NPR',
                narration: first.narration || null,
                inStockQty: 0,
                requestedQty: amt,
                requiredByAd: first.requiredByAd || null,
                requiredByBs: first.requiredByBs || null,
                urgency: first.urgency || 'Standard'
            });
        } else {
            for (const row of rawItems) {
                if (row.itemCode === 'BAL-TOPUP') continue;
                const name = String(row.itemName || '').trim();
                const qty = Number(row.requestedQty || 0);
                if (!name && qty <= 0) continue;
                if (!name || qty <= 0) return res.status(400).json({ error: 'Each item requires a valid name and quantity > 0' });
                const cat = (row.inventoryItemId && catById.get(Number(row.inventoryItemId))) || catByName.get(name.toLowerCase());
                normalizedItems.push({
                    inventoryItemId: cat?.inventoryItemId || (row.inventoryItemId ? Number(row.inventoryItemId) : null),
                    itemName: cat?.name || name,
                    itemCode: row.itemCode || cat?.itemCode || null,
                    itemGroup: row.itemGroup || cat?.itemGroup || 'Inventory',
                    unit: row.unit || cat?.unit || 'Pieces',
                    unitSymbol: row.unitSymbol || cat?.unitSymbol || 'Pcs',
                    narration: row.narration ? String(row.narration).trim() : null,
                    inStockQty: Number(cat ? (toSel.branchId ? cat.sourceStockQty : cat.totalStockQty) : (row.inStockQty || 0)),
                    requestedQty: qty,
                    requiredByAd: row.requiredByAd || null,
                    requiredByBs: row.requiredByBs || (row.requiredByAd ? convertToNepaliDate(row.requiredByAd, 'YYYY-MM-DD') : null),
                    urgency: ['Urgent', 'High', 'Standard'].includes(row.urgency) ? row.urgency : 'Standard'
                });
            }
            const extraBalanceAmt = Number(body.balanceTopupAmount || 0);
            if (extraBalanceAmt > 0) {
                normalizedItems.push({
                    inventoryItemId: null,
                    itemName: 'Balance Top Up',
                    itemCode: 'BAL-TOPUP',
                    itemGroup: 'Balance Top Up',
                    unit: 'NPR',
                    unitSymbol: 'NPR',
                    narration: `${body.paymentMethod || 'BANK_TRANSFER'}${body.referenceNumber ? ` Ref:${body.referenceNumber}` : ''}`,
                    inStockQty: 0,
                    requestedQty: extraBalanceAmt,
                    requiredByAd: body.balanceRequiredByAd || null,
                    requiredByBs: body.balanceRequiredByBs || (body.balanceRequiredByAd ? convertToNepaliDate(body.balanceRequiredByAd, 'YYYY-MM-DD') : null),
                    urgency: ['Urgent', 'High', 'Standard'].includes(body.balanceUrgency) ? body.balanceUrgency : 'Standard'
                });
            }
            if (!normalizedItems.length) return res.status(400).json({ error: 'At least one item or balance top-up amount is required' });
        }

        const effectiveRequestType = (requestType === 'MIXED' || (requestType === 'STOCK' && Number(body.balanceTopupAmount || 0) > 0))
            ? 'MIXED'
            : requestType;
        const hasBalanceComponent = effectiveRequestType === 'BALANCE_TOPUP' || effectiveRequestType === 'MIXED';

        await req.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
                `UPDATE \`stock_requisitions\`
                 SET requestType = ?, dateAd = ?, dateBs = ?, fromEntityType = ?, fromOrgId = ?, fromBranchId = ?,
                     toEntityType = ?, toOrgId = ?, toBranchId = ?, status = ?, paymentMethod = ?, referenceNumber = ?,
                     autoCreditWallet = ?, remarks = ?, updatedAt = NOW(3)
                 WHERE id = ?`,
                effectiveRequestType, dateAd, dateBs, fromSel.entityType, fromSel.orgId, fromSel.branchId,
                toSel.entityType, toSel.orgId, toSel.branchId, status,
                hasBalanceComponent ? String(body.paymentMethod || 'BANK_TRANSFER').toUpperCase() : null,
                hasBalanceComponent ? (body.referenceNumber || null) : null,
                hasBalanceComponent ? (body.autoCreditWallet === false ? 0 : 1) : 0,
                remarks, id
            );
            await tx.$executeRawUnsafe(`DELETE FROM \`stock_requisition_items\` WHERE requisitionId = ?`, id);
            for (let i = 0; i < normalizedItems.length; i++) {
                const it = normalizedItems[i];
                await tx.$executeRawUnsafe(
                    `INSERT INTO \`stock_requisition_items\`
                     (requisitionId, lineOrder, inventoryItemId, itemName, itemCode, itemGroup, unit, unitSymbol, narration, inStockQty, requestedQty, requiredByAd, requiredByBs, urgency, createdAt)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                    id, i, it.inventoryItemId, it.itemName, it.itemCode, it.itemGroup,
                    it.unit, it.unitSymbol, it.narration, it.inStockQty, it.requestedQty,
                    it.requiredByAd, it.requiredByBs, it.urgency
                );
            }
        });

        res.json({ success: true, id, requisitionNo: existing.requisitionNo });
    } catch (err) {
        next(err);
    }
}

async function deleteRequisition(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const id = Number(req.params.id);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_requisitions\` WHERE id = ? AND ispId = ? LIMIT 1`,
            id,
            Number(req.ispId)
        );
        const existing = rows?.[0];
        if (!existing) return res.status(404).json({ error: 'Stock requisition not found' });
        if (!['Draft', 'Requested', 'Rejected'].includes(existing.status)) {
            return res.status(400).json({ error: `Cannot delete requisition in status ${existing.status}` });
        }
        await req.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`DELETE FROM \`stock_requisition_items\` WHERE requisitionId = ?`, id);
            await tx.$executeRawUnsafe(`DELETE FROM \`stock_requisitions\` WHERE id = ?`, id);
        });
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
}

async function actionRequisition(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const rawId = String(req.params.id || '');
        const { status, reason, autoCreditWallet = true } = req.body || {};

        if (!isAdminOrGlobalReviewer(req.user)) {
            return res.status(403).json({ error: 'Only Administrator or Global users can approve or reject requisitions' });
        }

        // Delegate legacy REQ-# items straight to branchRequest controller
        if (rawId.startsWith('legacy-')) {
            req.params.id = rawId.replace('legacy-', '');
            const { approveRejectRequest } = require('./branchRequest.controller');
            return approveRejectRequest(req, res, next);
        }

        const id = Number(rawId);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_requisitions\` WHERE id = ? AND ispId = ? LIMIT 1`,
            id,
            Number(req.ispId)
        );
        const requisition = rows?.[0];
        if (!requisition) return res.status(404).json({ error: 'Stock requisition not found' });
        if (!['Requested', 'Draft'].includes(requisition.status)) {
            return res.status(400).json({ error: `Requisition is already ${requisition.status}` });
        }

        const normalizedAction = String(status || '').trim().toUpperCase();
        if (normalizedAction === 'REJECTED') {
            await req.prisma.$executeRawUnsafe(
                `UPDATE \`stock_requisitions\` SET status = 'Rejected', rejectionReason = ?, approvedById = ?, approvedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`,
                reason || null, req.user.id, id
            );
            return res.json({ success: true, message: 'Requisition rejected' });
        }

        if (normalizedAction !== 'APPROVED') {
            return res.status(400).json({ error: 'Invalid action status (expected APPROVED or REJECTED)' });
        }

        if (['BALANCE_TOPUP', 'MIXED'].includes(requisition.requestType) && autoCreditWallet !== false) {
            const items = await req.prisma.$queryRawUnsafe(
                `SELECT requestedQty FROM \`stock_requisition_items\` WHERE requisitionId = ? AND (itemCode = 'BAL-TOPUP' OR itemGroup = 'Balance Top Up') ORDER BY id ASC LIMIT 1`,
                id
            );
            const amount = Number(items?.[0]?.requestedQty || 0);
            const targetBranchId = requisition.fromBranchId || requisition.fromOrgId;
            if (!amount || amount <= 0 || !targetBranchId) {
                if (requisition.requestType === 'BALANCE_TOPUP') {
                    return res.status(400).json({ error: 'Invalid balance top-up amount or requester branch' });
                }
            }
            if (amount > 0 && targetBranchId) {

            const { ensureWalletSchemaBeforeTx } = require('../utils/walletHelper');
            await ensureWalletSchemaBeforeTx(req.prisma);
            const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

            await req.prisma.$transaction(async (tx) => {
                const targetBranch = await tx.Branch.findUnique({
                    where: { id: Number(targetBranchId) },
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
                        Number(req.ispId), parentOrg.id, targetBranch.id, amount,
                        String(requisition.paymentMethod || 'CASH').toUpperCase(),
                        requisition.referenceNumber || requisition.requisitionNo,
                        reason || requisition.remarks || `Approved requisition ${requisition.requisitionNo}`,
                        parentBefore, parentAfter, targetBefore, targetAfter,
                        req.user?.id || null, performerName
                    );
                } else {
                    const ispRow = await tx.iSP.findUnique({
                        where: { id: Number(req.ispId) },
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
                    await tx.iSP.update({ where: { id: Number(req.ispId) }, data: { walletBalance: companyAfter } });
                    await tx.Branch.update({ where: { id: targetBranch.id }, data: { walletBalance: targetAfter } });
                    await tx.$executeRawUnsafe(
                        `INSERT INTO \`wallet_transactions\` (ispId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
                         VALUES (?, 'COMPANY_TO_ORG', 'COMPANY', NULL, 'ORGANIZATION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                        Number(req.ispId), targetBranch.id, amount,
                        String(requisition.paymentMethod || 'CASH').toUpperCase(),
                        requisition.referenceNumber || requisition.requisitionNo,
                        reason || requisition.remarks || `Approved requisition ${requisition.requisitionNo}`,
                        companyBefore, companyAfter, targetBefore, targetAfter,
                        req.user?.id || null, performerName
                    );
                }
            });
            }
        }

        await req.prisma.$executeRawUnsafe(
            `UPDATE \`stock_requisitions\` SET status = 'Approved', approvedById = ?, approvedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`,
            req.user.id, id
        );

        try {
            const wsManager = req.app.get('webSocketManager');
            if (requisition.requestedById) {
                await createSystemNotification(req.prisma, {
                    userId: requisition.requestedById,
                    ispId: Number(req.ispId),
                    branchId: requisition.fromBranchId || null,
                    type: 'success',
                    title: `Requisition Approved (${requisition.requisitionNo})`,
                    description: reason || `Your ${requisition.requestType === 'BALANCE_TOPUP' ? 'Balance Top Up' : 'Stock'} requisition has been approved.`,
                    link: '/inventory/requisitions',
                    wsManager
                }).catch(() => null);
            }
        } catch (_) {}

        res.json({ success: true, message: 'Requisition approved successfully' });
    } catch (err) {
        if (err && err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        next(err);
    }
}

async function listStockIssues(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { search = '', status = 'ALL', period = 'THIS_YEAR', direction = 'ALL', page, limit } = req.query;
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const isGlobal = isAdminOrGlobalReviewer(req.user) || canChooseFromEntity(req.user);
        const userBranchId = req.branchId || req.user?.branchId || null;

        let dateFilterSql = '';
        if (period === 'THIS_MONTH') {
            dateFilterSql = ` AND i.createdAt >= DATE_FORMAT(NOW(), '%Y-%m-01')`;
        } else if (period === 'THIS_YEAR') {
            dateFilterSql = ` AND i.createdAt >= DATE_SUB(NOW(), INTERVAL 365 DAY)`;
        }

        const rawIssues = await req.prisma.$queryRawUnsafe(
            `SELECT i.* FROM \`stock_issues\` i WHERE i.ispId = ?${dateFilterSql} ORDER BY i.createdAt DESC`,
            Number(req.ispId)
        );

        const issueIds = rawIssues.map(i => Number(i.id));
        const itemRows = issueIds.length
            ? await req.prisma.$queryRawUnsafe(
                `SELECT * FROM \`stock_issue_items\` WHERE issueId IN (${issueIds.map(() => '?').join(',')}) ORDER BY lineOrder ASC, id ASC`,
                ...issueIds
            )
            : [];

        const itemsByIssue = new Map();
        for (const it of itemRows) {
            const iid = Number(it.issueId);
            if (!itemsByIssue.has(iid)) itemsByIssue.set(iid, []);
            itemsByIssue.get(iid).push(it);
        }

        const userIds = Array.from(new Set(rawIssues.flatMap(i => [i.issuedById, i.receivedById].filter(Boolean))));
        const users = userIds.length
            ? await req.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } })
            : [];
        const userMap = new Map(users.map(u => [u.id, u.name || u.email]));

        let list = rawIssues
            .filter(i => {
                if (direction === 'RECEIVE' && i.status === 'Draft') return false;
                if (isGlobal || !userBranchId) return true;
                if (direction === 'RECEIVE') {
                    return Number(i.toBranchId) === Number(userBranchId) || Number(i.toOrgId) === Number(userBranchId);
                }
                return Number(i.fromBranchId) === Number(userBranchId)
                    || Number(i.fromOrgId) === Number(userBranchId)
                    || Number(i.toBranchId) === Number(userBranchId)
                    || Number(i.toOrgId) === Number(userBranchId)
                    || Number(i.issuedById) === Number(req.user?.id);
            })
            .map(i => {
                const items = itemsByIssue.get(Number(i.id)) || [];
                const totalQty = items.reduce((s, x) => s + Number(x.issueQty || 0), 0);
                return {
                    ...i,
                    id: Number(i.id),
                    companyInfo: isp,
                    from: buildFinTagLabel(i.fromEntityType, i.fromOrgId, i.fromBranchId, branchMap, isp?.companyName),
                    to: buildFinTagLabel(i.toEntityType, i.toOrgId, i.toBranchId, branchMap, isp?.companyName),
                    issuedByName: userMap.get(i.issuedById) || `User #${i.issuedById}`,
                    handledByName: i.handledByName || (i.handledById ? (userMap.get(i.handledById) || `User #${i.handledById}`) : null),
                    receivedByName: i.receivedByName || (i.receivedById ? (userMap.get(i.receivedById) || `User #${i.receivedById}`) : null),
                    totalQty,
                    items
                };
            });

        if (status && status !== 'ALL') {
            list = list.filter(i => String(i.status || '').toLowerCase() === String(status).toLowerCase());
        }
        if (search && String(search).trim()) {
            const q = String(search).trim().toLowerCase();
            list = list.filter(i => {
                const hay = [
                    i.issueNo,
                    i.requisitionNo,
                    i.status,
                    i.remarks,
                    i.receivedByName,
                    i.issuedByName,
                    ...(i.from?.tags || []),
                    ...(i.to?.tags || []),
                    ...(i.items || []).map(it => `${it.itemName} ${it.batchInfo || ''} ${it.itemCode || ''}`)
                ].filter(Boolean).join(' ').toLowerCase();
                return hay.includes(q);
            });
        }

        const total = list.length;
        if (page !== undefined || limit !== undefined) {
            const p = Math.max(1, parseInt(page, 10) || 1);
            const l = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
            const start = (p - 1) * l;
            return res.json({
                data: list.slice(start, start + l),
                pagination: { page: p, limit: l, total, totalPages: Math.max(1, Math.ceil(total / l)) }
            });
        }

        res.json({ data: list, pagination: { page: 1, limit: total || 50, total, totalPages: 1 } });
    } catch (err) {
        next(err);
    }
}

async function getStockIssueById(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const id = Number(req.params.id);
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_issues\` WHERE id = ? AND ispId = ? LIMIT 1`,
            id,
            Number(req.ispId)
        );
        const issue = rows?.[0];
        if (!issue) return res.status(404).json({ error: 'Stock issue not found' });

        const items = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_issue_items\` WHERE issueId = ? ORDER BY lineOrder ASC, id ASC`,
            id
        );
        const users = await req.prisma.user.findMany({
            where: { id: { in: [issue.issuedById, issue.receivedById].filter(Boolean) } },
            select: { id: true, name: true, email: true }
        });
        const userMap = new Map(users.map(u => [u.id, u.name || u.email]));

        res.json({
            ...issue,
            companyInfo: isp,
            from: buildFinTagLabel(issue.fromEntityType, issue.fromOrgId, issue.fromBranchId, branchMap, isp?.companyName),
            to: buildFinTagLabel(issue.toEntityType, issue.toOrgId, issue.toBranchId, branchMap, isp?.companyName),
            issuedByName: userMap.get(issue.issuedById) || `User #${issue.issuedById}`,
            receivedByName: issue.receivedByName || (issue.receivedById ? (userMap.get(issue.receivedById) || `User #${issue.receivedById}`) : null),
            items
        });
    } catch (err) {
        next(err);
    }
}

async function applyStockIssueTransitEffects(tx, ispId, userId, issueNo, requisitionId, fromSel, items) {
    // 1. Update requisition issued quantities & status if linked
    if (requisitionId) {
        for (const it of items) {
            if (it.requisitionItemId && it.issueQty > 0) {
                await tx.$executeRawUnsafe(
                    `UPDATE \`stock_requisition_items\` SET issuedQty = COALESCE(issuedQty, 0) + ? WHERE id = ? AND requisitionId = ?`,
                    it.issueQty, it.requisitionItemId, requisitionId
                );
            }
        }
        const reqItems = await tx.$queryRawUnsafe(
            `SELECT requestedQty, issuedQty FROM \`stock_requisition_items\` WHERE requisitionId = ? AND (itemCode IS NULL OR itemCode != 'BAL-TOPUP')`,
            requisitionId
        );
        if (reqItems.length > 0) {
            const allIssued = reqItems.every(r => Number(r.issuedQty || 0) >= Number(r.requestedQty || 0));
            const anyIssued = reqItems.some(r => Number(r.issuedQty || 0) > 0);
            const nextStatus = allIssued ? 'Issued' : (anyIssued ? 'Partially Issued' : 'Requested');
            await tx.$executeRawUnsafe(
                `UPDATE \`stock_requisitions\` SET status = ?, updatedAt = NOW(3) WHERE id = ?`,
                nextStatus, requisitionId
            );
        }
    }

    // 2. Deduct available stock cleanly from source inventory items + record audit log
    const sourceBranchId = fromSel.branchId || null;
    for (const it of items) {
        let remainingToDeduct = Number(it.issueQty || 0);
        if (remainingToDeduct <= 0) continue;

        const candidates = await tx.inventoryItem.findMany({
            where: {
                ispId: Number(ispId),
                customerId: null,
                status: { in: ['IN_STOCK', 'ASSIGNED_TO_BRANCH', 'RETURNED', 'REFURBISHED'] },
                ...(sourceBranchId ? { branchId: Number(sourceBranchId) } : { branchId: null }),
                OR: [
                    ...(it.inventoryItemId ? [{ id: Number(it.inventoryItemId) }] : []),
                    ...(it.itemCode ? [{ itemCode: String(it.itemCode) }] : []),
                    { name: String(it.itemName) }
                ]
            },
            orderBy: { availableQty: 'desc' }
        });

        for (const cand of candidates) {
            if (remainingToDeduct <= 0) break;
            const avail = Number(cand.availableQty ?? cand.qty ?? 0);
            if (avail <= 0) continue;
            const take = Math.min(avail, remainingToDeduct);
            const newAvail = Math.max(0, Math.round((avail - take) * 100) / 100);
            await tx.inventoryItem.update({
                where: { id: cand.id },
                data: { availableQty: Math.round(newAvail), updatedAt: new Date() }
            });
            await tx.inventoryLog.create({
                data: {
                    inventoryItemId: cand.id,
                    fromStatus: cand.status,
                    toStatus: cand.status,
                    fromEntityId: sourceBranchId,
                    entityType: sourceBranchId ? 'BRANCH' : null,
                    actionByUserId: Number(userId),
                    note: `Stock Issue ${issueNo}: dispatched ${take} ${it.unitSymbol || it.unit || 'unit'} (InTransit)`
                }
            });
            remainingToDeduct = Math.round((remainingToDeduct - take) * 100) / 100;
        }
    }
}

async function createStockIssue(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const { branchMap, isp } = await getBranchLookup(req.prisma, req.ispId);
        const { todayAd, todayBs, fiscalYear } = getTodayDateMeta();
        const body = req.body || {};
        const status = body.saveAsDraft ? 'Draft' : 'InTransit';
        const remarks = String(body.remarks || '').trim();
        if (!remarks && status !== 'Draft') {
            return res.status(400).json({ error: 'Remarks is required' });
        }

        const requisitionId = body.requisitionId ? Number(body.requisitionId) : null;
        let requisition = null;
        if (requisitionId) {
            const reqRows = await req.prisma.$queryRawUnsafe(
                `SELECT * FROM \`stock_requisitions\` WHERE id = ? AND ispId = ? LIMIT 1`,
                requisitionId,
                Number(req.ispId)
            );
            requisition = reqRows?.[0] || null;
            if (!requisition) return res.status(404).json({ error: 'Selected Stock Requisition not found' });
            if (requisition.requestType === 'BALANCE_TOPUP') {
                return res.status(400).json({ error: 'Balance Top Up requisitions are approved/credited directly, not issued as physical stock' });
            }
        }

        const fromSel = (body.fromBranchId || body.fromOrgId || body.fromEntityType)
            ? normalizeTargetSelection('from', body, branchMap, 'HEAD_OFFICE')
            : (requisition
                ? { entityType: requisition.toEntityType, orgId: requisition.toOrgId, branchId: requisition.toBranchId }
                : { entityType: 'HEAD_OFFICE', orgId: null, branchId: null });

        const toSel = (body.toBranchId || body.toOrgId || body.toEntityType)
            ? normalizeTargetSelection('to', body, branchMap, 'BRANCH')
            : (requisition
                ? { entityType: requisition.fromEntityType, orgId: requisition.fromOrgId, branchId: requisition.fromBranchId }
                : { entityType: 'BRANCH', orgId: null, branchId: null });

        if (!toSel.branchId && !toSel.orgId && status !== 'Draft') {
            return res.status(400).json({ error: 'Destination Organization / Branch (To) is required' });
        }

        const dateAd = String(body.dateAd || todayAd).slice(0, 10);
        const dateBs = String(body.dateBs || convertToNepaliDate(dateAd, 'YYYY-MM-DD') || todayBs).slice(0, 10);
        const rawItems = Array.isArray(body.items) ? body.items : [];
        const catalog = await buildCatalogItems(req.prisma, req.ispId, fromSel.branchId || null);
        const catById = new Map(catalog.map(c => [Number(c.inventoryItemId), c]));
        const catByName = new Map(catalog.map(c => [c.name.toLowerCase(), c]));

        const normalizedItems = [];
        for (const row of rawItems) {
            const name = String(row.itemName || '').trim();
            const issueQty = Number(row.issueQty ?? 0);
            if (!name && issueQty <= 0) continue;
            if (!name) return res.status(400).json({ error: 'Item name is required on each row' });
            if (issueQty <= 0 && status !== 'Draft') {
                return res.status(400).json({ error: `Issue Qty must be greater than 0 for "${name}"` });
            }
            const cat = (row.inventoryItemId && catById.get(Number(row.inventoryItemId))) || catByName.get(name.toLowerCase());
            normalizedItems.push({
                requisitionItemId: row.requisitionItemId ? Number(row.requisitionItemId) : null,
                inventoryItemId: cat?.inventoryItemId || (row.inventoryItemId ? Number(row.inventoryItemId) : null),
                itemName: cat?.name || name,
                itemCode: row.itemCode || cat?.itemCode || null,
                itemGroup: row.itemGroup || cat?.itemGroup || 'Inventory',
                batchInfo: row.batchInfo ? String(row.batchInfo).trim() : (cat?.itemCode || null),
                accountingBatchId: row.accountingBatchId ? Number(row.accountingBatchId) : null,
                unit: row.unit || cat?.unit || 'Pieces',
                unitSymbol: row.unitSymbol || cat?.unitSymbol || 'Pcs',
                onHandQty: Number(row.onHandQty ?? (fromSel.branchId ? cat?.sourceStockQty : cat?.totalStockQty) ?? 0),
                requestedQty: Number(row.requestedQty || 0),
                issueQty,
                unitPrice: Number(row.unitPrice ?? cat?.salesRate ?? 0)
            });
        }
        if (!normalizedItems.length) {
            return res.status(400).json({ error: 'Please include at least one item to issue' });
        }

        // Strictly validate batch-tracked lines (not already assigned to customer/another branch & issueQty <= batch stockQty)
        if (status !== 'Draft') {
            const batchTotals = new Map();
            for (const it of normalizedItems) {
                if (!it.accountingBatchId) continue;
                batchTotals.set(it.accountingBatchId, (batchTotals.get(it.accountingBatchId) || 0) + Number(it.issueQty || 0));
            }
            if (batchTotals.size > 0) {
                const batchIds = Array.from(batchTotals.keys());
                const dbBatches = await req.prisma.inventoryItemBatch.findMany({
                    where: { ispId: Number(req.ispId), accountingBatchId: { in: batchIds } }
                });
                const dbBatchMap = new Map(dbBatches.map(b => [Number(b.accountingBatchId), b]));
                const srcBranchId = fromSel.branchId ? Number(fromSel.branchId) : null;
                for (const [bId, totalReqQty] of batchTotals.entries()) {
                    const b = dbBatchMap.get(Number(bId));
                    if (!b) {
                        return res.status(400).json({ error: `Batch #${bId} was not found in inventory.` });
                    }
                    if (b.customerId || String(b.status || '').toUpperCase() === 'ASSIGNED_TO_CUSTOMER') {
                        return res.status(400).json({ error: `Batch ${b.batchNo || `#${bId}`} is already assigned to a customer and cannot be issued.` });
                    }
                    if (srcBranchId ? (b.branchId && Number(b.branchId) !== srcBranchId) : Boolean(b.branchId)) {
                        return res.status(400).json({ error: `Batch ${b.batchNo || `#${bId}`} is already assigned to a branch and cannot be issued from this source.` });
                    }
                    const avail = Number(b.stockQty ?? 0);
                    if (avail <= 0) {
                        return res.status(400).json({ error: `Batch ${b.batchNo || `#${bId}`} has 0 available stock.` });
                    }
                    if (totalReqQty > avail) {
                        return res.status(400).json({ error: `Issue Qty (${totalReqQty}) exceeds available stock (${avail}) for batch ${b.batchNo || `#${bId}`}.` });
                    }
                }
            }
        }

        const handledById = body.handledById ? Number(body.handledById) : null;
        let handledByName = body.handledByName ? String(body.handledByName).trim() : null;
        if (handledById && !handledByName) {
            const hUser = await req.prisma.user.findUnique({ where: { id: handledById }, select: { name: true, email: true } }).catch(() => null);
            handledByName = hUser?.name || hUser?.email || `User #${handledById}`;
        }

        const issueNo = body.issueNo
            ? String(body.issueNo).trim()
            : await generateNextDocNo(req.prisma, req.ispId, 'stock_issues', 'issueNo', 'STKISU', fiscalYear);

        const createdId = await req.prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
                `INSERT INTO \`stock_issues\`
                 (ispId, issueNo, requisitionId, requisitionNo, dateAd, dateBs, fromEntityType, fromOrgId, fromBranchId, toEntityType, toOrgId, toBranchId, status, remarks, issuedById, handledById, handledByName, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
                Number(req.ispId), issueNo, requisition?.id || null, requisition?.requisitionNo || null,
                dateAd, dateBs, fromSel.entityType, fromSel.orgId, fromSel.branchId,
                toSel.entityType, toSel.orgId, toSel.branchId, status, remarks, Number(req.user.id),
                handledById, handledByName
            );
            const idRes = await tx.$queryRawUnsafe(`SELECT LAST_INSERT_ID() AS id`);
            const issueId = Number(idRes?.[0]?.id || 0);

            for (let i = 0; i < normalizedItems.length; i++) {
                const it = normalizedItems[i];
                await tx.$executeRawUnsafe(
                    `INSERT INTO \`stock_issue_items\`
                     (issueId, requisitionItemId, lineOrder, inventoryItemId, itemName, itemCode, itemGroup, batchInfo, accountingBatchId, unit, unitSymbol, onHandQty, requestedQty, issueQty, receiveStatus, unitPrice, createdAt)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, NOW(3))`,
                    issueId, it.requisitionItemId, i, it.inventoryItemId, it.itemName, it.itemCode, it.itemGroup,
                    it.batchInfo, it.accountingBatchId, it.unit, it.unitSymbol, it.onHandQty, it.requestedQty, it.issueQty, it.unitPrice
                );
            }

            if (status === 'InTransit') {
                await applyStockIssueTransitEffects(tx, req.ispId, req.user.id, issueNo, requisition?.id || null, fromSel, normalizedItems);
            }

            return issueId;
        });

        if (status === 'InTransit') {
            try {
                const wsManager = req.app.get('webSocketManager');
                const destBranchId = toSel.branchId || toSel.orgId;
                const ispUsers = await req.prisma.user.findMany({
                    where: { ispId: Number(req.ispId), isDeleted: false },
                    select: { id: true, branchId: true }
                });
                const toMeta = buildFinTagLabel(toSel.entityType, toSel.orgId, toSel.branchId, branchMap, isp?.companyName);
                const recipients = ispUsers.filter(u => u.id !== req.user.id && destBranchId && Number(u.branchId) === Number(destBranchId));
                await Promise.all(recipients.map(u =>
                    createSystemNotification(req.prisma, {
                        userId: u.id,
                        ispId: Number(req.ispId),
                        branchId: destBranchId,
                        type: 'info',
                        title: `Incoming Stock Issue ${issueNo}`,
                        description: `${normalizedItems.length} item(s) dispatched to ${toMeta.tags.join(' / ')} — confirm receipt once delivered.`,
                        link: '/inventory/stock-receive',
                        wsManager
                    }).catch(() => null)
                ));
            } catch (_) {}
        }

        res.status(201).json({ success: true, id: createdId, issueNo, status });
    } catch (err) {
        next(err);
    }
}

async function receiveStockIssue(req, res, next) {
    try {
        await ensureFinanceSchemaOnce(req.prisma);
        const id = Number(req.params.id);
        const rows = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_issues\` WHERE id = ? AND ispId = ? LIMIT 1`,
            id,
            Number(req.ispId)
        );
        const issue = rows?.[0];
        if (!issue) return res.status(404).json({ error: 'Stock issue record not found' });
        if (issue.status === 'Received') {
            return res.status(400).json({ error: 'This stock issue has already been received' });
        }
        if (issue.status === 'Cancelled') {
            return res.status(400).json({ error: 'Cannot receive a cancelled stock issue' });
        }

        const issueItems = await req.prisma.$queryRawUnsafe(
            `SELECT * FROM \`stock_issue_items\` WHERE issueId = ? ORDER BY lineOrder ASC, id ASC`,
            id
        );
        const rawItemInputs = Array.isArray(req.body?.items) ? req.body.items : [];
        const hasSelectiveItems = rawItemInputs.length > 0;
        const inputById = new Map(rawItemInputs.map(x => [Number(x.id), x]));

        const receivedById = req.body?.receivedById ? Number(req.body.receivedById) : Number(req.user.id);
        let receiverName = req.body?.receivedByName ? String(req.body.receivedByName).trim() : '';
        if (!receiverName && receivedById && receivedById !== Number(req.user.id)) {
            const rUser = await req.prisma.user.findUnique({ where: { id: receivedById }, select: { name: true, email: true } }).catch(() => null);
            receiverName = rUser?.name || rUser?.email || `User #${receivedById}`;
        }
        if (!receiverName) {
            receiverName = req.user?.name || req.user?.email || `User #${req.user.id}`;
        }
        const receiveRemarks = req.body?.receiveRemarks ? String(req.body.receiveRemarks).trim() : null;
        const destBranchId = issue.toBranchId || issue.toOrgId || null;

        let finalIssueStatus = 'Received';

        await req.prisma.$transaction(async (tx) => {
            let allFullyReceived = true;
            let anyReceivedThisCall = false;

            for (const it of issueItems) {
                const alreadyReceived = Number(it.receivedQty || 0);
                const issuedQty = Number(it.issueQty || 0);
                const remainingQty = Math.max(0, issuedQty - alreadyReceived);

                const itemInput = inputById.get(Number(it.id));
                const isSelected = hasSelectiveItems
                    ? (itemInput ? itemInput.selected !== false : false)
                    : true;

                let receiveNow = 0;
                if (isSelected && remainingQty > 0) {
                    const requestedNow = itemInput && itemInput.receivedQty !== undefined && !isNaN(Number(itemInput.receivedQty))
                        ? Math.max(0, Number(itemInput.receivedQty))
                        : remainingQty;
                    receiveNow = Math.min(remainingQty, requestedNow);
                }

                const newCumulativeReceived = alreadyReceived + receiveNow;
                const itemStatus = newCumulativeReceived >= issuedQty
                    ? 'Received'
                    : (newCumulativeReceived > 0 ? 'Partially Received' : 'Pending');

                if (newCumulativeReceived < issuedQty) {
                    allFullyReceived = false;
                }

                if (receiveNow > 0) {
                    anyReceivedThisCall = true;
                    await tx.$executeRawUnsafe(
                        `UPDATE \`stock_issue_items\` SET receivedQty = ?, receiveStatus = ? WHERE id = ?`,
                        newCumulativeReceived, itemStatus, it.id
                    );

                    if (it.requisitionItemId) {
                        await tx.$executeRawUnsafe(
                            `UPDATE \`stock_requisition_items\` SET receivedQty = COALESCE(receivedQty, 0) + ? WHERE id = ?`,
                            receiveNow, it.requisitionItemId
                        );
                    }

                    // If specific batch was issued, assign that batch to destination branch / receiver
                    if (it.accountingBatchId && destBranchId) {
                        await tx.inventoryItemBatch.updateMany({
                            where: { ispId: Number(req.ispId), accountingBatchId: Number(it.accountingBatchId), customerId: null },
                            data: { branchId: Number(destBranchId), status: 'ASSIGNED_TO_BRANCH' }
                        }).catch(() => {});
                    }

                    // Credit destination branch stock cleanly for newly received delta
                    if (destBranchId) {
                        const addInt = Math.max(1, Math.round(receiveNow));
                        const existingBranchStock = await tx.inventoryItem.findFirst({
                            where: {
                                ispId: Number(req.ispId),
                                branchId: Number(destBranchId),
                                customerId: null,
                                serialNumber: null,
                                OR: [
                                    ...(it.itemCode ? [{ itemCode: String(it.itemCode) }] : []),
                                    { name: String(it.itemName) }
                                ]
                            }
                        });

                        if (existingBranchStock) {
                            const nextQty = Number(existingBranchStock.qty || 0) + addInt;
                            const nextAvail = Number(existingBranchStock.availableQty || 0) + addInt;
                            await tx.inventoryItem.update({
                                where: { id: existingBranchStock.id },
                                data: {
                                    qty: nextQty,
                                    availableQty: nextAvail,
                                    status: 'ASSIGNED_TO_BRANCH',
                                    ...(it.unit ? { unit: it.unit } : {}),
                                    ...(it.unitSymbol ? { unitSymbol: it.unitSymbol } : {}),
                                    updatedAt: new Date()
                                }
                            });
                            await tx.inventoryLog.create({
                                data: {
                                    inventoryItemId: existingBranchStock.id,
                                    fromStatus: existingBranchStock.status,
                                    toStatus: 'ASSIGNED_TO_BRANCH',
                                    fromEntityId: issue.fromBranchId || null,
                                    toEntityId: Number(destBranchId),
                                    entityType: 'BRANCH',
                                    actionByUserId: Number(receivedById),
                                    note: `Received ${receiveNow} ${it.unitSymbol || it.unit || 'unit'} via ${issue.issueNo}${it.batchInfo ? ` (Batch: ${it.batchInfo})` : ''}`
                                }
                            });
                        } else {
                            const template = it.inventoryItemId
                                ? await tx.inventoryItem.findUnique({ where: { id: Number(it.inventoryItemId) } })
                                : null;
                            const createdItem = await tx.inventoryItem.create({
                                data: {
                                    name: it.itemName,
                                    type: template?.type || 'OTHER',
                                    status: 'ASSIGNED_TO_BRANCH',
                                    condition: 'Good',
                                    ispId: Number(req.ispId),
                                    branchId: Number(destBranchId),
                                    qty: addInt,
                                    availableQty: addInt,
                                    itemGroup: it.itemGroup || template?.itemGroup || null,
                                    itemCode: it.itemCode || template?.itemCode || null,
                                    unit: it.unit || template?.unit || null,
                                    unitSymbol: it.unitSymbol || template?.unitSymbol || null,
                                    salesRate: Number(it.unitPrice || template?.salesRate || 0) || null,
                                    purchaseRate: template?.purchaseRate ?? null,
                                    updatedAt: new Date()
                                }
                            });
                            await tx.inventoryLog.create({
                                data: {
                                    inventoryItemId: createdItem.id,
                                    toStatus: 'ASSIGNED_TO_BRANCH',
                                    fromEntityId: issue.fromBranchId || null,
                                    toEntityId: Number(destBranchId),
                                    entityType: 'BRANCH',
                                    actionByUserId: Number(receivedById),
                                    note: `Received ${receiveNow} ${it.unitSymbol || it.unit || 'unit'} via ${issue.issueNo}${it.batchInfo ? ` (Batch: ${it.batchInfo})` : ''}`
                                }
                            });
                        }
                    }
                }
            }

            if (!anyReceivedThisCall) {
                throw Object.assign(new Error('Please select at least one pending item with Receive Qty > 0 to approve.'), { statusCode: 400 });
            }

            finalIssueStatus = allFullyReceived ? 'Received' : 'Partially Received';
            await tx.$executeRawUnsafe(
                `UPDATE \`stock_issues\`
                 SET status = ?, receivedById = ?, receivedByName = ?, receivedAt = NOW(3), receiveRemarks = ?, updatedAt = NOW(3)
                 WHERE id = ?`,
                finalIssueStatus, receivedById, receiverName, receiveRemarks, id
            );

            if (issue.requisitionId) {
                const reqItems = await tx.$queryRawUnsafe(
                    `SELECT requestedQty, receivedQty FROM \`stock_requisition_items\` WHERE requisitionId = ? AND (itemCode IS NULL OR itemCode != 'BAL-TOPUP')`,
                    issue.requisitionId
                );
                if (reqItems.length > 0 && reqItems.every(r => Number(r.receivedQty || 0) >= Number(r.requestedQty || 0))) {
                    await tx.$executeRawUnsafe(
                        `UPDATE \`stock_requisitions\` SET status = 'Received', updatedAt = NOW(3) WHERE id = ?`,
                        issue.requisitionId
                    );
                }
            }
        });

        res.json({
            success: true,
            status: finalIssueStatus,
            message: finalIssueStatus === 'Received'
                ? `Stock issue ${issue.issueNo} fully received by ${receiverName}`
                : `Selected items on ${issue.issueNo} approved as Partially Received by ${receiverName}`,
            receivedByName: receiverName
        });
    } catch (err) {
        next(err);
    }
}

async function resolveBatchesForIssue(req, res, next) {
    try {
        const ispId = Number(req.ispId);
        const { query, rows, sourceBranchId } = req.body || {};
        const srcBranchId = sourceBranchId && !isNaN(Number(sourceBranchId)) ? Number(sourceBranchId) : null;

        const validateBatchEligibility = async (batch, requestedQty = 1) => {
            if (!batch) return { ok: false, reason: 'Batch not found in inventory' };
            if (batch.customerId || String(batch.status || '').toUpperCase() === 'ASSIGNED_TO_CUSTOMER') {
                const cust = batch.customerId
                    ? await req.prisma.customer.findUnique({ where: { id: Number(batch.customerId) }, select: { customerUniqueId: true } }).catch(() => null)
                    : null;
                return { ok: false, reason: `Already assigned to customer ${cust?.customerUniqueId || `#${batch.customerId}`}` };
            }
            if (srcBranchId) {
                if (batch.branchId && Number(batch.branchId) !== srcBranchId) {
                    const br = await req.prisma.Branch.findUnique({ where: { id: Number(batch.branchId) }, select: { name: true } }).catch(() => null);
                    return { ok: false, reason: `Already assigned to branch ${br?.name || `#${batch.branchId}`}` };
                }
            } else if (batch.branchId) {
                const br = await req.prisma.Branch.findUnique({ where: { id: Number(batch.branchId) }, select: { name: true } }).catch(() => null);
                return { ok: false, reason: `Already assigned to branch ${br?.name || `#${batch.branchId}`}` };
            }
            const avail = Number(batch.stockQty ?? 0);
            if (avail <= 0) {
                return { ok: false, reason: 'No available stock (0 remaining in this batch)' };
            }
            if (requestedQty > avail) {
                return { ok: false, reason: `Requested qty (${requestedQty}) exceeds batch available qty (${avail})` };
            }
            return { ok: true, availableQty: avail };
        };

        const lookupSingle = async (rawCode) => {
            const code = String(rawCode || '').trim();
            if (!code) return null;
            const norm = code.replace(/[^a-zA-Z0-9]/g, '');
            const num = /^\d+$/.test(code) ? Number(code) : null;
            const orConds = [
                { batchNo: { contains: code } },
                { serialNumber: { contains: code } },
                { ponSerialNumber: { contains: code } }
            ];
            if (norm && norm !== code) {
                orConds.push(
                    { batchNo: { contains: norm } },
                    { serialNumber: { contains: norm } },
                    { ponSerialNumber: { contains: norm } }
                );
            }
            if (num && Number.isInteger(num)) {
                orConds.push({ accountingBatchId: num });
            }
            const batch = await req.prisma.inventoryItemBatch.findFirst({
                where: { ispId, OR: orConds },
                orderBy: [{ accountingBatchId: 'asc' }]
            });
            if (!batch) return null;

            const parent = batch.inventoryItemId
                ? await req.prisma.InventoryItem.findUnique({ where: { id: batch.inventoryItemId } })
                : (batch.accountingItemId
                    ? await req.prisma.InventoryItem.findFirst({ where: { ispId, accountingItemId: String(batch.accountingItemId) } })
                    : null);

            return {
                batch,
                data: {
                    accountingBatchId: batch.accountingBatchId,
                    batchNo: batch.batchNo || String(batch.accountingBatchId),
                    serialNumber: batch.serialNumber || null,
                    ponSerialNumber: batch.ponSerialNumber || null,
                    stockQty: Number(batch.stockQty ?? 0),
                    inventoryItemId: parent?.id || batch.inventoryItemId || null,
                    itemName: parent?.name || batch.itemName || `Item #${batch.accountingItemId}`,
                    itemCode: parent?.itemCode || null,
                    itemGroup: parent?.itemGroup || 'Inventory',
                    unit: parent?.unit || 'Pieces',
                    unitSymbol: parent?.unitSymbol || parent?.unit || 'Pcs',
                    onHandQty: Number(batch.stockQty ?? 0),
                    unitPrice: Number(parent?.salesRate ?? parent?.purchaseRate ?? 0)
                }
            };
        };

        if (Array.isArray(rows)) {
            const matched = [];
            const rejected = [];
            const unmatched = [];
            const usedQtyByBatchId = new Map();

            for (const r of rows) {
                const bn = String(r.batchNumber ?? r.BatchNumber ?? r.batchNo ?? r.batch ?? '').trim();
                const qty = Number(r.qty ?? r.Qty ?? 1);
                if (!bn) continue;
                if (!Number.isFinite(qty) || qty <= 0) {
                    rejected.push({ batchNumber: bn, qty, reason: 'Quantity must be greater than 0' });
                    continue;
                }
                const found = await lookupSingle(bn);
                if (!found) {
                    unmatched.push({ batchNumber: bn, qty, reason: 'Batch number not found in inventory' });
                    continue;
                }
                const prevUsed = usedQtyByBatchId.get(found.batch.accountingBatchId) || 0;
                const check = await validateBatchEligibility(found.batch, prevUsed + qty);
                if (!check.ok) {
                    rejected.push({ batchNumber: bn, qty, itemName: found.data.itemName, reason: check.reason });
                    continue;
                }
                usedQtyByBatchId.set(found.batch.accountingBatchId, prevUsed + qty);
                matched.push({ ...found.data, inputBatchNumber: bn, issueQty: qty });
            }
            return res.json({ success: true, matched, rejected, unmatched });
        }

        const q = String(query || '').trim();
        if (!q) return res.json({ success: true, matches: [], rejected: [] });
        const found = await lookupSingle(q);
        if (!found) {
            return res.json({ success: true, matches: [], rejected: [{ batchNumber: q, reason: 'Batch not found in inventory' }] });
        }
        const check = await validateBatchEligibility(found.batch, 1);
        if (!check.ok) {
            return res.json({ success: true, matches: [], rejected: [{ batchNumber: found.data.batchNo, itemName: found.data.itemName, reason: check.reason }] });
        }
        return res.json({ success: true, matches: [found.data], rejected: [] });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    getStockFlowContext,
    listRequisitions,
    getRequisitionById,
    createRequisition,
    updateRequisition,
    deleteRequisition,
    actionRequisition,
    listStockIssues,
    getStockIssueById,
    createStockIssue,
    receiveStockIssue,
    resolveBatchesForIssue
};

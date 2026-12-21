const { getBranchFilter, getBranchCustomerFilter } = require('../utils/branchHelper');
const { RadiusClient } = require('../services/radiusClient');

function numeric(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function isActiveRadiusSession(session) {
    return !session?.acctstoptime || session.acctstoptime === '0000-00-00 00:00:00';
}

function getSessionTimestamp(session) {
    const raw = session?.acctstarttime || session?.createdAt || session?.updatedAt;
    const date = raw ? new Date(raw) : new Date();
    return Number.isNaN(date.getTime()) ? new Date() : date;
}

function sessionTrafficMbps(session) {
    const inputOctets = numeric(session?.acctinputoctets || session?.inputOctets || session?.downloadBytes);
    const outputOctets = numeric(session?.acctoutputoctets || session?.outputOctets || session?.uploadBytes);
    const duration = Math.max(numeric(session?.acctsessiontime || session?.sessionTime || session?.durationSeconds), 1);

    return {
        download: Number(((inputOctets * 8) / duration / 1000000).toFixed(2)),
        upload: Number(((outputOctets * 8) / duration / 1000000).toFixed(2))
    };
}

async function getDashboardSummary(req, res, next) {
    try {
        const ispId = req.ispId;
        const branchFilter = await getBranchFilter(req);
        const now = new Date();
        const nextWeek = new Date(now);
        nextWeek.setDate(nextWeek.getDate() + 7);
        const nextMonth = new Date(now);
        nextMonth.setMonth(nextMonth.getMonth() + 1);

        const customerWhere = { ispId, isDeleted: false, ...(await getBranchCustomerFilter(req) || {}) };
        const [totalCustomers, activeCustomers, totalLeads, openTickets, pendingInvoices, paidRevenue, expiringThisWeek, expiringThisMonth, expiredUsers] = await Promise.all([
            req.prisma.customer.count({ where: customerWhere }),
            req.prisma.customer.count({ where: { ...customerWhere, status: 'active' } }),
            req.prisma.lead.count({ where: { ispId, isDeleted: false, ...(branchFilter || {}) } }),
            req.prisma.ticket.count({ where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] }, ...(branchFilter || {}) } }),
            req.prisma.customerOrderManagement.count({ where: { isDeleted: false, isPaid: false, customer: customerWhere } }),
            req.prisma.customerOrderManagement.aggregate({ where: { isDeleted: false, isPaid: true, customer: customerWhere }, _sum: { totalAmount: true } }),
            req.prisma.customerSubscription.count({ where: { isActive: true, planEnd: { gte: now, lte: nextWeek }, customer: customerWhere } }),
            req.prisma.customerSubscription.count({ where: { isActive: true, planEnd: { gte: now, lte: nextMonth }, customer: customerWhere } }),
            req.prisma.customerSubscription.count({ where: { isActive: true, planEnd: { lt: now }, customer: customerWhere } })
        ]);

        res.json({
            success: true,
            data: {
                totalCustomers,
                activeCustomers,
                inactiveCustomers: Math.max(totalCustomers - activeCustomers, 0),
                totalLeads,
                openTickets,
                pendingInvoices,
                totalRevenue: paidRevenue?._sum?.totalAmount || 0,
                expiringThisWeek,
                expiringThisMonth,
                expiredUsers
            }
        });
    } catch (err) {
        next(err);
    }
}

async function getRevenueOverview(req, res, next) {
    try {
        const ispId = req.ispId;
        const branchFilter = await getBranchFilter(req);
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth() - 5, 1);
        const customerWhere = { ispId, isDeleted: false, ...(branchFilter || {}) };

        const orders = await req.prisma.customerOrderManagement.findMany({
            where: {
                isDeleted: false,
                isPaid: true,
                orderDate: { gte: start },
                customer: customerWhere
            },
            select: { totalAmount: true, orderDate: true }
        });

        const formatter = new Intl.DateTimeFormat('en-US', { month: 'short' });
        const buckets = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            buckets.push({
                key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
                month: formatter.format(d),
                revenue: 0
            });
        }
        const byKey = new Map(buckets.map(bucket => [bucket.key, bucket]));

        orders.forEach(order => {
            const d = new Date(order.orderDate);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            const bucket = byKey.get(key);
            if (bucket) bucket.revenue += numeric(order.totalAmount);
        });

        res.json({ success: true, data: buckets.map(({ key, ...bucket }) => bucket) });
    } catch (err) {
        next(err);
    }
}

async function getTrafficOverview(req, res, next) {
    try {
        const range = String(req.query.range || '1h');
        const radius = await RadiusClient.create(req.ispId);
        const sessions = await radius.getActiveSessions();
        const active = Array.isArray(sessions) ? sessions.filter(isActiveRadiusSession) : [];
        const pointCount = range === '24h' ? 24 : range === '7d' ? 7 : 60;
        const now = new Date();
        const labels = [];
        const download = Array(pointCount).fill(0);
        const upload = Array(pointCount).fill(0);

        for (let i = pointCount - 1; i >= 0; i--) {
            const d = new Date(now);
            if (range === '24h') {
                d.setHours(now.getHours() - i, 0, 0, 0);
                labels.push(`${String(d.getHours()).padStart(2, '0')}:00`);
            } else if (range === '7d') {
                d.setDate(now.getDate() - i);
                labels.push(d.toLocaleDateString('en-US', { weekday: 'short' }));
            } else {
                d.setMinutes(now.getMinutes() - i, 0, 0);
                labels.push(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
            }
        }

        active.forEach(session => {
            const started = getSessionTimestamp(session);
            let index = pointCount - 1;
            if (range === '24h') {
                const diffHours = Math.floor((now - started) / 3600000);
                index = pointCount - 1 - Math.min(Math.max(diffHours, 0), pointCount - 1);
            } else if (range === '7d') {
                const diffDays = Math.floor((now - started) / 86400000);
                index = pointCount - 1 - Math.min(Math.max(diffDays, 0), pointCount - 1);
            } else {
                const diffMinutes = Math.floor((now - started) / 60000);
                index = pointCount - 1 - Math.min(Math.max(diffMinutes, 0), pointCount - 1);
            }

            const traffic = sessionTrafficMbps(session);
            download[index] += traffic.download;
            upload[index] += traffic.upload;
        });

        res.json({
            success: true,
            data: {
                source: 'radius',
                labels,
                download: download.map(value => Number(value.toFixed(2))),
                upload: upload.map(value => Number(value.toFixed(2))),
                sessions: active.length
            }
        });
    } catch (err) {
        res.json({
            success: true,
            data: {
                source: 'unavailable',
                labels: [],
                download: [],
                upload: [],
                sessions: 0,
                message: err.message || 'Radius traffic data unavailable'
            }
        });
    }
}

async function getSystemAlerts(req, res, next) {
    try {
        const ispId = req.ispId;
        const branchFilter = await getBranchFilter(req);
        const [tickets, services, offlineOlts, lowInventory] = await Promise.all([
            req.prisma.ticket.findMany({
                where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] }, priority: { in: ['HIGH', 'CRITICAL'] }, ...(branchFilter || {}) },
                select: { id: true, ticketNumber: true, title: true, priority: true, status: true, createdAt: true },
                orderBy: { createdAt: 'desc' },
                take: 10
            }),
            req.prisma.iSPService.findMany({
                where: { ispId, isDeleted: false, OR: [{ isEnabled: false }, { isActive: false }] },
                include: { service: { select: { name: true, code: true } } },
                orderBy: { updatedAt: 'desc' },
                take: 10
            }),
            req.prisma.oLT.findMany({
                where: { ispId, isDeleted: false, status: { not: 'online' }, ...(branchFilter || {}) },
                select: { id: true, name: true, status: true, updatedAt: true },
                orderBy: { updatedAt: 'desc' },
                take: 10
            }),
            req.prisma.inventoryItem.findMany({
                where: { ispId, availableQty: { lte: 0 } },
                select: { id: true, name: true, serialNumber: true, updatedAt: true },
                orderBy: { updatedAt: 'desc' },
                take: 10
            }).catch(() => [])
        ]);

        const alerts = [
            ...tickets.map(ticket => ({
                id: `ticket-${ticket.id}`,
                title: `Ticket ${ticket.ticketNumber}`,
                description: ticket.title,
                timestamp: ticket.createdAt,
                severity: ticket.priority === 'CRITICAL' ? 'critical' : 'warning',
                status: 'active',
                source: 'ticket'
            })),
            ...services.map(service => ({
                id: `service-${service.id}`,
                title: `${service.service?.name || service.service?.code || 'Service'} disabled`,
                description: 'Service is configured but not active/enabled.',
                timestamp: service.updatedAt,
                severity: 'warning',
                status: service.isEnabled ? 'acknowledged' : 'active',
                source: 'service'
            })),
            ...offlineOlts.map(olt => ({
                id: `olt-${olt.id}`,
                title: `${olt.name} is ${olt.status}`,
                description: 'OLT is not reporting online status.',
                timestamp: olt.updatedAt,
                severity: 'critical',
                status: 'active',
                source: 'olt'
            })),
            ...lowInventory.map(item => ({
                id: `inventory-${item.id}`,
                title: `${item.name || item.serialNumber || 'Inventory item'} unavailable`,
                description: 'Available quantity is zero.',
                timestamp: item.updatedAt,
                severity: 'info',
                status: 'active',
                source: 'inventory'
            }))
        ].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        res.json({ success: true, data: alerts.slice(0, 25) });
    } catch (err) {
        next(err);
    }
}

/**
 * Get recent activity across multiple modules (Leads, Tickets, etc.)
 */
async function getRecentActivity(req, res, next) {
    try {
        const ispId = req.ispId;
        const branchFilter = await getBranchFilter(req);
        
        // Fetch recent Leads
        const recentLeads = await req.prisma.lead.findMany({
            where: {
                ispId,
                isDeleted: false,
                ...(branchFilter || {})
            },
            select: {
                id: true,
                firstName: true,
                lastName: true,
                status: true,
                createdAt: true
            },
            orderBy: { createdAt: 'desc' },
            take: 5
        });

        // Fetch recent Tickets
        const recentTickets = await req.prisma.ticket.findMany({
            where: {
                ispId,
                isDeleted: false,
                ...(branchFilter || {})
            },
            select: {
                id: true,
                title: true,
                ticketNumber: true,
                status: true,
                createdAt: true,
                priority: true
            },
            orderBy: { createdAt: 'desc' },
            take: 5
        });

        // Format activities
        const activities = [
            ...recentLeads.map(lead => ({
                id: `lead-${lead.id}`,
                title: 'New Lead',
                description: `${lead.firstName} ${lead.lastName} (Status: ${lead.status})`,
                timestamp: lead.createdAt,
                status: 'info',
                type: 'lead'
            })),
            ...recentTickets.map(ticket => ({
                id: `ticket-${ticket.id}`,
                title: `Ticket: ${ticket.ticketNumber}`,
                description: ticket.title,
                timestamp: ticket.createdAt,
                status: ticket.priority === 'HIGH' || ticket.priority === 'CRITICAL' ? 'warning' : 'success',
                type: 'ticket'
            }))
        ];

        // Sort by timestamp descending
        activities.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        return res.json({
            success: true,
            data: activities.slice(0, 10)
        });
    } catch (err) {
        console.error('getRecentActivity error:', err);
        return next(err);
    }
}

function parseDateRange(fromParam, toParam) {
    const now = new Date();
    const start = fromParam ? new Date(fromParam) : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const end = toParam ? new Date(toParam) : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    if (Number.isNaN(start.getTime())) start.setTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime());
    if (Number.isNaN(end.getTime())) end.setTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime());
    if (toParam && String(toParam).length <= 10) {
        end.setHours(23, 59, 59, 999);
    }
    return { start, end };
}

function formatDayKey(date) {
    const d = new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

const DASHBOARD_CACHE = new Map();
const RADIUS_SESSION_CACHE = new Map();
const DASHBOARD_CACHE_TTL_MS = 60 * 1000;

function getCachedValue(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        map.delete(key);
        return null;
    }
    return entry.value;
}

function setCachedValue(map, key, value, ttlMs = DASHBOARD_CACHE_TTL_MS) {
    map.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
}

const RADIUS_FETCH_TIMEOUT = Symbol('RADIUS_FETCH_TIMEOUT');

async function getActiveRadiusUsernameSet(ispId, forceRefresh = false) {
    const cacheKey = `radius:${ispId}`;
    const staleEntry = RADIUS_SESSION_CACHE.get(cacheKey);
    if (!forceRefresh && staleEntry && Date.now() <= staleEntry.expiresAt) {
        return staleEntry.value;
    }
    const activeUsernames = new Set();
    let sessions = [];
    try {
        const radius = await RadiusClient.create(ispId);
        if (radius) {
            const raw = await Promise.race([
                radius.getActiveSessions().catch(() => RADIUS_FETCH_TIMEOUT),
                new Promise((resolve) => setTimeout(() => resolve(RADIUS_FETCH_TIMEOUT), 10000))
            ]);
            if (raw === RADIUS_FETCH_TIMEOUT || !Array.isArray(raw)) {
                if (staleEntry?.value) {
                    return staleEntry.value;
                }
                return { activeUsernames, sessions };
            }
            sessions = raw.filter(isActiveRadiusSession);
            for (const s of sessions) {
                const uname = String(s?.username || s?.UserName || '').trim().toLowerCase();
                if (uname) activeUsernames.add(uname);
            }
            return setCachedValue(RADIUS_SESSION_CACHE, cacheKey, { activeUsernames, sessions });
        }
    } catch (_) {
        if (staleEntry?.value) {
            return staleEntry.value;
        }
    }
    return staleEntry?.value || { activeUsernames, sessions };
}

async function getOperationsDashboard(req, res, next) {
    try {
        const ispId = req.ispId;
        const forceRefresh = req.query.refresh === 'true';
        const branchScopeKey = `${req.user?.role || ''}:${req.branchId || req.selectedBranchId || req.user?.branchId || 'all'}`;
        const cacheKey = `ops:${ispId}:${branchScopeKey}:${req.query.from || ''}:${req.query.to || ''}`;
        if (!forceRefresh) {
            const cached = getCachedValue(DASHBOARD_CACHE, cacheKey);
            if (cached) return res.json({ success: true, cached: true, data: cached });
        }
        const branchFilter = await getBranchFilter(req);
        const { start, end } = parseDateRange(req.query.from, req.query.to);
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        const tomorrowStart = new Date(todayStart);
        tomorrowStart.setDate(tomorrowStart.getDate() + 1);
        const tomorrowEnd = new Date(todayEnd);
        tomorrowEnd.setDate(tomorrowEnd.getDate() + 1);
        const soonEnd = new Date(todayEnd);
        soonEnd.setDate(soonEnd.getDate() + 3);
        const sevenDaysAgo = new Date(todayStart);
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

        const customerWhere = { ispId, isDeleted: false, ...(await getBranchCustomerFilter(req) || {}) };

        const [branches, customers, ordersInRange, paymentMethods, openTickets, radiusInfo] = await Promise.all([
            req.prisma.branch.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, code: true, parentId: true }
            }),
            req.prisma.customer.findMany({
                where: customerWhere,
                select: {
                    id: true,
                    status: true,
                    isFree: true,
                    branchId: true,
                    subBranchId: true,
                    createdAt: true,
                    connectionUsers: { where: { isDeleted: false }, select: { username: true } },
                    customerSubscriptions: {
                        where: { isActive: true },
                        take: 1,
                        orderBy: { createdAt: 'desc' },
                        select: { planStart: true, planEnd: true, createdAt: true }
                    }
                }
            }),
            req.prisma.customerOrderManagement.findMany({
                where: {
                    isDeleted: false,
                    isPaid: true,
                    orderDate: { gte: start, lte: end },
                    customer: customerWhere
                },
                select: {
                    id: true,
                    totalAmount: true,
                    orderDate: true,
                    paymentMethodId: true,
                    customer: { select: { branchId: true, subBranchId: true } }
                }
            }),
            req.prisma.billingPaymentMethod.findMany({
                where: { ispId },
                select: { id: true, code: true, name: true }
            }),
            req.prisma.ticket.count({
                where: { ispId, isDeleted: false, status: { in: ['OPEN', 'IN_PROGRESS'] }, ...(branchFilter || {}) }
            }),
            getActiveRadiusUsernameSet(ispId)
        ]);
        const paymentMethodById = new Map(paymentMethods.map(pm => [pm.id, pm]));

        const branchById = new Map(branches.map(b => [b.id, b]));
        const orgMap = new Map();
        const ensureOrg = (orgId, orgName) => {
            if (!orgMap.has(orgId)) {
                orgMap.set(orgId, {
                    organizationId: orgId,
                    organizationName: orgName,
                    branchIds: new Set(),
                    branches: [],
                    demoTrial: 0,
                    active: 0,
                    total: 0,
                    expired: 0,
                    expiringToday: 0,
                    expiringSoon: 0,
                    newCount: 0,
                    todayRenew: 0,
                    offline: 0
                });
            }
            return orgMap.get(orgId);
        };

        for (const b of branches) {
            if (!b.parentId) {
                ensureOrg(b.id, b.name);
            }
        }
        for (const b of branches) {
            if (b.parentId && branchById.has(b.parentId)) {
                const org = ensureOrg(b.parentId, branchById.get(b.parentId).name);
                org.branchIds.add(b.id);
                org.branches.push({
                    id: b.id,
                    name: b.name,
                    demoTrial: 0,
                    active: 0,
                    total: 0,
                    expired: 0,
                    expiringToday: 0,
                    expiringSoon: 0,
                    newCount: 0,
                    todayRenew: 0,
                    offline: 0
                });
            }
        }

        // Last 7 days buckets
        const dayMap = new Map();
        for (let i = 6; i >= 0; i--) {
            const d = new Date(todayStart);
            d.setDate(d.getDate() - i);
            const key = formatDayKey(d);
            dayMap.set(key, { date: key, newCustomers: 0, expiredCustomers: 0, renewedCustomers: 0 });
        }

        let totalCustomers = 0;
        let activeCustomers = 0;
        let trialCustomers = 0;
        let freeCustomers = 0;
        let expiredCustomers = 0;
        let expiringToday = 0;
        let expiringTomorrow = 0;
        let expiringSoon = 0;
        let newCustomersInRange = 0;
        let renewedInRange = 0;
        let onlineCustomers = 0;
        let offlineCustomers = 0;

        for (const c of customers) {
            totalCustomers++;
            const status = String(c.status || '').toLowerCase();
            const isTrial = status === 'trial';
            const isActive = status === 'active';
            if (isActive) activeCustomers++;
            if (isTrial) trialCustomers++;
            if (c.isFree) freeCustomers++;

            const sub = c.customerSubscriptions?.[0];
            const planEnd = sub?.planEnd ? new Date(sub.planEnd) : null;
            const planStart = sub?.planStart ? new Date(sub.planStart) : null;
            const isExpired = Boolean(planEnd && planEnd < todayStart);
            const isExpiringToday = Boolean(planEnd && planEnd >= todayStart && planEnd <= todayEnd);
            const isExpiringTomorrow = Boolean(planEnd && planEnd >= tomorrowStart && planEnd <= tomorrowEnd);
            const isExpiringSoon = Boolean(planEnd && planEnd > todayEnd && planEnd <= soonEnd);
            const isNewInRange = c.createdAt >= start && c.createdAt <= end;
            const isRenewedInRange = Boolean(planStart && planStart >= start && planStart <= end && c.createdAt < start);

            if (isExpired) expiredCustomers++;
            if (isExpiringToday) expiringToday++;
            if (isExpiringTomorrow) expiringTomorrow++;
            if (isExpiringSoon) expiringSoon++;
            if (isNewInRange) newCustomersInRange++;
            if (isRenewedInRange) renewedInRange++;

            const isOnline = (c.connectionUsers || []).some(cu =>
                cu.username && radiusInfo.activeUsernames.has(String(cu.username).trim().toLowerCase())
            );
            if (isOnline) onlineCustomers++;
            else offlineCustomers++;

            if (c.createdAt >= sevenDaysAgo) {
                const k = formatDayKey(c.createdAt);
                if (dayMap.has(k)) dayMap.get(k).newCustomers++;
            }
            if (planEnd && planEnd >= sevenDaysAgo && planEnd <= todayEnd) {
                const k = formatDayKey(planEnd);
                if (dayMap.has(k)) dayMap.get(k).expiredCustomers++;
            }
            if (planStart && planStart >= sevenDaysAgo && planStart <= todayEnd && c.createdAt < planStart) {
                const k = formatDayKey(planStart);
                if (dayMap.has(k)) dayMap.get(k).renewedCustomers++;
            }

            // Assign to org/branch row
            const targetBranchId = c.subBranchId || c.branchId;
            const b = targetBranchId ? branchById.get(targetBranchId) : null;
            const orgId = b ? (b.parentId || b.id) : 0;
            const orgName = b ? (b.parentId && branchById.has(b.parentId) ? branchById.get(b.parentId).name : b.name) : 'Unassigned';
            const orgRow = ensureOrg(orgId, orgName);

            orgRow.total++;
            if (isTrial) orgRow.demoTrial++;
            if (isActive) orgRow.active++;
            if (isExpired) orgRow.expired++;
            if (isExpiringToday) orgRow.expiringToday++;
            if (isExpiringSoon) orgRow.expiringSoon++;
            if (isNewInRange) orgRow.newCount++;
            if (isRenewedInRange) orgRow.todayRenew++;
            if (!isOnline) orgRow.offline++;

            if (b && b.parentId) {
                const subRow = orgRow.branches.find(x => x.id === b.id);
                if (subRow) {
                    subRow.total++;
                    if (isTrial) subRow.demoTrial++;
                    if (isActive) subRow.active++;
                    if (isExpired) subRow.expired++;
                    if (isExpiringToday) subRow.expiringToday++;
                    if (isExpiringSoon) subRow.expiringSoon++;
                    if (isNewInRange) subRow.newCount++;
                    if (isRenewedInRange) subRow.todayRenew++;
                    if (!isOnline) subRow.offline++;
                }
            }
        }

        const revenueInRange = ordersInRange.reduce((sum, o) => sum + numeric(o.totalAmount), 0);
        const onlinePaymentCodes = new Set(['ESEWA', 'KHALTI', 'CONNECTIPS', 'FONEPAY', 'IME_PAY', 'ONLINE']);
        const onlinePayments = ordersInRange
            .filter(o => {
                const code = String((o.paymentMethodId && paymentMethodById.get(o.paymentMethodId)?.code) || '').toUpperCase();
                return onlinePaymentCodes.has(code);
            })
            .reduce((acc, o) => {
                const m = String((o.paymentMethodId && paymentMethodById.get(o.paymentMethodId)?.code) || 'ONLINE').toUpperCase();
                acc[m] = (acc[m] || 0) + numeric(o.totalAmount);
                return acc;
            }, {});

        const organizationReport = Array.from(orgMap.values())
            .filter(o => o.total > 0 || o.branches.length > 0)
            .map(({ branchIds, ...rest }) => ({
                ...rest,
                branchCount: rest.branches.length
            }))
            .sort((a, b) => b.total - a.total || a.organizationName.localeCompare(b.organizationName));

        const payload = {
                range: { from: start.toISOString(), to: end.toISOString() },
                kpis: {
                    totalCustomers,
                    activeCustomers,
                    trialCustomers,
                    freeCustomers,
                    expiredCustomers,
                    expiringToday,
                    expiringTomorrow,
                    expiringSoon,
                    newCustomersInRange,
                    renewedInRange,
                    onlineCustomers,
                    matchedCustomerOnline: onlineCustomers,
                    onlineSessions: radiusInfo.activeUsernames.size,
                    activeConnections: radiusInfo.activeUsernames.size,
                    offlineCustomers,
                    openTickets,
                    revenueInRange
                },
                last7Days: Array.from(dayMap.values()),
                organizationReport,
                onlinePayments
            };
        setCachedValue(DASHBOARD_CACHE, cacheKey, payload);
        return res.json({
            success: true,
            data: payload
        });
    } catch (err) {
        return next(err);
    }
}

async function getFinanceDashboard(req, res, next) {
    try {
        const ispId = req.ispId;
        const forceRefresh = req.query.refresh === 'true';
        const branchScopeKey = `${req.user?.role || ''}:${req.branchId || req.selectedBranchId || req.user?.branchId || 'all'}`;
        const cacheKey = `fin:${ispId}:${branchScopeKey}:${req.query.from || ''}:${req.query.to || ''}:${req.query.organizationId || 'all'}`;
        if (!forceRefresh) {
            const cached = getCachedValue(DASHBOARD_CACHE, cacheKey);
            if (cached) return res.json({ success: true, cached: true, data: cached });
        }
        const branchFilter = await getBranchFilter(req);
        const { start, end } = parseDateRange(req.query.from, req.query.to);
        const orgFilterId = req.query.organizationId && req.query.organizationId !== 'all' ? Number(req.query.organizationId) : null;
        const customerWhere = { ispId, isDeleted: false, ...(branchFilter || {}) };

        const [branches, orders, unpaidOrders, paymentMethods] = await Promise.all([
            req.prisma.branch.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, parentId: true }
            }),
            req.prisma.customerOrderManagement.findMany({
                where: {
                    isDeleted: false,
                    isPaid: true,
                    orderDate: { gte: start, lte: end },
                    customer: customerWhere
                },
                select: {
                    id: true,
                    totalAmount: true,
                    paymentMethodId: true,
                    orderDate: true,
                    customer: { select: { branchId: true, subBranchId: true } }
                }
            }),
            req.prisma.customerOrderManagement.findMany({
                where: {
                    isDeleted: false,
                    isPaid: false,
                    customer: customerWhere
                },
                select: {
                    totalAmount: true,
                    customer: { select: { branchId: true, subBranchId: true } }
                }
            }),
            req.prisma.billingPaymentMethod.findMany({
                where: { ispId },
                select: { id: true, code: true, name: true }
            })
        ]);
        const paymentMethodById = new Map(paymentMethods.map(pm => [pm.id, pm]));

        const branchById = new Map(branches.map(b => [b.id, b]));
        const resolveOrg = (c) => {
            const bId = c?.subBranchId || c?.branchId;
            const b = bId ? branchById.get(bId) : null;
            if (!b) return { orgId: 0, orgName: 'Unassigned' };
            if (b.parentId && branchById.has(b.parentId)) {
                return { orgId: b.parentId, orgName: branchById.get(b.parentId).name };
            }
            return { orgId: b.id, orgName: b.name };
        };

        const orgMap = new Map();
        const ensureOrg = (orgId, orgName) => {
            if (!orgMap.has(orgId)) {
                orgMap.set(orgId, { organizationId: orgId, organizationName: orgName, branchCount: 0, cash: 0, online: 0, other: 0, remainingBalance: 0, total: 0 });
            }
            return orgMap.get(orgId);
        };

        for (const b of branches) {
            if (!b.parentId) ensureOrg(b.id, b.name);
            else if (orgMap.has(b.parentId)) orgMap.get(b.parentId).branchCount++;
        }

        const methodTotals = new Map();
        const dailyMap = new Map();
        let totalAmount = 0;
        let cashAmount = 0;
        let onlineAmount = 0;
        let otherAmount = 0;
        let remainingBalance = 0;

        const onlineMethods = new Set(['ESEWA', 'KHALTI', 'CONNECTIPS', 'FONEPAY', 'IME_PAY', 'ONLINE']);

        for (const o of orders) {
            const { orgId, orgName } = resolveOrg(o.customer);
            if (orgFilterId && orgId !== orgFilterId) continue;

            const amt = numeric(o.totalAmount);
            const method = String((o.paymentMethodId && paymentMethodById.get(o.paymentMethodId)?.code) || 'CASH').toUpperCase();
            const isCash = method === 'CASH';
            const isOnline = onlineMethods.has(method);

            totalAmount += amt;
            if (isCash) cashAmount += amt;
            else if (isOnline) onlineAmount += amt;
            else otherAmount += amt;

            methodTotals.set(method, {
                method,
                amount: (methodTotals.get(method)?.amount || 0) + amt,
                count: (methodTotals.get(method)?.count || 0) + 1
            });

            const dayKey = formatDayKey(o.orderDate);
            dailyMap.set(dayKey, (dailyMap.get(dayKey) || 0) + amt);

            const row = ensureOrg(orgId, orgName);
            if (isCash) row.cash += amt;
            else if (isOnline) row.online += amt;
            else row.other += amt;
            row.total += amt;
        }

        for (const u of unpaidOrders) {
            const { orgId, orgName } = resolveOrg(u.customer);
            if (orgFilterId && orgId !== orgFilterId) continue;
            const amt = numeric(u.totalAmount);
            remainingBalance += amt;
            ensureOrg(orgId, orgName).remainingBalance += amt;
        }

        const payload = {
                range: { from: start.toISOString(), to: end.toISOString() },
                kpis: { totalAmount, cashAmount, onlineAmount, otherAmount, remainingBalance },
                orgCollection: Array.from(orgMap.values()).sort((a, b) => b.total - a.total || a.organizationName.localeCompare(b.organizationName)),
                byPaymentMethod: Array.from(methodTotals.values()).sort((a, b) => b.amount - a.amount),
                dailyCollection: Array.from(dailyMap.entries()).map(([date, amount]) => ({ date, amount })).sort((a, b) => a.date.localeCompare(b.date))
            };
        setCachedValue(DASHBOARD_CACHE, cacheKey, payload);
        return res.json({
            success: true,
            data: payload
        });
    } catch (err) {
        return next(err);
    }
}

async function getCustomerDashboard(req, res, next) {
    try {
        const ispId = req.ispId;
        const forceRefresh = req.query.refresh === 'true';
        const branchScopeKey = `${req.user?.role || ''}:${req.branchId || req.selectedBranchId || req.user?.branchId || 'all'}`;
        const cacheKey = `cust:${ispId}:${branchScopeKey}`;
        if (!forceRefresh) {
            const cached = getCachedValue(DASHBOARD_CACHE, cacheKey);
            if (cached) return res.json({ success: true, cached: true, data: cached });
        }
        const branchFilter = await getBranchFilter(req);
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const customerWhere = { ispId, isDeleted: false, ...(await getBranchCustomerFilter(req) || {}) };

        const [branches, customers, radiusInfo] = await Promise.all([
            req.prisma.branch.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, parentId: true }
            }),
            req.prisma.customer.findMany({
                where: customerWhere,
                select: {
                    id: true,
                    status: true,
                    isFree: true,
                    branchId: true,
                    subBranchId: true,
                    createdAt: true,
                    subscribedPkg: { select: { id: true, packageName: true, packagePlanDetails: { select: { id: true, planName: true } } } },
                    connectionUsers: { where: { isDeleted: false }, select: { username: true } },
                    customerSubscriptions: {
                        where: { isActive: true },
                        take: 1,
                        orderBy: { createdAt: 'desc' },
                        select: { planEnd: true, packagePrice: { select: { packageName: true, packagePlanDetails: { select: { id: true, planName: true } } } } }
                    }
                }
            }),
            getActiveRadiusUsernameSet(ispId)
        ]);

        const branchById = new Map(branches.map(b => [b.id, b]));
        const planMap = new Map();
        const branchMap = new Map();

        let total = 0, active = 0, trial = 0, expired = 0, online = 0, offline = 0;

        for (const c of customers) {
            total++;
            const st = String(c.status || '').toLowerCase();
            if (st === 'active') active++;
            if (st === 'trial') trial++;

            const sub = c.customerSubscriptions?.[0];
            const isExpired = Boolean(sub?.planEnd && new Date(sub.planEnd) < todayStart);
            if (isExpired) expired++;

            const isOnline = (c.connectionUsers || []).some(cu =>
                cu.username && radiusInfo.activeUsernames.has(String(cu.username).trim().toLowerCase())
            );
            if (isOnline) online++;
            else offline++;

            const planName =
                sub?.packagePrice?.packagePlanDetails?.planName ||
                c.subscribedPkg?.packagePlanDetails?.planName ||
                sub?.packagePrice?.packageName ||
                c.subscribedPkg?.packageName ||
                'Unassigned';

            if (!planMap.has(planName)) {
                planMap.set(planName, { planName, active: 0, expired: 0, trial: 0, total: 0 });
            }
            const pRow = planMap.get(planName);
            pRow.total++;
            if (st === 'active') pRow.active++;
            if (st === 'trial') pRow.trial++;
            if (isExpired) pRow.expired++;

            const bId = c.subBranchId || c.branchId || 0;
            const b = bId ? branchById.get(bId) : null;
            const bName = b ? b.name : 'Unassigned';
            if (!branchMap.has(bId)) {
                branchMap.set(bId, { branchId: bId, branchName: bName, active: 0, expired: 0, trial: 0, total: 0, plans: new Map() });
            }
            const bRow = branchMap.get(bId);
            bRow.total++;
            if (st === 'active') bRow.active++;
            if (st === 'trial') bRow.trial++;
            if (isExpired) bRow.expired++;
            bRow.plans.set(planName, (bRow.plans.get(planName) || 0) + 1);
        }

        const branchBreakdown = Array.from(branchMap.values())
            .map(b => ({
                branchId: b.branchId,
                branchName: b.branchName,
                active: b.active,
                expired: b.expired,
                trial: b.trial,
                total: b.total,
                topPlans: Array.from(b.plans.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 5)
            }))
            .sort((a, b) => b.total - a.total);

        const payload = {
                kpis: {
                    total,
                    active,
                    trial,
                    expired,
                    online,
                    matchedCustomerOnline: online,
                    onlineSessions: radiusInfo.activeUsernames.size,
                    activeConnections: radiusInfo.activeUsernames.size,
                    offline
                },
                planDistribution: Array.from(planMap.values()).sort((a, b) => b.total - a.total),
                branchBreakdown
            };
        setCachedValue(DASHBOARD_CACHE, cacheKey, payload);
        return res.json({
            success: true,
            data: payload
        });
    } catch (err) {
        return next(err);
    }
}

async function getNasDashboard(req, res, next) {
    try {
        const ispId = req.ispId;
        const [nasList, radiusInfo] = await Promise.all([
            req.prisma.nas.findMany({
                where: { ispId, isDeleted: false },
                orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
            }),
            getActiveRadiusUsernameSet(ispId)
        ]);

        const sessionCountsByNas = new Map();
        for (const s of radiusInfo.sessions) {
            const ip = String(s?.nasipaddress || s?.nasIpAddress || s?.nas || 'unknown').trim();
            sessionCountsByNas.set(ip, (sessionCountsByNas.get(ip) || 0) + 1);
        }

        const nasRows = nasList.map(n => ({
            id: n.id,
            nasname: n.nasname,
            shortname: n.shortname,
            type: n.type,
            ports: n.ports,
            isActive: n.isActive,
            isDefault: n.isDefault,
            description: n.description,
            activeSessions: sessionCountsByNas.get(String(n.nasname).trim()) || 0
        }));

        return res.json({
            success: true,
            data: {
                totalNas: nasRows.length,
                activeNas: nasRows.filter(n => n.isActive).length,
                totalActiveSessions: radiusInfo.sessions.length,
                nasList: nasRows
            }
        });
    } catch (err) {
        return next(err);
    }
}

async function getSystemInfo(req, res, next) {
    try {
        const os = require('os');
        const ispId = req.ispId;
        const dbStart = Date.now();
        await req.prisma.$queryRaw`SELECT 1`;
        const dbLatencyMs = Date.now() - dbStart;

        const [customerCount, branchCount, userCount, oltCount, nasCount, radiusInfo] = await Promise.all([
            req.prisma.customer.count({ where: { ispId, isDeleted: false } }),
            req.prisma.branch.count({ where: { ispId, isDeleted: false } }),
            req.prisma.user.count({ where: { ispId, isDeleted: false } }),
            req.prisma.oLT.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
            req.prisma.nas.count({ where: { ispId, isDeleted: false } }).catch(() => 0),
            getActiveRadiusUsernameSet(ispId)
        ]);

        const mem = process.memoryUsage();
        return res.json({
            success: true,
            data: {
                runtime: {
                    nodeVersion: process.version,
                    platform: `${os.type()} ${os.release()} (${os.arch()})`,
                    hostname: os.hostname(),
                    uptimeSeconds: Math.floor(process.uptime()),
                    osUptimeSeconds: Math.floor(os.uptime()),
                    cpuCount: os.cpus()?.length || 1,
                    loadAverage: os.loadavg(),
                    totalMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
                    freeMemoryMb: Math.round(os.freemem() / 1024 / 1024),
                    processRssMb: Math.round(mem.rss / 1024 / 1024),
                    processHeapUsedMb: Math.round(mem.heapUsed / 1024 / 1024)
                },
                services: {
                    database: { status: 'connected', latencyMs: dbLatencyMs },
                    radius: { status: radiusInfo.sessions ? 'reachable' : 'unknown', activeSessions: radiusInfo.sessions.length },
                    websocket: global.wsManager?.getStats ? global.wsManager.getStats() : { activeConnections: 0 }
                },
                counts: { customerCount, branchCount, userCount, oltCount, nasCount }
            }
        });
    } catch (err) {
        return next(err);
    }
}

async function getExpiringDashboard(req, res, next) {
    try {
        const ispId = req.ispId;
        const branchFilter = await getBranchFilter(req);
        const preset = String(req.query.preset || 'today').trim().toLowerCase();
        const search = String(req.query.search || '').trim().toLowerCase();
        const orgFilterId = req.query.organizationId && req.query.organizationId !== 'all' ? parseInt(req.query.organizationId, 10) : null;
        const branchFilterId = req.query.branchId && req.query.branchId !== 'all' ? parseInt(req.query.branchId, 10) : null;
        const onlineFilter = String(req.query.onlineStatus || 'all').trim().toLowerCase();
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(500, Math.max(10, parseInt(req.query.limit, 10) || 25));

        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
        const tomorrowStart = new Date(todayStart);
        tomorrowStart.setDate(tomorrowStart.getDate() + 1);
        const tomorrowEnd = new Date(todayEnd);
        tomorrowEnd.setDate(tomorrowEnd.getDate() + 1);
        const plus3End = new Date(todayEnd);
        plus3End.setDate(plus3End.getDate() + 3);
        const plus7End = new Date(todayEnd);
        plus7End.setDate(plus7End.getDate() + 7);

        let customStart = todayStart;
        let customEnd = todayEnd;
        if (req.query.from) {
            const d = new Date(req.query.from);
            if (!isNaN(d.getTime())) {
                d.setHours(0, 0, 0, 0);
                customStart = d;
            }
        }
        if (req.query.to) {
            const d = new Date(req.query.to);
            if (!isNaN(d.getTime())) {
                d.setHours(23, 59, 59, 999);
                customEnd = d;
            }
        } else if (req.query.from) {
            customEnd = new Date(customStart);
            customEnd.setHours(23, 59, 59, 999);
        }

        const customerWhere = { ispId, isDeleted: false, ...(await getBranchCustomerFilter(req) || {}) };

        const [branches, customers, radiusInfo] = await Promise.all([
            req.prisma.branch.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, code: true, parentId: true },
                orderBy: { name: 'asc' }
            }),
            req.prisma.customer.findMany({
                where: customerWhere,
                select: {
                    id: true,
                    customerUniqueId: true,
                    status: true,
                    isFree: true,
                    branchId: true,
                    subBranchId: true,
                    createdAt: true,
                    lead: {
                        select: {
                            firstName: true,
                            middleName: true,
                            lastName: true,
                            phoneNumber: true,
                            email: true,
                            address: true,
                            street: true,
                            district: true
                        }
                    },
                    subscribedPkg: {
                        select: {
                            packageName: true,
                            packagePlanDetails: { select: { planName: true } }
                        }
                    },
                    connectionUsers: {
                        where: { isDeleted: false },
                        select: { username: true }
                    },
                    customerSubscriptions: {
                        orderBy: [{ isActive: 'desc' }, { planEnd: 'desc' }, { createdAt: 'desc' }],
                        take: 1,
                        select: {
                            planStart: true,
                            planEnd: true,
                            isActive: true,
                            isTrial: true,
                            packagePrice: {
                                select: {
                                    packageName: true,
                                    packagePlanDetails: { select: { planName: true } }
                                }
                            }
                        }
                    }
                }
            }),
            getActiveRadiusUsernameSet(ispId)
        ]);

        const branchById = new Map(branches.map(b => [b.id, b]));
        const scopedBranchIds = new Set();
        const scopedOrgIds = new Set();

        let expiringToday = 0;
        let expiringTomorrow = 0;
        let expiring3Days = 0;
        let expiring7Days = 0;
        let expired = 0;

        const matchedRows = [];

        for (const c of customers) {
            const sub = c.customerSubscriptions?.[0];
            const planEnd = sub?.planEnd ? new Date(sub.planEnd) : null;
            if (!planEnd || isNaN(planEnd.getTime())) continue;

            const targetBranchId = c.subBranchId || c.branchId || null;
            const b = targetBranchId ? branchById.get(targetBranchId) : null;
            const orgId = b ? (b.parentId || b.id) : null;
            const orgObj = orgId ? branchById.get(orgId) : null;
            const organizationName = orgObj?.name || b?.name || 'Unassigned';
            const branchName = b?.name || 'Unassigned';

            if (targetBranchId) scopedBranchIds.add(targetBranchId);
            if (orgId) scopedOrgIds.add(orgId);

            // Apply optional org/branch filter from UI dropdowns (always within user's branch scope!)
            if (!isNaN(orgFilterId) && orgFilterId) {
                if (orgId !== orgFilterId && targetBranchId !== orgFilterId) continue;
            }
            if (!isNaN(branchFilterId) && branchFilterId) {
                if (c.branchId !== branchFilterId && c.subBranchId !== branchFilterId) continue;
            }

            const isToday = planEnd >= todayStart && planEnd <= todayEnd;
            const isTomorrow = planEnd >= tomorrowStart && planEnd <= tomorrowEnd;
            const is3Days = planEnd >= todayStart && planEnd <= plus3End;
            const is7Days = planEnd >= todayStart && planEnd <= plus7End;
            const isExpired = planEnd < todayStart;

            if (isToday) expiringToday++;
            if (isTomorrow) expiringTomorrow++;
            if (is3Days) expiring3Days++;
            if (is7Days) expiring7Days++;
            if (isExpired) expired++;

            let matchesPreset = false;
            if (preset === 'today') matchesPreset = isToday;
            else if (preset === 'tomorrow') matchesPreset = isTomorrow;
            else if (preset === '3days' || preset === 'soon') matchesPreset = is3Days;
            else if (preset === '7days') matchesPreset = is7Days;
            else if (preset === 'expired') matchesPreset = isExpired;
            else if (preset === 'custom') matchesPreset = planEnd >= customStart && planEnd <= customEnd;
            else matchesPreset = isToday || is3Days;

            if (!matchesPreset) continue;

            const isOnline = (c.connectionUsers || []).some(cu =>
                cu.username && radiusInfo.activeUsernames.has(String(cu.username).trim().toLowerCase())
            );
            if (onlineFilter === 'online' && !isOnline) continue;
            if (onlineFilter === 'offline' && isOnline) continue;

            const fullName = [c.lead?.firstName, c.lead?.middleName, c.lead?.lastName].filter(Boolean).join(' ').trim() || `Customer #${c.id}`;
            const username = c.connectionUsers?.[0]?.username || 'N/A';
            const phoneNumber = c.lead?.phoneNumber || '';
            const email = c.lead?.email || '';
            const planName =
                sub?.packagePrice?.packagePlanDetails?.planName ||
                c.subscribedPkg?.packagePlanDetails?.planName ||
                sub?.packagePrice?.packageName ||
                c.subscribedPkg?.packageName ||
                'Unassigned';

            const address = [c.lead?.address, c.lead?.street, c.lead?.district].filter(Boolean).join(', ') || '';
            if (search) {
                const hay = `${fullName} ${username} ${phoneNumber} ${email} ${address} ${c.customerUniqueId || ''} ${organizationName} ${branchName} ${planName}`.toLowerCase();
                if (!hay.includes(search)) continue;
            }

            const planEndDayStart = new Date(planEnd.getFullYear(), planEnd.getMonth(), planEnd.getDate(), 0, 0, 0, 0);
            const daysRemaining = Math.round((planEndDayStart.getTime() - todayStart.getTime()) / (24 * 60 * 60 * 1000));

            matchedRows.push({
                id: c.id,
                customerUniqueId: c.customerUniqueId || `CUST-${String(c.id).padStart(3, '0')}`,
                fullName,
                username,
                phoneNumber,
                email,
                address,
                organizationId: orgId,
                organizationName,
                branchId: targetBranchId,
                branchName,
                planName,
                status: c.status || 'inactive',
                isTrial: Boolean(sub?.isTrial || String(c.status || '').toLowerCase() === 'trial'),
                isOnline,
                planStart: sub?.planStart || null,
                planEnd: planEnd.toISOString(),
                daysRemaining
            });
        }

        // Sort soonest expiring first (or most recently expired first for expired preset)
        matchedRows.sort((a, b) => {
            const ta = new Date(a.planEnd).getTime();
            const tb = new Date(b.planEnd).getTime();
            return preset === 'expired' ? tb - ta : ta - tb;
        });

        const total = matchedRows.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const safePage = Math.min(page, totalPages);
        const startIdx = (safePage - 1) * limit;
        const paginated = matchedRows.slice(startIdx, startIdx + limit);

        const availableOrganizations = branches
            .filter(b => !b.parentId && (scopedOrgIds.size === 0 || !branchFilter || scopedOrgIds.has(b.id)))
            .map(b => ({ id: b.id, name: b.name, code: b.code }));
        const availableBranches = branches
            .filter(b => !branchFilter || scopedBranchIds.has(b.id))
            .map(b => ({ id: b.id, name: b.name, code: b.code, parentId: b.parentId }));

        return res.json({
            success: true,
            data: {
                preset,
                isBranchScoped: Boolean(branchFilter),
                kpis: {
                    expiringToday,
                    expiringTomorrow,
                    expiring3Days,
                    expiring7Days,
                    expired,
                    totalMatched: total
                },
                filters: {
                    organizations: availableOrganizations,
                    branches: availableBranches
                },
                pagination: {
                    page: safePage,
                    limit,
                    total,
                    totalPages
                },
                customers: paginated
            }
        });
    } catch (err) {
        return next(err);
    }
}

module.exports = {
    getRecentActivity,
    getDashboardSummary,
    getRevenueOverview,
    getTrafficOverview,
    getSystemAlerts,
    getOperationsDashboard,
    getFinanceDashboard,
    getCustomerDashboard,
    getExpiringDashboard,
    getNasDashboard,
    getSystemInfo
};

const { computeExpiryFromBase, convertToNepaliDate, atPlanBoundary, getDeductibleRenewalBase } = require('../utils/dateHelper');

const formatADDate = (date) => {
    if (!date) return '';
    const d = new Date(date);
    if (isNaN(d.getTime())) return '';
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}/${month}/${year}`;
};
const { formatRadiusExpiration } = require('../utils/radiusExpiration');
const { RadiusClient } = require('../services/radiusClient');
const { getBranchFilter } = require('../utils/branchHelper');
const { syncOrderToAccounting, fetchAccountingInvoices, resolveCustomerReseller, formatPaymentModeLabel } = require('../services/accountingInvoice.service');
const { applyDynamicDropWireCharges, isDropWireCharge } = require('../utils/dropWireHelper');
const { allocateNextBranchInvoiceNumber } = require('../utils/invoiceNumberHelper');
const { logAudit } = require('../utils/auditLogger');

async function syncPaidOrderAccounting(prisma, ispId, orderId) {
    try {
        return await syncOrderToAccounting(prisma, ispId, orderId);
    } catch (error) {
        console.error('[ACCOUNTING] Sales invoice sync failed:', { ispId, orderId, error: error.message });
        return null;
    }
}

async function syncRadiusExpirationAndDisconnect(ispId, connectionUsers, expiration, context, planGroupName = null) {
    const normalizedUsers = (connectionUsers || []).map((user) =>
        typeof user === 'string' ? { username: user, isDeleted: false, isActive: true } : user
    );
    const users = normalizedUsers.filter(user => user?.username && user.isDeleted !== true && user.isActive !== false);
    if (!users.length) {
        console.warn('[BILLING RADIUS] No active connection users to synchronize', { ispId, context });
        return;
    }

    try {
        console.log('[BILLING RADIUS] Synchronization started', {
            ispId,
            context,
            planGroupName: planGroupName || null,
            expiration: formatRadiusExpiration(expiration),
            timezone: 'Asia/Kathmandu',
            usernames: users.map(user => user.username)
        });
        const radius = await RadiusClient.create(ispId);
        for (const user of users) {
            if (!user.username) continue;
            if (planGroupName && typeof radius.updateUserGroup === 'function') {
                try {
                    await radius.updateUserGroup(user.username, String(planGroupName).trim());
                    console.log('[BILLING RADIUS] User group synchronized', { context, username: user.username, planGroupName });
                } catch (groupErr) {
                    console.warn(`[BILLING RADIUS] User group update warning during ${context} for ${user.username}:`, groupErr.message);
                }
            }
            await radius.updateExpiration(user.username, expiration);
            console.log('[BILLING RADIUS] Expiration synchronized', { context, username: user.username });
            if (typeof radius.disconnectUserSession === 'function') {
                await radius.disconnectUserSession(user.username);
            } else {
                await radius.disconnectAllSessions(user.username).catch((disconnectError) => {
                    console.warn(`Radius expiration updated but disconnect failed during ${context} for ${user.username}:`, disconnectError.message);
                });
            }
        }
        console.log('[BILLING RADIUS] Synchronization completed', { ispId, context });
    } catch (error) {
        console.error('[BILLING RADIUS] Synchronization failed', {
            ispId,
            context,
            expiration: (() => { try { return formatRadiusExpiration(expiration); } catch { return expiration; } })(),
            error: error.message,
            responseStatus: error.responseStatus || null,
            responseData: error.responseData || null
        });
    }
}

function getRenewalBase(subscription, now = new Date()) {
    return getDeductibleRenewalBase(subscription, now);
}

async function getRenewalWindow(prisma, ispId, subscription, anchorNow = null) {
    const now = atPlanBoundary(anchorNow || new Date());
    const deductibleDays = Math.max(0, Number(subscription?.graceDaysBalance || 0))
        + Math.max(0, Number(subscription?.adminExtensionDays || 0));
    if (deductibleDays > 0) {
        const baseStart = getRenewalBase(subscription, now);
        // If subscription already expired in the past (within 35 days), getRenewalBase returns `now`,
        // so still return remaining deductibleDays in trialDeductionDays so Special Grace / Grace is always deducted.
        const planEndBoundary = subscription?.planEnd ? atPlanBoundary(subscription.planEnd) : null;
        const expiredRecently = planEndBoundary && planEndBoundary < now && (now.getTime() - planEndBoundary.getTime()) <= 35 * 86400000;
        let extraTrialDeduct = 0;
        if (subscription?.isTrial) {
            const setting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'trialDeductionOnSubscriptionActivation' } });
            if (setting?.value === 'true') {
                const origTrialEnd = new Date(subscription.planEnd);
                origTrialEnd.setDate(origTrialEnd.getDate() - deductibleDays);
                const trialMs = Math.max(0, origTrialEnd - new Date(subscription.planStart));
                extraTrialDeduct = Math.ceil(trialMs / 86400000);
            }
        }
        return {
            planStart: baseStart,
            trialDeductionDays: (expiredRecently ? deductibleDays : 0) + extraTrialDeduct
        };
    }
    if (!subscription?.isTrial) return { planStart: getRenewalBase(subscription, now), trialDeductionDays: 0 };
    const setting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'trialDeductionOnSubscriptionActivation' } });
    const deductTrial = setting?.value === 'true';
    const trialMs = Math.max(0, new Date(subscription.planEnd) - new Date(subscription.planStart));
    return { planStart: now, trialDeductionDays: deductTrial ? Math.ceil(trialMs / 86400000) : 0 };
}

async function findPackageChargeLinks(txOrPrisma, packageCondition) {
    const model = txOrPrisma.packageOneTimeCharge || txOrPrisma.packageonetimecharges;
    if (!model || typeof model.findMany !== 'function') return [];
    return model.findMany({ where: { A: packageCondition } }).catch(() => []);
}

async function resolveActiveFiscalYear(prisma, ispId, fiscalYearId) {
    const now = new Date();
    return prisma.fiscalYear.findFirst({
        where: {
            ispId: Number(ispId),
            isEnabled: true,
            startDate: { lte: now },
            endDate: { gte: now },
            ...(fiscalYearId ? { id: Number(fiscalYearId) } : {})
        },
        orderBy: { startDate: 'desc' }
    });
}

function isAdminUser(req) {
    if (req.user?.isPlatformSuperAdmin) return true;
    const role = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
    return ['admin', 'isp_admin', 'administrator', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(role);
}

function userHasPermission(req, permName) {
    if (isAdminUser(req)) return true;
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    const denied = Array.isArray(req.user?.deniedPermissions) ? req.user.deniedPermissions : [];
    return perms.includes(permName) && !denied.includes(permName);
}

function getMaxAllowedDiscountPercent(req) {
    const role = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
    if (['admin', 'isp_admin', 'administrator', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(role)) {
        return 100;
    }
    const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    if (perms.includes('finance_discount_100_no_invoice')) return 100;
    if (perms.includes('finance_discount_up_to_90')) return 90;
    if (perms.includes('finance_discount_up_to_80')) return 80;
    if (perms.includes('finance_discount_up_to_70')) return 70;
    if (perms.includes('finance_discount_up_to_60')) return 60;
    if (perms.includes('finance_discount_up_to_50')) return 50;
    if (perms.includes('finance_enable_discount_in_invoice')) {
        return 50;
    }
    return 0;
}

async function validateBranchDiscountLimits(prisma, req, customerId, discountAmount, baseAmount) {
    const orderCustomer = await prisma.customer.findUnique({
        where: { id: customerId },
        include: {
            branch: { include: { parent: true } },
            subBranch: { include: { parent: true } }
        }
    });
    const branchChain = [orderCustomer?.subBranch, orderCustomer?.branch, orderCustomer?.subBranch?.parent, orderCustomer?.branch?.parent].filter(Boolean);
    const pctLimitBranch = branchChain.find(b => b.commissionLimitEnabled);
    const thresholdBranch = branchChain.find(b => b.discountThresholdEnabled);

    const effectiveDiscountPct = baseAmount > 0 ? Math.round((discountAmount / baseAmount) * 10000) / 100 : 0;

    if (pctLimitBranch) {
        if (String(pctLimitBranch.commissionType || 'PERCENTAGE').toUpperCase() === 'PERCENTAGE') {
            const branchMaxPct = Math.max(0, Number(pctLimitBranch.commissionValue || 0));
            if (baseAmount > 0 && effectiveDiscountPct > branchMaxPct) {
                return {
                    ok: false,
                    status: 403,
                    body: {
                        error: `Discount of ${effectiveDiscountPct}% exceeds branch "${pctLimitBranch.name}" limit (${branchMaxPct}%).`,
                        exceedsLimit: true,
                        limitValue: branchMaxPct,
                        requestedValue: effectiveDiscountPct
                    }
                };
            }
        } else {
            const branchMaxNpr = Math.max(0, Number(pctLimitBranch.commissionValue || 0));
            if (discountAmount > branchMaxNpr) {
                return {
                    ok: false,
                    status: 400,
                    body: {
                        error: `Discount of ${discountAmount} NPR exceeds branch "${pctLimitBranch.name}" limit of ${branchMaxNpr} NPR.`,
                        exceedsLimit: true,
                        limitValue: branchMaxNpr,
                        requestedValue: discountAmount
                    }
                };
            }
        }
    } else {
        const roleMaxPct = getMaxAllowedDiscountPercent(req);
        if (roleMaxPct <= 0) {
            return {
                ok: false,
                status: 403,
                body: { error: 'Your role does not have permission to apply discounts.' }
            };
        }
        if (baseAmount > 0 && effectiveDiscountPct > roleMaxPct) {
            return {
                ok: false,
                status: 403,
                body: {
                    error: `Discount of ${effectiveDiscountPct}% exceeds your role's allowed limit (${Math.floor(roleMaxPct)}%). Please request a role with higher discount permission.`
                }
            };
        }
    }

    if (thresholdBranch && discountAmount > Number(thresholdBranch.discountThresholdValue || 0)) {
        return {
            ok: false,
            status: 400,
            body: {
                error: `Discount exceeds branch limit of ${thresholdBranch.discountThresholdValue} NPR. Please request admin approval.`,
                exceedsLimit: true,
                limitValue: thresholdBranch.discountThresholdValue,
                requestedValue: discountAmount
            }
        };
    }

    return { ok: true };
}

/**
 * Extend or set subscription expiration date
 */
async function extendSubscription(req, res, next) {
    const prisma = req.prisma;
    const { customerId, days, extendToDate, type, extensionMode } = req.body; // type: 'grace', 'compensation', 'admin_extension', 'admin_set_expiry'

    try {
        console.log('[SUBSCRIPTION EXTENSION] Request received', {
            customerId: Number(customerId),
            ispId: req.ispId,
            type,
            extensionMode: extensionMode || null,
            days: days ?? null,
            extendToDate: extendToDate || null
        });
        const role = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
        const isAdmin = ['admin', 'isp_admin', 'administrator', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(role);
        const userPerms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
        const canSetExpiry = isAdmin || userPerms.includes('sub_set_expiry_date');
        const canExtendSubscription = isAdmin || userPerms.includes('sub_extend_subscription');
        const canSpecialGrace = isAdmin || userPerms.includes('sub_special_grace');
        let subscription = await prisma.customerSubscription.findFirst({
            where: {
                customerId: Number(customerId),
                isActive: true,
                customer: {
                    ispId: req.ispId,
                    ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
                }
            },
            include: { customer: { include: { connectionUsers: true } } },
            orderBy: { createdAt: 'desc' }
        });

        if (!subscription) {
            subscription = await prisma.customerSubscription.findFirst({
                where: {
                    customerId: Number(customerId),
                    customer: {
                        ispId: req.ispId,
                        ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
                    }
                },
                include: { customer: { include: { connectionUsers: true } } },
                orderBy: [{ id: 'desc' }]
            });
        }

        if (!subscription) {
            const customerRecord = await prisma.customer.findFirst({
                where: {
                    id: Number(customerId),
                    ispId: req.ispId,
                    isDeleted: false,
                    ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
                },
                include: {
                    connectionUsers: true,
                    lead: { select: { interestedPackageId: true } },
                    orders: { where: { isDeleted: false }, orderBy: { id: 'desc' }, take: 1, select: { package: true } }
                }
            });
            if (!customerRecord) return res.status(404).json({ error: 'Customer not found' });
            let pkgId =
                customerRecord.subscribedPkgId ||
                customerRecord.packagePriceId ||
                customerRecord.assignedPkg ||
                customerRecord.lead?.interestedPackageId ||
                customerRecord.orders?.[0]?.package ||
                null;
            if (!pkgId) {
                return res.status(400).json({ error: 'Customer has no subscribed package assigned' });
            }
            const boundaryNow = atPlanBoundary(new Date());
            subscription = await prisma.customerSubscription.create({
                data: {
                    customerId: customerRecord.id,
                    package: Number(pkgId),
                    planStart: boundaryNow,
                    planEnd: boundaryNow,
                    isTrial: false,
                    isActive: true,
                    isInvoicing: true
                },
                include: { customer: { include: { connectionUsers: true } } }
            });
            if (!customerRecord.subscribedPkgId) {
                await prisma.customer.update({
                    where: { id: customerRecord.id },
                    data: { subscribedPkgId: Number(pkgId) }
                }).catch(() => { });
            }
        }
        if (subscription.isTrial && type !== 'special_grace' && !isAdmin && !canSetExpiry) {
            return res.status(403).json({ error: 'Only an administrator, Special Grace permission, or Set Expiry permission can extend a trial subscription.' });
        }

        if (!['grace', 'special_grace', 'compensation', 'admin_extension', 'admin_set_expiry'].includes(type)) {
            return res.status(400).json({ error: 'Invalid extension type' });
        }
        if (type === 'admin_extension' && !isAdmin) {
            return res.status(403).json({ error: 'Only an administrator can apply an admin extension' });
        }
        if (type === 'special_grace' && !canSpecialGrace) {
            return res.status(403).json({ error: 'You do not have the "Special Grace Period" permission.' });
        }
        if (type === 'compensation' && !canExtendSubscription) {
            return res.status(403).json({ error: 'You do not have the "Extend Subscription" permission.' });
        }
        if (type === 'admin_set_expiry' && !canSetExpiry) {
            return res.status(403).json({ error: 'You do not have the "Set Subscription Expiry Date" permission.' });
        }
        if (type === 'special_grace') {
            if (extendToDate) {
                return res.status(400).json({ error: 'Special Grace requires entering days within the configured maximum limit, not a custom date.' });
            }
            const specialGraceSetting = await prisma.iSPSettings.findFirst({
                where: { ispId: req.ispId, key: 'specialGraceMaxDays' }
            });
            const maxSpecialGraceDays = Math.max(1, Number(specialGraceSetting?.value || 10));
            const requestedDays = Number(days);
            if (!Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > maxSpecialGraceDays) {
                return res.status(400).json({
                    error: `Special Grace must be between 1 and ${maxSpecialGraceDays} day(s) (configured system maximum).`
                });
            }
            const usedGraceDays = Math.max(0, Number(subscription.graceDaysBalance || 0));
            if (usedGraceDays + requestedDays > maxSpecialGraceDays) {
                const remaining = Math.max(0, maxSpecialGraceDays - usedGraceDays);
                return res.status(400).json({
                    error: remaining > 0
                        ? `Customer already used ${usedGraceDays} grace day(s) in this cycle. At most ${remaining} additional day(s) allowed (max ${maxSpecialGraceDays} days).`
                        : `Maximum Special Grace limit (${maxSpecialGraceDays} days) has already been reached for this subscription cycle.`
                });
            }
        }
        if (type === 'grace') {
            const now = new Date();
            const [graceSetting, beforeExpirySetting] = await Promise.all([
                prisma.iSPSettings.findFirst({ where: { ispId: req.ispId, key: 'maxStaffGraceDays' } }),
                prisma.iSPSettings.findFirst({ where: { ispId: req.ispId, key: 'graceAllowedBeforeExpiryDays' } })
            ]);
            const allowedBeforeDays = Math.max(0, Number(beforeExpirySetting?.value || 0));
            const graceEligibleUntil = new Date(now.getTime() + allowedBeforeDays * 24 * 60 * 60 * 1000);
            if (subscription.planEnd && new Date(subscription.planEnd) > graceEligibleUntil) {
                return res.status(400).json({
                    error: allowedBeforeDays > 0
                        ? `Grace period can only be applied within ${allowedBeforeDays} day(s) before expiry or after expiry.`
                        : 'Grace period is not valid. Customer already has a valid subscription.'
                });
            }
            if (Number(subscription.graceDaysBalance || 0) > 0) {
                return res.status(400).json({ error: 'Grace period has already been used for this subscription.' });
            }
            if (extendToDate) return res.status(400).json({ error: 'Grace uses the configured fixed duration, not a custom date.' });
            const configuredGraceDays = Math.max(1, Number(graceSetting?.value || 3));
            if (Number(days) !== configuredGraceDays) {
                return res.status(400).json({ error: `Grace period must be exactly ${configuredGraceDays} days.` });
            }
        }

        // Normal staff (without set_expiry or special_grace) can only extend by grace/compensation within maxGraceDays
        if (!isAdmin && !(type === 'admin_set_expiry' && canSetExpiry) && !(type === 'special_grace' && canSpecialGrace)) {
            const graceSetting = await prisma.iSPSettings.findFirst({ where: { ispId: req.ispId, key: 'maxStaffGraceDays' } });
            const maxGraceDays = Math.max(1, Number(graceSetting?.value || 3));
            if (type === 'compensation') {
                if (!canExtendSubscription) {
                    return res.status(403).json({ error: 'You do not have the "Extend Subscription" permission.' });
                }
            } else if (type !== 'grace') {
                return res.status(403).json({ error: 'Only administrators can apply this extension type.' });
            }
            if (!Number.isInteger(Number(days)) || Number(days) < 1 || Number(days) > maxGraceDays) return res.status(403).json({ error: `Extension must be between 1 and ${maxGraceDays} days.` });
        }

        const isCurrentlyExpired = subscription.planEnd && new Date(subscription.planEnd) < new Date();
        let newPlanEnd;
        if (extendToDate) {
            newPlanEnd = atPlanBoundary(extendToDate);
        } else {
            const baseDate = type === 'admin_set_expiry'
                ? (subscription.planEnd ? new Date(subscription.planEnd) : atPlanBoundary(new Date()))
                : (isCurrentlyExpired ? atPlanBoundary(new Date()) : new Date(subscription.planEnd));
            newPlanEnd = new Date(baseDate);
            newPlanEnd.setDate(newPlanEnd.getDate() + Number(days));
            newPlanEnd = atPlanBoundary(newPlanEnd);
        }

        const referenceDate = isCurrentlyExpired ? atPlanBoundary(new Date()) : new Date(subscription.planEnd);
        if (isNaN(newPlanEnd.getTime()) || (type !== 'admin_set_expiry' && newPlanEnd <= referenceDate)) {
            return res.status(400).json({ error: 'Extension must move the expiry date forward' });
        }

        const extensionDays = Math.ceil((newPlanEnd - referenceDate) / (1000 * 60 * 60 * 24));
        const resolvedSetExpiryMode = String(extensionMode || 'non_deductible').trim().toLowerCase();
        const isSetExpiryDeductible = type === 'admin_set_expiry' && resolvedSetExpiryMode === 'deductible';
        const isSetExpiryNonDeductible = type === 'admin_set_expiry' && !isSetExpiryDeductible;

        await prisma.$transaction(async (tx) => {
            await tx.customerSubscription.update({
                where: { id: subscription.id },
                data: {
                    planEnd: newPlanEnd,
                    isActive: true,
                    extensionCount: { increment: 1 },
                    graceDaysBalance: (type === 'grace' || type === 'special_grace') ? { increment: extensionDays } : undefined,
                    compensationDays:
                        type === 'compensation' || (isSetExpiryNonDeductible && extensionDays > 0)
                            ? { increment: extensionDays }
                            : undefined,
                    adminExtensionDays:
                        type === 'admin_extension' || (isSetExpiryDeductible && extensionDays > 0)
                            ? { increment: extensionDays }
                            : undefined
                }
            });

            // If customer is inactive, set them back to active
            const customerObj = await tx.customer.findUnique({
                where: { id: Number(customerId) },
                select: { status: true }
            });

            const targetStatus = subscription.isTrial ? 'trial' : 'active';
            if (customerObj && customerObj.status !== targetStatus && !(subscription.isTrial && customerObj.status === 'active')) {
                await tx.customer.update({
                    where: { id: Number(customerId) },
                    data: {
                        status: targetStatus,
                        onboardStatus: 'fully_onboarded'
                    }
                });

                await tx.customerServiceConnection.updateMany({
                    where: { customerId: Number(customerId), status: { not: 'active' } },
                    data: { status: 'active' }
                });

                await tx.connectionUser.updateMany({
                    where: { customerId: Number(customerId), isDeleted: false, isActive: false },
                    data: { isActive: true }
                });
            } else if (subscription.isTrial) {
                await tx.customerServiceConnection.updateMany({
                    where: { customerId: Number(customerId), status: { not: 'active' } },
                    data: { status: 'active' }
                });
                await tx.connectionUser.updateMany({
                    where: { customerId: Number(customerId), isDeleted: false, isActive: false },
                    data: { isActive: true }
                });
            }
        });
        await syncRadiusExpirationAndDisconnect(req.ispId, subscription.customer.connectionUsers, newPlanEnd, `${type} extension`);

        console.log('[SUBSCRIPTION EXTENSION] Completed', {
            customerId: Number(customerId),
            subscriptionId: subscription.id,
            type,
            newPlanEnd: newPlanEnd.toISOString()
        });

        res.json({ success: true, newPlanEnd, type });
    } catch (err) {
        console.error('[SUBSCRIPTION EXTENSION] Failed', {
            customerId: Number(customerId),
            ispId: req.ispId,
            type,
            error: err.message
        });
        next(err);
    }
}

/**
 * Pause / Play functionality
 */
async function resolveCustomerSubscriptionTable(prisma) {
    const rows = await prisma.$queryRawUnsafe(
        `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'customersubscription' LIMIT 1`
    ).catch(() => []);
    return rows?.[0]?.TABLE_NAME || 'CustomerSubscription';
}

async function togglePause(req, res, next) {
    const prisma = req.prisma;
    const { customerId, action } = req.body; // action: 'pause' or 'play'
    const rawComment = req.body?.comment ?? req.body?.reason ?? req.body?.pauseReason ?? '';
    const pauseComment = String(rawComment || '').trim();

    try {
        const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
        await ensureFinanceSchemaOnce(prisma);

        console.log('[SUBSCRIPTION PAUSE/PLAY] Request received', {
            customerId: Number(customerId),
            ispId: req.ispId,
            action,
            hasComment: Boolean(pauseComment)
        });
        if (!['pause', 'play'].includes(action)) {
            return res.status(400).json({ error: "Action must be 'pause' or 'play'" });
        }
        if (action === 'pause' && !pauseComment) {
            return res.status(400).json({ error: 'Pause comment is required when pausing service' });
        }
        const subscription = await prisma.customerSubscription.findFirst({
            where: {
                customerId: Number(customerId),
                isActive: true,
                customer: { ispId: req.ispId, ...(req.branchId ? { branchId: req.branchId } : {}) }
            },
            include: { customer: { include: { connectionUsers: true } } },
            orderBy: { createdAt: 'desc' }
        });

        if (!subscription) return res.status(404).json({ error: 'Active subscription not found' });

        const subTable = await resolveCustomerSubscriptionTable(prisma);
        const actorName = [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() || req.user?.name || req.user?.email || null;
        const actorId = req.user?.id ? Number(req.user.id) : null;

        if (action === 'pause') {
            if (!subscription.isPaused && new Date(subscription.planEnd) <= new Date()) {
                return res.status(400).json({ error: 'Expired subscriptions cannot be paused' });
            }

            const pausedAt = subscription.isPaused && subscription.pauseDate ? new Date(subscription.pauseDate) : new Date();
            if (!subscription.isPaused) {
                await prisma.$transaction(async (tx) => {
                    await tx.customerSubscription.update({
                        where: { id: subscription.id },
                        data: { isPaused: true, pauseDate: pausedAt }
                    });
                });
            }
            await prisma.$executeRawUnsafe(
                `UPDATE \`${subTable}\` SET \`pauseReason\` = ?, \`pausedById\` = ?, \`pausedByName\` = ? WHERE \`id\` = ?`,
                pauseComment,
                actorId,
                actorName,
                subscription.id
            );
            await prisma.customerNote.create({
                data: {
                    customerId: Number(customerId),
                    title: 'Service Paused',
                    content: pauseComment,
                    color: 'amber',
                    createdById: actorId
                }
            }).catch((err) => {
                console.warn('[SUBSCRIPTION PAUSE/PLAY] CustomerNote create warning:', err.message);
            });
            await syncRadiusExpirationAndDisconnect(req.ispId, subscription.customer.connectionUsers, pausedAt, 'service pause');
            console.log('[SUBSCRIPTION PAUSE/PLAY] Pause synchronized', {
                customerId: Number(customerId),
                subscriptionId: subscription.id,
                alreadyPaused: subscription.isPaused,
                pauseComment,
                radiusExpiration: formatRadiusExpiration(pausedAt),
                timezone: 'Asia/Kathmandu'
            });
        } else if (action === 'play') {
            if (!subscription.isPaused) return res.status(400).json({ error: 'Not paused' });

            const pauseDate = new Date(subscription.pauseDate);
            const now = new Date();
            const pauseDurationMs = now - pauseDate;

            const newPlanEnd = new Date(subscription.planEnd.getTime() + pauseDurationMs);

            await prisma.$transaction(async (tx) => {
                await tx.customerSubscription.update({
                    where: { id: subscription.id },
                    data: { isPaused: false, pauseDate: null, planEnd: newPlanEnd }
                });
            });
            await prisma.$executeRawUnsafe(
                `UPDATE \`${subTable}\` SET \`pauseReason\` = NULL, \`pausedById\` = NULL, \`pausedByName\` = NULL WHERE \`id\` = ?`,
                subscription.id
            ).catch(() => { });
            await syncRadiusExpirationAndDisconnect(req.ispId, subscription.customer.connectionUsers, newPlanEnd, 'service resume');
            console.log('[SUBSCRIPTION PAUSE/PLAY] Resume synchronized', {
                customerId: Number(customerId),
                subscriptionId: subscription.id,
                newPlanEnd: newPlanEnd.toISOString()
            });
        }


        res.json({
            success: true,
            action,
            isPaused: action === 'pause',
            pauseReason: action === 'pause' ? pauseComment : null,
            pausedByName: action === 'pause' ? actorName : null
        });
    } catch (err) {
        console.error('[SUBSCRIPTION PAUSE/PLAY] Failed', {
            customerId: Number(customerId),
            ispId: req.ispId,
            action,
            error: err.message
        });
        next(err);
    }
}

function isTaxLineItem(name = '') {
    const cleaned = String(name || '').trim().toLowerCase();
    return cleaned === 'taxes & vat' || cleaned === 'tax & vat' || cleaned === 'vat' || cleaned === 'tax' || cleaned === 'taxes' || /^taxes\s*&\s*vat/i.test(cleaned);
}

function isCancelAuditLineItem(item) {
    if (!item) return false;
    return String(item.referenceId || '').trim().toUpperCase() === 'CANCELLED' || /^cancelled:/i.test(String(item.itemName || '').trim());
}

function isNonTaxableAdjustmentItem(item, matchedCharge, hasPackageCharges) {
    const ref = String(item?.referenceId || '').trim().toUpperCase();
    if (ref === 'ADJUSTMENT') return true;
    // Extra manual adjustment added to a package invoice (no matching package charge and no package referenceId) should NOT be taxed
    if (hasPackageCharges && !matchedCharge && !ref && Number(item?.itemPrice || 0) > 0) return true;
    return false;
}

async function recalculateOrderTaxesAndTotal(tx, orderId, ispId, options = {}) {
    const orderRecord = await tx.customerOrderManagement.findUnique({
        where: { id: orderId },
        select: { id: true, package: true }
    });
    const allItems = await tx.orderDetail.findMany({
        where: { orderId },
        orderBy: { id: 'asc' }
    });

    const taxItem = allItems.find((item) => isTaxLineItem(item.itemName));

    if ((taxItem || options.ensureTaxItem) && !options.skipTaxRecalc) {
        let tscRate = 10;
        if (ispId) {
            const tscSetting = await tx.iSPSettings.findFirst({
                where: { ispId, key: 'tscPercentage' },
                select: { value: true }
            }).catch(() => null);
            const parsed = parseFloat(tscSetting?.value);
            if (!isNaN(parsed) && parsed >= 0) tscRate = parsed;
        }

        // Resolve package one-time charge tax/TSC rules when available
        const chargeByRef = new Map();
        const chargeByName = new Map();
        if (orderRecord?.package) {
            const pkgLinks = await findPackageChargeLinks(tx, orderRecord.package);
            const chargeIds = pkgLinks.map(r => Number(r.B)).filter(Boolean);
            const charges = chargeIds.length
                ? await tx.oneTimeCharge.findMany({ where: { id: { in: chargeIds }, isDeleted: false } }).catch(() => [])
                : [];
            for (const c of charges) {
                if (c.referenceId) chargeByRef.set(String(c.referenceId).trim().toUpperCase(), c);
                if (c.name) chargeByName.set(String(c.name).trim().toLowerCase(), c);
            }
        }

        const nonTaxItems = allItems.filter((item) => !isTaxLineItem(item.itemName) && !isCancelAuditLineItem(item));
        const hasPackageCharges = chargeByRef.size > 0 || chargeByName.size > 0;
        const positiveCalcItems = [];
        let discountWithTax = 0;

        for (const item of nonTaxItems) {
            const price = Number(item.itemPrice || 0);
            const refKey = item.referenceId ? String(item.referenceId).trim().toUpperCase() : '';
            if (refKey === 'DISCOUNT' || price < 0) {
                discountWithTax += Math.abs(price);
                continue;
            }

            const nameKey = String(item.itemName || '').trim().toLowerCase();
            const matchedCharge = (refKey && chargeByRef.get(refKey))
                || chargeByName.get(nameKey)
                || Array.from(chargeByName.values()).find(c => nameKey.startsWith(String(c.name || '').trim().toLowerCase()));

            const nonTaxableAdj = isNonTaxableAdjustmentItem(item, matchedCharge, hasPackageCharges);
            const isTaxable = nonTaxableAdj ? false : (matchedCharge ? matchedCharge.isTaxable !== false : true);
            const isTscApplicable = nonTaxableAdj
                ? false
                : (matchedCharge
                    ? matchedCharge.isTscApplicable === true
                    : (price > 0 && /internet/i.test(String(item.itemName || ''))));
            const allowDiscount = matchedCharge ? matchedCharge.allowDiscount === true : false;

            positiveCalcItems.push({
                id: item.id,
                itemName: item.itemName,
                referenceId: item.referenceId,
                itemPrice: price,
                isTaxable,
                isTscApplicable,
                allowDiscount
            });
        }

        const discModeSetting = await tx.iSPSettings.findFirst({
            where: { ispId, key: 'discountAllocationMode' },
            select: { value: true }
        }).catch(() => null);
        const { allocateTaxAwareDiscount } = require('../utils/discountHelper');
        const allocation = allocateTaxAwareDiscount(
            positiveCalcItems,
            discountWithTax,
            tscRate / 100,
            discModeSetting?.value || 'PROPORTIONAL_AMOUNT'
        );

        for (const line of allocation.lines) {
            if (line.id) {
                await tx.orderDetail.update({
                    where: { id: line.id },
                    data: {
                        rate: line.rate,
                        discountAmount: line.discountAmount
                    }
                }).catch(() => { });
            }
        }

        const tscAmount = allocation.tscTotal;
        const vatAmount = allocation.vatAmount;
        const recalculatedTax = allocation.netSubTotal > 0
            ? Math.max(0, Math.round((tscAmount + vatAmount) * 100) / 100)
            : 0;

        if (taxItem) {
            await tx.orderDetail.update({
                where: { id: taxItem.id },
                data: { itemPrice: recalculatedTax }
            });
        } else if (recalculatedTax > 0) {
            await tx.orderDetail.create({
                data: {
                    orderId,
                    itemName: 'Taxes & VAT',
                    referenceId: null,
                    itemPrice: recalculatedTax
                }
            });
        }

        const totalAmount = allocation.netTotal;
        return await tx.customerOrderManagement.update({
            where: { id: orderId },
            data: { totalAmount },
            include: { items: { orderBy: { id: 'asc' } } }
        });
    }

    const totalAmount = Math.max(
        0,
        Math.round(allItems.reduce((sum, item) => sum + Number(item.itemPrice || 0), 0) * 100) / 100
    );
    return await tx.customerOrderManagement.update({
        where: { id: orderId },
        data: { totalAmount },
        include: { items: { orderBy: { id: 'asc' } } }
    });
}

async function resolvePackageLineItemsFromConfig(txOrPrisma, pkgPrice, { isRenewal = false, dropWireMeters = 0, isFree = false, customerDevices = [] } = {}) {
    if (!pkgPrice || !pkgPrice.id) return [];
    const pkgLinks = await findPackageChargeLinks(txOrPrisma, pkgPrice.id);
    const chargeIds = pkgLinks.map(r => Number(r.B)).filter(Boolean);
    const linkedCharges = chargeIds.length
        ? await txOrPrisma.oneTimeCharge.findMany({ where: { id: { in: chargeIds }, isDeleted: false }, orderBy: { id: 'asc' } }).catch(() => [])
        : [];
    const mergedMap = new Map();
    for (const c of [...(Array.isArray(pkgPrice.oneTimeCharges) ? pkgPrice.oneTimeCharges : []), ...linkedCharges]) {
        if (c && c.id) mergedMap.set(c.id, c);
    }
    const charges = Array.from(mergedMap.values()).filter(c => !isRenewal || c.isRenewal === true);
    let customPrices = {};
    try {
        if (pkgPrice.addonPricesJson) {
            customPrices = typeof pkgPrice.addonPricesJson === 'string'
                ? JSON.parse(pkgPrice.addonPricesJson)
                : pkgPrice.addonPricesJson;
        }
    } catch { }

    const { buildDeviceInventoryLookup, resolveChargeDeviceLine } = require('../utils/deviceChargeResolver');
    const devInvLookup = customerDevices.length ? await buildDeviceInventoryLookup(txOrPrisma, customerDevices) : null;
    const meters = Number(dropWireMeters || 0);
    return charges.map(c => {
        const unitRate = Number(customPrices[String(c.id)] !== undefined ? customPrices[String(c.id)] : (c.amount || 0));
        const isDw = !isRenewal && meters > 0 && isDropWireCharge(c);
        const qty = isDw ? meters : 1;
        const lineTotal = isFree ? 0 : Math.round(unitRate * qty * 100) / 100;
        const { itemName: resolvedName, referenceId: resolvedRef } = resolveChargeDeviceLine(c, customerDevices, devInvLookup);
        return {
            id: c.id,
            itemName: isDw ? `${resolvedName} (${meters}m x ${unitRate})` : resolvedName,
            referenceId: resolvedRef,
            itemPrice: lineTotal,
            isTaxable: c.isTaxable !== false,
            isTscApplicable: c.isTscApplicable === true
        };
    });
}

/**
 * Recalculate an unpaid order's Package items (matching Package Creation), Drop Wire charge (from customer.dropWireMeters), and TSC/VAT total.
 */
async function recalculateOrder(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ error: 'Valid orderId is required' });
    }

    try {
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: { ispId: req.ispId }
            },
            include: {
                customer: true,
                items: { orderBy: { id: 'asc' } },
                packagePrice: true
            }
        });

        if (!order) return res.status(404).json({ error: 'Order not found' });
        if (order.isPaid) return res.status(400).json({ error: 'Cannot recalculate a paid invoice.' });

        const updatedOrder = await prisma.$transaction(async (tx) => {
            const dropWireMeters = Number(order.customer?.dropWireMeters || 0);
            const firstNonTrialAnyPkg = await tx.customerOrderManagement.findFirst({
                where: { customerId: order.customerId, isDeleted: false, totalAmount: { gt: 0 } },
                orderBy: { id: 'asc' },
                select: { id: true }
            });
            const matchesRenewPricing = Boolean(
                order.customer?.isRechargeable &&
                Number(order.packagePrice?.renewAmountWithTax || 0) > 0 &&
                Number(order.packagePrice?.initialTotalWithTax || 0) > Number(order.packagePrice?.renewAmountWithTax || 0) &&
                Math.abs(Number(order.totalAmount || 0) - Number(order.packagePrice.renewAmountWithTax)) <
                Math.abs(Number(order.totalAmount || 0) - Number(order.packagePrice.initialTotalWithTax))
            );
            const isRenewalOrder = Boolean(
                (firstNonTrialAnyPkg && firstNonTrialAnyPkg.id !== order.id) ||
                matchesRenewPricing ||
                (order.customer?.isRechargeable && (!order.isPaid || order.subscriptionId))
            );

            // If this is an unpaid initial order and the customer's subscribedPkgId was changed, align order.package
            let targetPkgId = order.package;
            let targetPkgPrice = order.packagePrice;
            if (!isRenewalOrder && order.customer?.subscribedPkgId && Number(order.customer.subscribedPkgId) !== Number(order.package)) {
                const subPkg = await tx.packagePrice.findUnique({ where: { id: Number(order.customer.subscribedPkgId) } });
                if (subPkg && !subPkg.isDeleted) {
                    targetPkgId = subPkg.id;
                    targetPkgPrice = subPkg;
                    await tx.customerOrderManagement.update({
                        where: { id: order.id },
                        data: { package: subPkg.id }
                    });
                }
            }

            const customerDevices = await tx.customerDevice.findMany({ where: { customerId: order.customerId } }).catch(() => []);
            const pkgLineItems = targetPkgPrice
                ? await resolvePackageLineItemsFromConfig(tx, targetPkgPrice, {
                    isRenewal: isRenewalOrder,
                    dropWireMeters,
                    isFree: Boolean(order.customer?.isFree),
                    customerDevices
                })
                : [];

            const nonTaxItems = order.items.filter(it => !isTaxLineItem(it.itemName));
            const hasManualDiscountOrAdjustment = nonTaxItems.some(it => Number(it.itemPrice || 0) < 0);
            const pkgChanged = Number(targetPkgId || 0) !== Number(order.package || 0);
            const chargeRefSet = new Set(pkgLineItems.filter(c => c.referenceId).map(c => String(c.referenceId).trim().toUpperCase()));
            const isLegacySinglePackageRow =
                pkgLineItems.length > 0 &&
                nonTaxItems.length === 1 &&
                !(nonTaxItems[0].referenceId && chargeRefSet.has(String(nonTaxItems[0].referenceId).trim().toUpperCase())) &&
                (
                    (order.packagePrice?.referenceId && String(nonTaxItems[0].referenceId || '').trim().toUpperCase() === String(order.packagePrice.referenceId).trim().toUpperCase()) ||
                    (order.packagePrice?.packageName && String(nonTaxItems[0].itemName || '').trim().toLowerCase() === String(order.packagePrice.packageName).trim().toLowerCase())
                );

            if (targetPkgId && pkgLineItems.length > 0 && (nonTaxItems.length === 0 || isLegacySinglePackageRow || (pkgChanged && !hasManualDiscountOrAdjustment))) {
                await tx.orderDetail.deleteMany({ where: { orderId: order.id } });
                for (const it of pkgLineItems) {
                    await tx.orderDetail.create({
                        data: {
                            orderId: order.id,
                            itemName: it.itemName,
                            referenceId: it.referenceId,
                            itemPrice: it.itemPrice
                        }
                    });
                }
            } else if (targetPkgId && dropWireMeters > 0 && !order.customer?.isFree && !isRenewalOrder && pkgLineItems.length > 0) {
                const dwLine = pkgLineItems.find(c => isDropWireCharge(c));
                if (dwLine && dwLine.itemPrice > 0) {
                    const existingDwItem = order.items.find(it => isDropWireCharge(it));
                    if (existingDwItem) {
                        await tx.orderDetail.update({
                            where: { id: existingDwItem.id },
                            data: {
                                itemName: dwLine.itemName,
                                referenceId: existingDwItem.referenceId || dwLine.referenceId || null,
                                itemPrice: dwLine.itemPrice
                            }
                        });
                    } else {
                        await tx.orderDetail.create({
                            data: {
                                orderId: order.id,
                                itemName: dwLine.itemName,
                                referenceId: dwLine.referenceId || null,
                                itemPrice: dwLine.itemPrice
                            }
                        });
                    }
                }
            }

            return await recalculateOrderTaxesAndTotal(tx, order.id, req.ispId, { ensureTaxItem: true });
        });

        res.json({ success: true, order: updatedOrder });
    } catch (err) {
        next(err);
    }
}

/**
 * Update customer's dropWireMeters from Billing / Customer Profile and
 * automatically sync & recalculate any unpaid initial installation invoice.
 */
async function updateCustomerDropWire(req, res, next) {
    const prisma = req.prisma;
    const customerId = Number(req.params.customerId || req.body.customerId);
    if (!customerId || isNaN(customerId)) {
        return res.status(400).json({ error: 'Valid customerId is required' });
    }

    const rawMeters = req.body.dropWireMeters;
    const isEmpty = rawMeters === '' || rawMeters === null || rawMeters === undefined;
    const parsedMeters = isEmpty ? null : parseFloat(rawMeters);
    if (!isEmpty && (isNaN(parsedMeters) || parsedMeters < 0 || !isFinite(parsedMeters))) {
        return res.status(400).json({ error: 'Drop wire meters must be a valid non-negative number' });
    }

    const cleanMeters = parsedMeters && parsedMeters > 0 ? Math.round(parsedMeters * 100) / 100 : null;

    try {
        const customer = await prisma.customer.findFirst({
            where: { id: customerId, ispId: req.ispId, isDeleted: false }
        });
        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        const result = await prisma.$transaction(async (tx) => {
            await tx.customer.update({
                where: { id: customer.id },
                data: {
                    dropWireMeters: cleanMeters,
                    updatedAt: new Date()
                }
            });

            // Find the customer's unpaid initial installation order (if any) to sync Drop Wire & taxes
            const unpaidOrders = await tx.customerOrderManagement.findMany({
                where: {
                    customerId: customer.id,
                    isPaid: false,
                    isDeleted: false,
                    isActive: true,
                    package: { not: null }
                },
                include: {
                    items: { orderBy: { id: 'asc' } },
                    packagePrice: true
                },
                orderBy: { id: 'asc' }
            });

            let updatedOrder = null;
            const targetOrder = unpaidOrders.find(o => Number(o.totalAmount || 0) > 0 || (o.items && o.items.length > 0)) || unpaidOrders[0];

            if (targetOrder && targetOrder.package && !customer.isFree && !customer.isRechargeable) {
                const pkgLinks = await findPackageChargeLinks(tx, targetOrder.package);
                const chargeIds = pkgLinks.map(r => Number(r.B)).filter(Boolean);
                const linkedCharges = chargeIds.length
                    ? await tx.oneTimeCharge.findMany({ where: { id: { in: chargeIds }, isDeleted: false }, orderBy: { id: 'asc' } })
                    : [];

                const customPrices = targetOrder.packagePrice?.addonPricesJson
                    ? (typeof targetOrder.packagePrice.addonPricesJson === 'string'
                        ? JSON.parse(targetOrder.packagePrice.addonPricesJson)
                        : targetOrder.packagePrice.addonPricesJson)
                    : {};

                const nonTaxItems = (targetOrder.items || []).filter(it => !isTaxLineItem(it.itemName));
                const chargeRefSet = new Set(linkedCharges.filter(c => c.referenceId).map(c => String(c.referenceId).trim().toUpperCase()));
                const isLegacySinglePackageRow =
                    linkedCharges.length > 0 &&
                    nonTaxItems.length === 1 &&
                    !(nonTaxItems[0].referenceId && chargeRefSet.has(String(nonTaxItems[0].referenceId).trim().toUpperCase())) &&
                    (
                        (targetOrder.packagePrice?.referenceId && String(nonTaxItems[0].referenceId || '').trim().toUpperCase() === String(targetOrder.packagePrice.referenceId).trim().toUpperCase()) ||
                        (targetOrder.packagePrice?.packageName && String(nonTaxItems[0].itemName || '').trim().toLowerCase() === String(targetOrder.packagePrice.packageName).trim().toLowerCase())
                    );

                const effectiveMeters = Number(cleanMeters || 0);
                const dwDevice = await tx.customerDevice.findFirst({
                    where: { customerId: customer.id, deviceType: 'DROPWIRE' },
                    orderBy: { id: 'desc' },
                    select: { accountingItemName: true, model: true }
                }).catch(() => null);
                const selectedDwName = String(dwDevice?.accountingItemName || dwDevice?.model || '').trim();
                const resolveDwBaseLabel = (existingItem, defaultChargeName) => {
                    const existingClean = existingItem?.itemName
                        ? String(existingItem.itemName).replace(/\s*\(\s*\d+(?:\.\d+)?\s*m\s*x\s*[^)]+\)\s*$/i, '').trim()
                        : '';
                    if (existingClean && existingClean.includes(' - ')) {
                        return existingClean;
                    }
                    const base = String(defaultChargeName || 'Drop Wire').trim();
                    if (selectedDwName && selectedDwName.toLowerCase() !== base.toLowerCase()) {
                        return `${base} - ${selectedDwName}`;
                    }
                    return existingClean || base;
                };

                if ((nonTaxItems.length === 0 || isLegacySinglePackageRow) && linkedCharges.length > 0) {
                    const prevDwItem = (targetOrder.items || []).find(it => isDropWireCharge(it));
                    const { buildDeviceInventoryLookup, resolveChargeDeviceLine } = require('../utils/deviceChargeResolver');
                    const allCustDevices = await tx.customerDevice.findMany({ where: { customerId: customer.id } }).catch(() => []);
                    const custDevInvLookup = await buildDeviceInventoryLookup(tx, allCustDevices);
                    await tx.orderDetail.deleteMany({ where: { orderId: targetOrder.id } });
                    for (const c of linkedCharges) {
                        const unitRate = Number(customPrices[String(c.id)] !== undefined ? customPrices[String(c.id)] : (c.amount || 0));
                        const isDw = isDropWireCharge(c);
                        const qty = isDw && effectiveMeters > 0 ? effectiveMeters : 1;
                        const lineTotal = Math.round(unitRate * qty * 100) / 100;
                        const { itemName: resolvedDevName, referenceId: resolvedDevRef } = resolveChargeDeviceLine(c, allCustDevices, custDevInvLookup);
                        const dwBase = isDw ? resolveDwBaseLabel(prevDwItem, resolvedDevName) : resolvedDevName;
                        await tx.orderDetail.create({
                            data: {
                                orderId: targetOrder.id,
                                itemName: isDw && effectiveMeters > 0 ? `${dwBase} (${effectiveMeters}m x ${unitRate})` : dwBase,
                                referenceId: resolvedDevRef || null,
                                itemPrice: lineTotal
                            }
                        });
                    }
                    updatedOrder = await recalculateOrderTaxesAndTotal(tx, targetOrder.id, req.ispId, { ensureTaxItem: true });
                } else {
                    const dwCharge = linkedCharges.find(c => isDropWireCharge(c));
                    const existingDwItem = (targetOrder.items || []).find(it => isDropWireCharge(it));

                    if (dwCharge) {
                        const unitRate = Number(customPrices[String(dwCharge.id)] !== undefined ? customPrices[String(dwCharge.id)] : (dwCharge.amount || 0));
                        if (unitRate > 0) {
                            const qty = effectiveMeters > 0 ? effectiveMeters : 1;
                            const expectedPrice = Math.round(unitRate * qty * 100) / 100;
                            const dwBase = resolveDwBaseLabel(existingDwItem, dwCharge.name);
                            const expectedLabel = effectiveMeters > 0
                                ? `${dwBase} (${effectiveMeters}m x ${unitRate})`
                                : dwBase;
                            if (existingDwItem) {
                                await tx.orderDetail.update({
                                    where: { id: existingDwItem.id },
                                    data: {
                                        itemName: expectedLabel,
                                        referenceId: existingDwItem.referenceId || dwCharge.referenceId || null,
                                        itemPrice: expectedPrice
                                    }
                                });
                            } else if (effectiveMeters > 0) {
                                await tx.orderDetail.create({
                                    data: {
                                        orderId: targetOrder.id,
                                        itemName: expectedLabel,
                                        referenceId: dwCharge.referenceId || null,
                                        itemPrice: expectedPrice
                                    }
                                });
                            }
                            updatedOrder = await recalculateOrderTaxesAndTotal(tx, targetOrder.id, req.ispId, { ensureTaxItem: true });
                        }
                    }
                }
            }

            await logAudit(tx, req.user?.id, 'CUSTOMER_DROP_WIRE_UPDATE', {
                customerId: customer.id,
                previousDropWireMeters: customer.dropWireMeters,
                dropWireMeters: cleanMeters,
                recalculatedOrderId: updatedOrder?.id || null,
                newTotalAmount: updatedOrder?.totalAmount ?? null
            }, req);

            return { dropWireMeters: cleanMeters, updatedOrder };
        });

        res.json({
            success: true,
            dropWireMeters: result.dropWireMeters,
            order: result.updatedOrder
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Add / Update / Remove Custom Adjustment Items
 */
async function addAdjustmentItem(req, res, next) {
    const prisma = req.prisma;
    const { orderId, itemName, itemPrice, referenceId } = req.body;

    try {
        const order = await prisma.customerOrderManagement.findUnique({
            where: { id: Number(orderId) },
            include: { items: true }
        });

        if (!order) return res.status(404).json({ error: 'Order not found' });

        const parsedPrice = Math.round(parseFloat(itemPrice) * 100) / 100;
        if (isNaN(parsedPrice) || !isFinite(parsedPrice)) {
            return res.status(400).json({ error: 'Valid itemPrice is required' });
        }

        if (parsedPrice < 0) {
            const positiveBase = (order.items || [])
                .filter(it => !isTaxLineItem(it.itemName) && Number(it.itemPrice || 0) > 0)
                .reduce((sum, it) => sum + Number(it.itemPrice || 0), 0);
            const limitCheck = await validateBranchDiscountLimits(prisma, req, order.customerId, Math.abs(parsedPrice), positiveBase);
            if (!limitCheck.ok) {
                return res.status(limitCheck.status).json(limitCheck.body);
            }
        }

        const canEditPaid = isAdminUser(req) || userHasPermission(req, 'finance_edit_paid_invoice_items');
        if (order.isPaid && !canEditPaid) {
            return res.status(403).json({ error: 'Only Admin or users with Edit Paid Invoice Items permission can add items to a paid invoice.' });
        }
        if (!order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED') {
            return res.status(400).json({ error: 'Cannot adjust a cancelled invoice.' });
        }
        const updatedOrder = await prisma.$transaction(async (tx) => {
            await tx.orderDetail.create({
                data: {
                    orderId: order.id,
                    itemName,
                    referenceId: isTaxLineItem(itemName) ? null : (parsedPrice < 0 ? 'DISCOUNT' : (referenceId ? String(referenceId).trim() : 'ADJUSTMENT')),
                    itemPrice: parsedPrice
                }
            });

            return await recalculateOrderTaxesAndTotal(tx, order.id, req.ispId, {
                skipTaxRecalc: isTaxLineItem(itemName)
            });
        });

        res.json(updatedOrder);
    } catch (err) {
        next(err);
    }
}

/**
 * Cancel an invoice (paid or unpaid) with special permission `finance_cancel_invoice`:
 * - Marks the order cancelled (`isActive: false`, `isPaid: false`, `paymentId: 'CANCELLED'`)
 * - Optionally releases the invoice number (`releaseInvoiceNumber: true`) so the branch can reuse it on next recharge
 * - Reverses the customer's subscription expiry date back to the previous expiry date & syncs RADIUS
 */
function parseOrderBoundaryDate(input) {
    if (!input) return null;
    if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
        const parsed = new Date(`${input.trim()}T00:00:00+05:45`);
        return isNaN(parsed.getTime()) ? null : atPlanBoundary(parsed);
    }
    const parsed = new Date(input);
    return isNaN(parsed.getTime()) ? null : atPlanBoundary(parsed);
}

function computeNextOrderSuggestedWindow(nextOrder, fallbackStart) {
    const startBoundary = atPlanBoundary(fallbackStart || nextOrder.packageStart || nextOrder.orderDate || new Date());
    let endBoundary = null;
    if (nextOrder?.packagePrice?.packageDuration) {
        endBoundary = computeExpiryFromBase(startBoundary, nextOrder.packagePrice.packageDuration);
    } else if (nextOrder?.packageStart && nextOrder?.packageEnd) {
        const spanMs = Math.max(86400000, new Date(nextOrder.packageEnd).getTime() - new Date(nextOrder.packageStart).getTime());
        endBoundary = atPlanBoundary(new Date(startBoundary.getTime() + spanMs));
    } else {
        endBoundary = computeExpiryFromBase(startBoundary, '1 month');
    }
    return { suggestedStart: startBoundary, suggestedEnd: endBoundary };
}

async function cancelInvoice(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    const {
        reason,
        releaseInvoiceNumber = true,
        deductionAmount = 0,
        refundableAmount,
        adjustNextInvoiceDates = true,
        nextOrderId,
        nextPackageStart,
        nextPackageEnd,
        restoreFromOrderId
    } = req.body || {};

    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ error: 'Valid orderId is required' });
    }

    try {
        const {
            ensureWalletSchemaBeforeTx,
            refundWalletForCancelledOrder
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);
        const branchFilter = req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {};
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: {
                    ispId: req.ispId,
                    ...branchFilter
                }
            },
            include: {
                customer: {
                    include: {
                        connectionUsers: { where: { isDeleted: false } }
                    }
                },
                subscription: true,
                packagePrice: {
                    include: {
                        packagePlanDetails: { select: { planName: true } }
                    }
                },
                items: true
            }
        });

        if (!order) return res.status(404).json({ error: 'Invoice not found or access denied' });
        if (!order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED') {
            return res.status(400).json({ error: 'This invoice is already cancelled' });
        }

        const shouldReleaseInvoice = releaseInvoiceNumber === true || releaseInvoiceNumber === 'true';
        const originalInvoiceId = order.invoiceId ? String(order.invoiceId).trim() : null;
        const originalFiscalYearId = order.fiscalYearId || null;
        const cleanReason = String(reason || '').trim();
        if (!cleanReason) {
            return res.status(400).json({ error: 'Cancellation comment/reason is required' });
        }

        const result = await prisma.$transaction(async (tx) => {
            const invoiceStatusTag = originalInvoiceId
                ? (shouldReleaseInvoice ? `Invoice #${originalInvoiceId} freed for reuse` : `Invoice #${originalInvoiceId} voided`)
                : 'No invoice number';
            const cancelNote = `CANCELLED: ${cleanReason} (${invoiceStatusTag})`;

            // 1. Mark order cancelled; clear invoiceId if releasing for branch reuse
            const cancelledOrder = await tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    isActive: false,
                    isPaid: false,
                    approvedForOnlinePayment: false,
                    paymentId: 'CANCELLED',
                    ...(shouldReleaseInvoice ? { invoiceId: null } : {}),
                    updatedAt: new Date()
                }
            });

            await tx.orderDetail.create({
                data: {
                    orderId: order.id,
                    itemName: cancelNote,
                    referenceId: 'CANCELLED',
                    itemPrice: 0
                }
            });

            // 2. If invoice number was released and was the latest issued in BranchInvoiceRange, roll `current` back by 1
            if (shouldReleaseInvoice && originalInvoiceId && originalFiscalYearId) {
                const invNum = Number(originalInvoiceId);
                if (!isNaN(invNum) && isFinite(invNum)) {
                    const candidateBranchIds = Array.from(
                        new Set([order.customer?.subBranchId, order.customer?.branchId].filter(Boolean).map(Number))
                    );
                    if (candidateBranchIds.length > 0) {
                        const range = await tx.branchInvoiceRange.findFirst({
                            where: {
                                branchId: { in: candidateBranchIds },
                                fiscalYearId: Number(originalFiscalYearId),
                                isActive: true,
                                rangeStart: { lte: invNum },
                                rangeEnd: { gte: invNum }
                            }
                        });
                        if (range && Number(range.current) === invNum + 1) {
                            await tx.branchInvoiceRange.update({
                                where: { id: range.id },
                                data: { current: invNum, updatedAt: new Date() }
                            });
                        }
                    }
                }
            }

            // 3. Reverse subscription expiration date back to previous state
            const allSubs = await tx.customerSubscription.findMany({
                where: { customerId: order.customerId },
                include: {
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { planName: true } }
                        }
                    }
                },
                orderBy: [{ id: 'desc' }]
            });
            const otherActiveOrders = await tx.customerOrderManagement.findMany({
                where: {
                    customerId: order.customerId,
                    id: { not: order.id },
                    isActive: true,
                    isDeleted: false
                },
                include: {
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { planName: true } }
                        }
                    }
                },
                orderBy: [{ id: 'desc' }]
            });
            const otherPaidOrdersCount = otherActiveOrders.filter(o => o.isPaid).length;

            const olderActiveOrders = otherActiveOrders.filter(o => o.id < order.id);
            const newerActiveOrders = otherActiveOrders.filter(o => o.id > order.id).sort((a, b) => a.id - b.id);
            const activeSub = allSubs.find(s => s.isActive) || allSubs[0] || null;
            const orderSub = (order.subscriptionId ? allSubs.find(s => s.id === order.subscriptionId) : null) || activeSub;
            const prevSub = orderSub
                ? (allSubs.find(s => s.id < orderSub.id) || allSubs.find(s => s.id !== orderSub.id) || null)
                : null;
            const prevValidOrder =
                olderActiveOrders.find(o => o.isPaid && o.packageEnd) ||
                olderActiveOrders.find(o => o.packageEnd) ||
                otherActiveOrders.find(o => o.isPaid && o.packageEnd) ||
                otherActiveOrders.find(o => o.packageEnd) ||
                null;
            const explicitNoRestore = String(restoreFromOrderId || '').trim().toUpperCase() === 'NONE';
            const selectedPrevOrder = explicitNoRestore
                ? null
                : ((restoreFromOrderId
                    ? (otherActiveOrders.find(o => o.id === Number(restoreFromOrderId)) || prevValidOrder)
                    : prevValidOrder) || null);
            const nextActiveOrder = (nextOrderId ? newerActiveOrders.find(o => o.id === Number(nextOrderId)) : null)
                || newerActiveOrders.find(o => o.isPaid)
                || newerActiveOrders[0]
                || null;

            let previousExpiryBeforeCancel = orderSub?.planEnd || order.subscription?.planEnd || order.packageEnd || null;
            let revertedExpiryDate = null;
            let revertedPlanGroupName = null;
            let adjustedNextOrder = null;

            const subtractDurationFromDate = (endDate, durationStr) => {
                const d = new Date(endDate);
                if (isNaN(d.getTime())) return atPlanBoundary(new Date());
                const s = String(durationStr || '1 month').trim().toLowerCase();
                const m = s.match(/(\d+)\s*(d|day|days|m|mo|month|months|y|yr|year|years)/i);
                const count = m ? Math.max(1, parseInt(m[1], 10)) : 1;
                const unit = m ? m[2].toLowerCase() : 'month';
                if (unit.startsWith('d')) d.setDate(d.getDate() - count);
                else if (unit.startsWith('y')) d.setFullYear(d.getFullYear() - count);
                else d.setMonth(d.getMonth() - count);
                return atPlanBoundary(d);
            };

            if (nextActiveOrder) {
                // Case N: Newer active order(s) exist after the cancelled invoice -> do NOT wipe their duration.
                // Optionally shift/adjust nextActiveOrder dates cleanly and sync CustomerSubscription + RADIUS to the remaining latest active order.
                const prevPriorOrder =
                    olderActiveOrders.find(o => o.isPaid && o.packageEnd) ||
                    olderActiveOrders.find(o => o.packageEnd) ||
                    null;

                if (adjustNextInvoiceDates !== false) {
                    const fallbackStart = prevPriorOrder?.packageEnd || order.packageStart || nextActiveOrder.packageStart || order.orderDate;
                    const { suggestedStart, suggestedEnd } = computeNextOrderSuggestedWindow(nextActiveOrder, fallbackStart);
                    const parsedStart = parseOrderBoundaryDate(nextPackageStart) || suggestedStart;
                    let parsedEnd = parseOrderBoundaryDate(nextPackageEnd);
                    if (!parsedEnd) {
                        parsedEnd = nextPackageStart
                            ? computeNextOrderSuggestedWindow(nextActiveOrder, parsedStart).suggestedEnd
                            : suggestedEnd;
                    }
                    if (!parsedStart || !parsedEnd || parsedEnd <= parsedStart) {
                        const badRangeErr = new Error('Next invoice end date must be after start date');
                        badRangeErr.status = 400;
                        throw badRangeErr;
                    }
                    await tx.customerOrderManagement.update({
                        where: { id: nextActiveOrder.id },
                        data: {
                            packageStart: parsedStart,
                            packageEnd: parsedEnd
                        }
                    });
                    nextActiveOrder.packageStart = parsedStart;
                    nextActiveOrder.packageEnd = parsedEnd;
                    adjustedNextOrder = {
                        id: nextActiveOrder.id,
                        invoiceId: nextActiveOrder.invoiceId,
                        packageStart: parsedStart,
                        packageEnd: parsedEnd
                    };
                }

                const remainingLatestOrder =
                    [...newerActiveOrders].reverse().find(o => o.isPaid && o.packageEnd) ||
                    [...newerActiveOrders].reverse().find(o => o.packageEnd) ||
                    nextActiveOrder;

                const targetSub = (remainingLatestOrder.subscriptionId
                    ? allSubs.find(s => s.id === remainingLatestOrder.subscriptionId)
                    : null) || activeSub || orderSub;

                if (order.subscriptionId && orderSub && targetSub && orderSub.id !== targetSub.id && orderSub.isActive) {
                    await tx.customerSubscription.update({
                        where: { id: orderSub.id },
                        data: { isActive: false, isInvoicing: false }
                    });
                }

                if (targetSub) {
                    const effectiveEnd = remainingLatestOrder.packageEnd || targetSub.planEnd;
                    const effectiveStart = remainingLatestOrder.packageStart || targetSub.planStart;
                    await tx.customerSubscription.update({
                        where: { id: targetSub.id },
                        data: {
                            ...(effectiveStart ? { planStart: effectiveStart } : {}),
                            ...(effectiveEnd ? { planEnd: effectiveEnd } : {}),
                            isActive: true,
                            isInvoicing: true,
                            ...(otherPaidOrdersCount > 0 ? { isTrial: false } : {}),
                            ...(remainingLatestOrder.package ? { package: remainingLatestOrder.package } : {})
                        }
                    });
                    revertedExpiryDate = effectiveEnd;
                    revertedPlanGroupName = remainingLatestOrder.packagePrice?.packagePlanDetails?.planName || targetSub.packagePrice?.packagePlanDetails?.planName || null;

                    const isNowExpired = revertedExpiryDate && new Date(revertedExpiryDate) <= new Date();
                    const nextStatus = isNowExpired
                        ? (targetSub.isTrial && otherPaidOrdersCount === 0 ? 'trial' : 'inactive')
                        : (targetSub.isTrial && otherPaidOrdersCount === 0 ? 'trial' : 'active');
                    await tx.customer.update({
                        where: { id: order.customerId },
                        data: {
                            status: nextStatus,
                            ...(remainingLatestOrder.package ? { subscribedPkgId: remainingLatestOrder.package, assignedPkg: remainingLatestOrder.package } : {}),
                            ...(otherPaidOrdersCount === 0 && targetSub.isTrial ? { isRechargeable: false } : {})
                        }
                    });
                }
            } else if (!explicitNoRestore && selectedPrevOrder && selectedPrevOrder.packageEnd) {
                // Case A/B unified: Restore from the explicitly selected (or latest prior active) invoice
                const targetPrevSub = (selectedPrevOrder.subscriptionId
                    ? allSubs.find(s => s.id === selectedPrevOrder.subscriptionId)
                    : null) || orderSub || prevSub || activeSub;

                if (orderSub && targetPrevSub && orderSub.id !== targetPrevSub.id && orderSub.isActive) {
                    await tx.customerSubscription.update({
                        where: { id: orderSub.id },
                        data: { isActive: false, isInvoicing: false }
                    });
                }

                if (targetPrevSub) {
                    await tx.customerSubscription.update({
                        where: { id: targetPrevSub.id },
                        data: {
                            ...(selectedPrevOrder.packageStart ? { planStart: selectedPrevOrder.packageStart } : {}),
                            planEnd: selectedPrevOrder.packageEnd,
                            isActive: true,
                            isInvoicing: true,
                            ...(otherPaidOrdersCount > 0 ? { isTrial: false } : {}),
                            ...(selectedPrevOrder.package ? { package: selectedPrevOrder.package } : {})
                        }
                    });
                }
                revertedExpiryDate = selectedPrevOrder.packageEnd;
                revertedPlanGroupName = selectedPrevOrder.packagePrice?.packagePlanDetails?.planName || targetPrevSub?.packagePrice?.packagePlanDetails?.planName || null;

                const isNowExpired = revertedExpiryDate && new Date(revertedExpiryDate) <= new Date();
                const nextStatus = isNowExpired
                    ? 'inactive'
                    : (otherPaidOrdersCount === 0 && targetPrevSub?.isTrial ? 'trial' : 'active');
                await tx.customer.update({
                    where: { id: order.customerId },
                    data: {
                        status: nextStatus,
                        ...(selectedPrevOrder.package ? { subscribedPkgId: selectedPrevOrder.package, assignedPkg: selectedPrevOrder.package } : {}),
                        ...(otherPaidOrdersCount === 0 ? { isRechargeable: false } : {})
                    }
                });
            } else if (order.subscriptionId && orderSub && prevSub && orderSub.isActive && !explicitNoRestore) {
                // Case A fallback (no active order packageEnd): deactivate renewal subscription and reactivate previous subscription
                await tx.customerSubscription.update({
                    where: { id: orderSub.id },
                    data: { isActive: false, isInvoicing: false }
                });
                const isPrevExpired = prevSub.planEnd && new Date(prevSub.planEnd) <= new Date();
                await tx.customerSubscription.update({
                    where: { id: prevSub.id },
                    data: { isActive: true }
                });
                revertedExpiryDate = prevSub.planEnd;
                revertedPlanGroupName = prevSub.packagePrice?.packagePlanDetails?.planName || null;

                const nextStatus = isPrevExpired
                    ? (prevSub.isTrial && otherPaidOrdersCount === 0 ? 'trial' : 'inactive')
                    : (prevSub.isTrial && otherPaidOrdersCount === 0 ? 'trial' : 'active');
                await tx.customer.update({
                    where: { id: order.customerId },
                    data: {
                        status: nextStatus,
                        ...(prevSub.package ? { subscribedPkgId: prevSub.package, assignedPkg: prevSub.package } : {}),
                        ...(otherPaidOrdersCount === 0 && prevSub.isTrial ? { isRechargeable: false } : {})
                    }
                });
            } else if (orderSub) {
                // Case B fallback: Single subscription row, unlinked order, or explicit no-restore
                if (!explicitNoRestore && prevSub && orderSub.isActive) {
                    await tx.customerSubscription.update({
                        where: { id: orderSub.id },
                        data: { isActive: false, isInvoicing: false }
                    });
                    await tx.customerSubscription.update({
                        where: { id: prevSub.id },
                        data: { isActive: true }
                    });
                    revertedExpiryDate = prevSub.planEnd;
                    revertedPlanGroupName = prevSub.packagePrice?.packagePlanDetails?.planName || null;
                } else {
                    if (order.packageStart) {
                        revertedExpiryDate = order.packageStart;
                    } else if (order.packagePrice?.packageDuration && orderSub.planEnd) {
                        revertedExpiryDate = subtractDurationFromDate(orderSub.planEnd, order.packagePrice.packageDuration);
                    } else {
                        revertedExpiryDate = orderSub.planStart || atPlanBoundary(new Date());
                    }
                    const revertToTrial = otherPaidOrdersCount === 0 && Boolean(orderSub.isTrial);
                    await tx.customerSubscription.update({
                        where: { id: orderSub.id },
                        data: {
                            planEnd: revertedExpiryDate,
                            isTrial: revertToTrial,
                            isActive: true
                        }
                    });
                }

                const isNowExpired = revertedExpiryDate && new Date(revertedExpiryDate) <= new Date();
                const nextStatus = isNowExpired
                    ? 'inactive'
                    : (otherPaidOrdersCount === 0 && orderSub.isTrial ? 'trial' : 'active');
                await tx.customer.update({
                    where: { id: order.customerId },
                    data: {
                        status: nextStatus,
                        ...(prevValidOrder?.package ? { subscribedPkgId: prevValidOrder.package, assignedPkg: prevValidOrder.package } : {}),
                        ...(otherPaidOrdersCount === 0 ? { isRechargeable: false } : {})
                    }
                });
            }

            const walletRefund = await refundWalletForCancelledOrder(tx, {
                ispId: req.ispId,
                order,
                deductionAmount: Number(deductionAmount || 0),
                ...(refundableAmount !== undefined ? { refundableAmount } : {}),
                performedById: req.user?.id || null,
                performedByName: req.user?.name || req.user?.email || `User #${req.user?.id || 0}`,
                reason: cleanReason
            });

            await tx.customerNote.create({
                data: {
                    customerId: order.customerId,
                    title: `Invoice Cancelled (#${originalInvoiceId || order.id})`,
                    content: cancelNote,
                    color: 'pink',
                    createdById: req.user?.id ? Number(req.user.id) : null
                }
            }).catch(() => {});

            await logAudit(tx, req.user?.id, 'INVOICE_CANCELLED', {
                orderId: order.id,
                customerId: order.customerId,
                originalInvoiceId,
                releaseInvoiceNumber: shouldReleaseInvoice,
                reason: cleanReason,
                previousExpiryBeforeCancel,
                revertedExpiryDate,
                adjustedNextOrder,
                walletRefund
            }, req);

            return {
                cancelledOrder,
                originalInvoiceId,
                releasedInvoiceNumber: shouldReleaseInvoice ? originalInvoiceId : null,
                revertedExpiryDate,
                revertedPlanGroupName,
                adjustedNextOrder,
                cancelNote,
                walletRefund
            };
        });

        // 4. Sync reversed expiry date (and reverted plan group if changed) to RADIUS
        if (result.revertedExpiryDate) {
            const connUsers = order.customer?.connectionUsers || [];
            if (connUsers.length > 0) {
                await syncRadiusExpirationAndDisconnect(
                    req.ispId,
                    connUsers,
                    result.revertedExpiryDate,
                    'invoice cancellation expiry reversal',
                    result.revertedPlanGroupName || null
                );
            }
        }

        res.json({
            success: true,
            orderId: order.id,
            originalInvoiceId: result.originalInvoiceId,
            releasedInvoiceNumber: result.releasedInvoiceNumber,
            revertedExpiryDate: result.revertedExpiryDate,
            adjustedNextOrder: result.adjustedNextOrder,
            cancelNote: result.cancelNote,
            walletRefund: result.walletRefund
        });
    } catch (err) {
        next(err);
    }
}

async function getCancelInvoicePreview(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId);
    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ error: 'Valid orderId is required' });
    }
    try {
        const {
            ensureWalletSchemaBeforeTx,
            findWalletDeductionForOrder,
            resolveOrderWalletTarget,
            roundMoney
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);

        const branchFilter = req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {};
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: { ispId: req.ispId, ...branchFilter }
            },
            include: {
                customer: { select: { id: true, branchId: true, subBranchId: true } },
                subscription: { select: { id: true, planStart: true, planEnd: true } }
            }
        });
        if (!order) return res.status(404).json({ error: 'Invoice not found or access denied' });

        const [walletDeduction, walletTarget] = await Promise.all([
            findWalletDeductionForOrder(prisma, { ispId: req.ispId, order }),
            resolveOrderWalletTarget(prisma, { ispId: req.ispId, order })
        ]);
        const originalDeducted = roundMoney(walletDeduction?.amount || 0);

        const startRaw = order.packageStart || order.orderDate;
        const endRaw = order.packageEnd || order.subscription?.planEnd;
        const startMs = startRaw ? new Date(startRaw).getTime() : Date.now();
        const endMs = endRaw ? new Date(endRaw).getTime() : startMs + 30 * 86400000;
        const totalDays = Math.max(1, Math.round((endMs - startMs) / 86400000));
        const usedDays = Math.min(totalDays, Math.max(0, Math.floor((Date.now() - startMs) / 86400000)));

        const baseForProration = originalDeducted > 0 ? originalDeducted : roundMoney(order.totalAmount || 0);
        const suggestedDeduction = (usedDays > 0 && baseForProration > 0)
            ? roundMoney((baseForProration / totalDays) * usedDays)
            : 0;
        const suggestedRefund = originalDeducted > 0
            ? Math.max(0, roundMoney(originalDeducted - suggestedDeduction))
            : Math.max(0, roundMoney(Number(order.totalAmount || 0) - suggestedDeduction));

        const [newerActiveOrders, olderActiveOrders] = await Promise.all([
            prisma.customerOrderManagement.findMany({
                where: {
                    customerId: order.customerId,
                    id: { gt: order.id },
                    isActive: true,
                    isDeleted: false
                },
                include: {
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { planName: true } }
                        }
                    }
                },
                orderBy: [{ id: 'asc' }]
            }),
            prisma.customerOrderManagement.findMany({
                where: {
                    customerId: order.customerId,
                    id: { lt: order.id },
                    isActive: true,
                    isDeleted: false,
                    packageEnd: { not: null }
                },
                include: {
                    packagePrice: {
                        include: {
                            packagePlanDetails: { select: { planName: true } }
                        }
                    }
                },
                orderBy: [{ id: 'desc' }]
            })
        ]);

        const prevActiveOrder = olderActiveOrders.find(o => o.isPaid) || olderActiveOrders[0] || null;
        const previousActiveOrders = olderActiveOrders.map(o => ({
            id: o.id,
            invoiceId: o.invoiceId,
            isPaid: o.isPaid,
            orderDate: o.orderDate,
            packageStart: o.packageStart,
            packageEnd: o.packageEnd,
            totalAmount: o.totalAmount,
            packageName: o.packagePrice
                ? `${o.packagePrice.packagePlanDetails?.planName || o.packagePrice.packageName || ''}${o.packagePrice.packageDuration ? ` (${o.packagePrice.packageDuration})` : ''}`.trim()
                : null
        }));

        const nextActiveOrderRecord = newerActiveOrders.find(o => o.isPaid) || newerActiveOrders[0] || null;
        let nextActiveOrder = null;
        if (nextActiveOrderRecord) {
            const fallbackStart = prevActiveOrder?.packageEnd || order.packageStart || nextActiveOrderRecord.packageStart || order.orderDate;
            const { suggestedStart, suggestedEnd } = computeNextOrderSuggestedWindow(nextActiveOrderRecord, fallbackStart);
            const planLabel = nextActiveOrderRecord.packagePrice
                ? `${nextActiveOrderRecord.packagePrice.packagePlanDetails?.planName || nextActiveOrderRecord.packagePrice.packageName || ''}${nextActiveOrderRecord.packagePrice.packageDuration ? ` (${nextActiveOrderRecord.packagePrice.packageDuration})` : ''}`.trim()
                : null;
            nextActiveOrder = {
                id: nextActiveOrderRecord.id,
                invoiceId: nextActiveOrderRecord.invoiceId,
                isPaid: nextActiveOrderRecord.isPaid,
                packageName: planLabel,
                currentPackageStart: nextActiveOrderRecord.packageStart,
                currentPackageEnd: nextActiveOrderRecord.packageEnd,
                suggestedStart,
                suggestedEnd
            };
        }

        res.json({
            orderId: order.id,
            originalDeducted,
            hasLedgerDeduction: Boolean(walletDeduction && originalDeducted > 0),
            entityType: walletDeduction?.fromEntityType || walletTarget?.entityType || null,
            branchId: walletDeduction?.fromBranchId || walletTarget?.branchId || null,
            entityName: walletTarget?.entityName || null,
            usedDays,
            totalDays,
            suggestedDeduction,
            orderTotal: roundMoney(order.totalAmount || 0),
            suggestedRefund,
            nextActiveOrder,
            previousActiveOrders,
            defaultPreviousOrderId: prevActiveOrder?.id || null
        });
    } catch (err) {
        next(err);
    }
}

async function updateOrderDates(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    const { packageStart, packageEnd, syncSubscription = true } = req.body || {};

    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ error: 'Valid orderId is required' });
    }

    const parsedStart = parseOrderBoundaryDate(packageStart);
    const parsedEnd = parseOrderBoundaryDate(packageEnd);
    if (!parsedStart || !parsedEnd || parsedEnd <= parsedStart) {
        return res.status(400).json({ error: 'Valid packageStart and packageEnd (end after start) are required' });
    }

    try {
        const branchFilter = req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {};
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: {
                    ispId: req.ispId,
                    ...branchFilter
                }
            },
            include: {
                customer: {
                    include: {
                        connectionUsers: { where: { isDeleted: false } }
                    }
                },
                subscription: true,
                packagePrice: {
                    include: {
                        packagePlanDetails: { select: { planName: true } }
                    }
                }
            }
        });

        if (!order) return res.status(404).json({ error: 'Invoice not found or access denied' });
        if (!order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED') {
            return res.status(400).json({ error: 'Cannot adjust dates of a cancelled invoice' });
        }

        const result = await prisma.$transaction(async (tx) => {
            const updatedOrder = await tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    packageStart: parsedStart,
                    packageEnd: parsedEnd
                }
            });

            let updatedSubscription = null;
            let syncedExpiry = null;
            let planGroupName = order.packagePrice?.packagePlanDetails?.planName || null;

            if (syncSubscription !== false) {
                const [allSubs, activeOrders] = await Promise.all([
                    tx.customerSubscription.findMany({
                        where: { customerId: order.customerId },
                        orderBy: [{ id: 'desc' }]
                    }),
                    tx.customerOrderManagement.findMany({
                        where: { customerId: order.customerId, isActive: true, isDeleted: false },
                        include: {
                            packagePrice: {
                                include: { packagePlanDetails: { select: { planName: true } } }
                            }
                        },
                        orderBy: [{ id: 'desc' }]
                    })
                ]);

                const latestPaidOrder = activeOrders.find(o => o.isPaid && o.packageEnd) || activeOrders[0] || updatedOrder;
                const targetSub = (latestPaidOrder.subscriptionId ? allSubs.find(s => s.id === latestPaidOrder.subscriptionId) : null)
                    || allSubs.find(s => s.isActive)
                    || allSubs[0]
                    || null;

                if (targetSub) {
                    const effectiveEnd = latestPaidOrder.id === order.id ? parsedEnd : (latestPaidOrder.packageEnd || parsedEnd);
                    const effectiveStart = latestPaidOrder.id === order.id ? parsedStart : (latestPaidOrder.packageStart || parsedStart);
                    updatedSubscription = await tx.customerSubscription.update({
                        where: { id: targetSub.id },
                        data: {
                            planStart: effectiveStart,
                            planEnd: effectiveEnd,
                            isActive: true,
                            ...(activeOrders.some(o => o.isPaid) ? { isTrial: false } : {})
                        }
                    });
                    syncedExpiry = effectiveEnd;
                    planGroupName = latestPaidOrder.packagePrice?.packagePlanDetails?.planName || planGroupName;

                    const isNowExpired = new Date(effectiveEnd) <= new Date();
                    await tx.customer.update({
                        where: { id: order.customerId },
                        data: {
                            status: isNowExpired ? 'inactive' : 'active'
                        }
                    });
                }
            }

            await logAudit(tx, req.user?.id, 'ORDER_DATES_UPDATED', {
                orderId: order.id,
                customerId: order.customerId,
                previousStart: order.packageStart,
                previousEnd: order.packageEnd,
                newStart: parsedStart,
                newEnd: parsedEnd,
                syncedExpiry
            }, req);

            return { updatedOrder, updatedSubscription, syncedExpiry, planGroupName };
        });

        if (result.syncedExpiry && order.customer?.connectionUsers?.length) {
            await syncRadiusExpirationAndDisconnect(
                req.ispId,
                order.customer.connectionUsers,
                result.syncedExpiry,
                'manual invoice date adjustment',
                result.planGroupName || null
            );
        }

        res.json({
            success: true,
            order: result.updatedOrder,
            subscription: result.updatedSubscription,
            syncedExpiry: result.syncedExpiry
        });
    } catch (err) {
        next(err);
    }
}

async function updateAdjustmentItem(req, res, next) {
    const prisma = req.prisma;
    const detailId = Number(req.params.detailId || req.body.detailId);
    const { itemName, itemPrice } = req.body;

    if (isNaN(detailId)) {
        return res.status(400).json({ error: 'Invalid detailId' });
    }

    const parsedPrice = parseFloat(itemPrice);
    if (isNaN(parsedPrice) || !isFinite(parsedPrice)) {
        return res.status(400).json({ error: 'Valid itemPrice is required' });
    }

    try {
        const detail = await prisma.orderDetail.findUnique({
            where: { id: detailId },
            include: { order: true }
        });

        if (!detail) return res.status(404).json({ error: 'Invoice item not found' });
        const canEditPaid = isAdminUser(req) || userHasPermission(req, 'finance_edit_paid_invoice_items');
        if (detail.order.isPaid && !canEditPaid) {
            return res.status(403).json({ error: 'Only Admin or users with Edit Paid Invoice Items permission can modify items on a paid invoice.' });
        }

        if (parsedPrice < 0 || Number(detail.itemPrice || 0) < 0) {
            const maxAllowedDiscountPct = getMaxAllowedDiscountPercent(req);
            if (maxAllowedDiscountPct <= 0) {
                return res.status(403).json({
                    error: 'Your role does not have permission to apply or modify discounts.'
                });
            }
        }

        if (parsedPrice < 0) {
            const siblingItems = await prisma.orderDetail.findMany({ where: { orderId: detail.orderId } });
            const positiveBase = siblingItems
                .filter(it => !isTaxLineItem(it.itemName) && Number(it.itemPrice || 0) > 0)
                .reduce((sum, it) => sum + Number(it.itemPrice || 0), 0);
            const limitCheck = await validateBranchDiscountLimits(prisma, req, detail.order.customerId, Math.abs(parsedPrice), positiveBase);
            if (!limitCheck.ok) {
                return res.status(limitCheck.status).json(limitCheck.body);
            }
        }

        const nextName = itemName && String(itemName).trim() ? String(itemName).trim() : detail.itemName;
        const roundedPrice = Math.round(parsedPrice * 100) / 100;

        const updatedOrder = await prisma.$transaction(async (tx) => {
            await tx.orderDetail.update({
                where: { id: detail.id },
                data: {
                    itemName: nextName,
                    itemPrice: roundedPrice
                }
            });

            return await recalculateOrderTaxesAndTotal(tx, detail.order.id, req.ispId, {
                skipTaxRecalc: isTaxLineItem(detail.itemName) || isTaxLineItem(nextName)
            });
        });

        res.json(updatedOrder);
    } catch (err) {
        next(err);
    }
}

/**
 * Apply Discount to Invoice (Flat or Percentage)
 */
async function applyDiscount(req, res, next) {
    const prisma = req.prisma;
    const { orderId, discountType, discountValue, reason, applyToItemId } = req.body;

    try {
        const order = await prisma.customerOrderManagement.findUnique({
            where: { id: Number(orderId) },
            include: { items: true }
        });

        if (!order) return res.status(404).json({ error: 'Order not found' });
        if (order.isPaid) return res.status(400).json({ error: 'Cannot apply discount to a paid invoice.' });

        const val = parseFloat(discountValue);
        if (isNaN(val) || val <= 0) {
            return res.status(400).json({ error: 'Discount value must be a positive number' });
        }

        let baseAmount = order.totalAmount;
        let targetItemName = '';

        if (applyToItemId) {
            const targetItem = order.items.find(i => i.id === Number(applyToItemId));
            if (targetItem) {
                baseAmount = Math.max(0, targetItem.itemPrice);
                targetItemName = ` (${targetItem.itemName})`;
            }
        } else {
            // Exclude synthetic Taxes & VAT rows so 100% discount matches pre-tax items subtotal cleanly
            const positiveNonTaxSum = order.items
                .filter(i => !isTaxLineItem(i.itemName) && !isCancelAuditLineItem(i) && Number(i.itemPrice) > 0)
                .reduce((sum, i) => sum + Number(i.itemPrice), 0);
            if (positiveNonTaxSum > 0) baseAmount = positiveNonTaxSum;
        }

        let discountAmount = 0;
        let discountLabel = '';

        if (discountType === 'percentage') {
            if (val > 100) {
                return res.status(400).json({ error: 'Percentage discount cannot exceed 100%' });
            }
            discountAmount = Math.round((baseAmount * val) / 100 * 100) / 100;
            discountLabel = reason?.trim() ? `${reason.trim()} (${val}%)` : `Discount (${val}%${targetItemName})`;
        } else {
            discountAmount = Math.round(val * 100) / 100;
            discountLabel = reason?.trim() ? `${reason.trim()} (Flat NPR ${discountAmount})` : `Discount (Flat NPR ${discountAmount}${targetItemName})`;
        }

        if (discountAmount <= 0) {
            return res.status(400).json({ error: 'Calculated discount must be greater than 0' });
        }

        const limitCheck = await validateBranchDiscountLimits(prisma, req, order.customerId, discountAmount, baseAmount);
        if (!limitCheck.ok) {
            return res.status(limitCheck.status).json(limitCheck.body);
        }

        const updatedOrder = await prisma.$transaction(async (tx) => {
            await tx.orderDetail.create({
                data: {
                    orderId: order.id,
                    itemName: discountLabel,
                    referenceId: 'DISCOUNT',
                    itemPrice: -discountAmount
                }
            });

            const recalc = await recalculateOrderTaxesAndTotal(tx, order.id, req.ispId);
            if (Number(recalc.totalAmount || 0) <= 0) {
                const settled = await tx.customerOrderManagement.update({
                    where: { id: order.id },
                    data: {
                        totalAmount: 0,
                        isPaid: true,
                        approvedForOnlinePayment: false,
                        paymentId: 'DISCOUNT_100',
                        updatedAt: new Date()
                    },
                    include: { items: { orderBy: { id: 'asc' } } }
                });
                if (order.subscriptionId) {
                    await tx.customerSubscription.update({
                        where: { id: order.subscriptionId },
                        data: { isActive: true, updatedAt: new Date() }
                    }).catch(() => { });
                }
                await tx.customer.update({
                    where: { id: order.customerId },
                    data: { status: 'active', onboardStatus: 'fully_onboarded', isRechargeable: true }
                }).catch(() => { });
                return settled;
            }
            return recalc;
        });

        res.json(updatedOrder);
    } catch (err) {
        next(err);
    }
}

async function removeAdjustmentItem(req, res, next) {
    const prisma = req.prisma;
    const { detailId } = req.body;

    try {
        const detail = await prisma.orderDetail.findUnique({
            where: { id: Number(detailId) },
            include: { order: true }
        });

        if (!detail) return res.status(404).json({ error: 'Item not found' });

        const canEditPaid = isAdminUser(req) || userHasPermission(req, 'finance_edit_paid_invoice_items');
        if (detail.order.isPaid && !canEditPaid) {
            return res.status(403).json({ error: 'Only Admin or users with Edit Paid Invoice Items permission can remove items from a paid invoice.' });
        }

        const updatedOrder = await prisma.$transaction(async (tx) => {
            await tx.orderDetail.delete({ where: { id: detail.id } });

            return await recalculateOrderTaxesAndTotal(tx, detail.order.id, req.ispId, {
                skipTaxRecalc: isTaxLineItem(detail.itemName)
            });
        });

        res.json(updatedOrder);
    } catch (err) {
        next(err);
    }
}

async function toggleOrderOnlineApproval(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    if (isNaN(orderId)) return res.status(400).json({ error: 'Invalid orderId' });

    try {
        const order = await prisma.customerOrderManagement.findUnique({ where: { id: orderId } });
        if (!order || order.isDeleted) return res.status(404).json({ error: 'Invoice not found' });
        if (order.isPaid) return res.status(400).json({ error: 'Invoice is already paid' });

        const nextValue = typeof req.body.approved === 'boolean'
            ? req.body.approved
            : !order.approvedForOnlinePayment;

        const updated = await prisma.customerOrderManagement.update({
            where: { id: orderId },
            data: { approvedForOnlinePayment: nextValue }
        });
        return res.json({ success: true, data: updated });
    } catch (err) {
        return next(err);
    }
}

/**
 * Resolve effective invoice-number requirement and validate against active branch / parent-organization ranges.
 * Inheritance rules:
 *  - If parent organization has invoiceNumberRequired = true, all its sub-branches require an invoice number.
 *  - If parent organization has invoiceNumberRequired = false, a sub-branch can still individually enable it.
 *  - Active invoice ranges on the sub-branch OR on its parent organization (e.g. Org range 100-150) are validated.
 *  - If no active range exists and invoiceNumberRequired is false, invoice number is not required.
 */
async function validateCustomerInvoiceNumber(prisma, { ispId, customer, fiscalYear, invoiceId, isCredit = false, checkPaidOnlyDuplicate = false, skipInvoiceRequirement = false, fallbackBranchId = null }) {
    const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
    await ensureFinanceSchemaOnce(prisma);

    const hasInvoiceId = invoiceId !== undefined && invoiceId !== null && String(invoiceId).trim() !== '';
    if (skipInvoiceRequirement && !hasInvoiceId) {
        return {
            ok: true,
            hasInvoiceId: false,
            invoiceId: null,
            invoiceNumber: null,
            matchedRange: null,
            isInvoiceRequired: false,
            activeRanges: []
        };
    }
    const rawInvoiceStr = hasInvoiceId ? String(invoiceId).trim() : '';
    const invNum = hasInvoiceId ? Number(rawInvoiceStr) : null;
    if (hasInvoiceId && (isNaN(invNum) || !isFinite(invNum))) {
        return { ok: false, error: 'Invoice number must be numeric' };
    }

    let resolvedLeadSubBranchId = customer?.lead?.subBranchId || null;
    let resolvedLeadBranchId = customer?.lead?.branchId || null;
    if (!customer?.subBranchId && !customer?.branchId && !resolvedLeadSubBranchId && !resolvedLeadBranchId && customer?.leadId) {
        const leadRow = await prisma.lead.findUnique({
            where: { id: Number(customer.leadId) },
            select: { subBranchId: true, branchId: true }
        }).catch(() => null);
        resolvedLeadSubBranchId = leadRow?.subBranchId || null;
        resolvedLeadBranchId = leadRow?.branchId || null;
    }

    const effectiveBranchId =
        customer?.subBranchId ||
        resolvedLeadSubBranchId ||
        customer?.branchId ||
        resolvedLeadBranchId ||
        fallbackBranchId ||
        null;

    // Walk full branch -> parent -> organization hierarchy (up to 5 levels)
    const hierarchyBranches = [];
    const visitedBranchIds = new Set();
    let cursorId = effectiveBranchId ? Number(effectiveBranchId) : null;
    while (cursorId && !visitedBranchIds.has(cursorId) && hierarchyBranches.length < 5) {
        visitedBranchIds.add(cursorId);
        const node = await prisma.branch.findFirst({
            where: { id: cursorId, ispId, isDeleted: false },
            select: {
                id: true,
                name: true,
                parentId: true,
                receiptRequired: true,
                invoiceNumberRequired: true
            }
        });
        if (!node) break;
        hierarchyBranches.push(node);
        cursorId = node.parentId ? Number(node.parentId) : null;
    }

    const branch = hierarchyBranches[0] || null;
    const parentBranch = hierarchyBranches[1] || null;
    const candidateBranchIds = Array.from(
        new Set([
            customer?.subBranchId,
            customer?.branchId,
            resolvedLeadSubBranchId,
            resolvedLeadBranchId,
            ...hierarchyBranches.map(b => b.id)
        ].filter(Boolean).map(Number))
    );

    const activeRanges = candidateBranchIds.length > 0
        ? await prisma.branchInvoiceRange.findMany({
            where: {
                branchId: { in: candidateBranchIds },
                fiscalYearId: fiscalYear.id,
                isActive: true
            },
            orderBy: { id: 'desc' }
        })
        : [];

    // Determine whether invoice number is required for this branch / parent / organization hierarchy.
    // Note: in Prisma schema & Branch Controls UI, `invoiceNumberRequired` defaults to `true` (`!== false`).
    // If enabled on ANY node in the hierarchy (branch, parent branch, or parent organization), an invoice
    // number is strictly mandatory EVEN WHEN no BranchInvoiceRange has been configured yet!
    let isInvoiceRequired = false;
    if (!isCredit && hierarchyBranches.length > 0) {
        isInvoiceRequired = hierarchyBranches.some(
            (node) => node.invoiceNumberRequired !== false || node.receiptRequired === true
        );
    }

    if (!isCredit && isInvoiceRequired && !hasInvoiceId) {
        return {
            ok: false,
            error: `Invoice number is required for ${branch?.name || 'this branch'}. Please enter a valid invoice number.`
        };
    }

    let matchedRange = null;
    if (hasInvoiceId) {
        const duplicateWhere = {
            invoiceId: rawInvoiceStr,
            fiscalYearId: fiscalYear.id,
            isDeleted: false,
            customer: { ispId },
            ...(checkPaidOnlyDuplicate ? { OR: [{ isPaid: true }, { paymentId: 'CANCELLED' }, { isActive: false }] } : {})
        };
        const existingInvoice = await prisma.customerOrderManagement.findFirst({
            where: duplicateWhere,
            include: {
                customer: {
                    select: {
                        id: true,
                        customerUniqueId: true,
                        lead: { select: { firstName: true, middleName: true, lastName: true } },
                        connectionUsers: {
                            where: { isDeleted: false },
                            select: { username: true },
                            orderBy: { id: 'asc' },
                            take: 1
                        }
                    }
                }
            }
        });
        if (existingInvoice) {
            const isVoided = !existingInvoice.isActive || String(existingInvoice.paymentId || '').toUpperCase() === 'CANCELLED';
            const usedUsername = existingInvoice.customer?.connectionUsers?.[0]?.username || existingInvoice.customer?.customerUniqueId || null;
            const usedFullName = [
                existingInvoice.customer?.lead?.firstName,
                existingInvoice.customer?.lead?.middleName,
                existingInvoice.customer?.lead?.lastName
            ].filter(Boolean).join(' ').trim();
            const usedByLabel = usedFullName && usedUsername && usedFullName !== usedUsername
                ? `${usedFullName} (${usedUsername})`
                : (usedUsername || usedFullName || null);

            return {
                ok: false,
                error: isVoided
                    ? `Invoice number ${rawInvoiceStr} was cancelled/voided (not freed)${usedByLabel ? ` for customer ${usedByLabel}` : ''} in this fiscal year and cannot be reused`
                    : `Invoice number ${rawInvoiceStr} is already used${usedByLabel ? ` in customer ${usedByLabel}` : ''} in this fiscal year`
            };
        }

        if (activeRanges.length > 0) {
            const subRanges = activeRanges.filter(r => Number(r.branchId) === Number(effectiveBranchId));
            const parentRanges = activeRanges.filter(r => parentBranch && Number(r.branchId) === Number(parentBranch.id));
            const orderedRanges = [...subRanges, ...parentRanges, ...activeRanges];
            matchedRange = orderedRanges.find(r => invNum >= r.rangeStart && invNum <= r.rangeEnd) || null;
            if (!matchedRange) {
                return {
                    ok: false,
                    error: `Invoice number ${rawInvoiceStr} is outside the allocated invoice range for this organization/branch and fiscal year`
                };
            }
        }
    }

    return {
        ok: true,
        hasInvoiceId,
        invoiceId: hasInvoiceId ? rawInvoiceStr : null,
        invoiceNumber: invNum,
        matchedRange,
        isInvoiceRequired,
        activeRanges
    };
}

async function assertCanConvertTrialToActive(prisma, { req, customer, subscription = null }) {
    const isTrialCustomer = !customer?.isRechargeable || Boolean(subscription?.isTrial);
    if (!isTrialCustomer) return { ok: true };

    const roleName = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
    const isGlobalOrAdmin =
        ['admin', 'isp_admin', 'administrator', 'super_admin', 'super admin', 'global admin', 'global_admin', 'global support', 'global_support', 'global manager', 'global technical', 'global marketing'].includes(roleName) ||
        roleName.startsWith('global ') ||
        roleName.startsWith('global_');
    if (isGlobalOrAdmin) {
        return { ok: true };
    }

    const masterSetting = await prisma.iSPSettings.findFirst({
        where: { ispId: req.ispId, key: 'allowBranchesConvertTrialToActive' },
        select: { value: true }
    }).catch(() => null);
    if (masterSetting && String(masterSetting.value).toLowerCase() === 'false') {
        return {
            ok: false,
            status: 403,
            error: 'Converting trial subscribers to active by branches is disabled in Master System Settings. Only an administrator or global support can recharge trial customers.'
        };
    }

    const { getBranchCreditPolicy } = require('../utils/walletHelper');
    const branchCustomer = req.branchId
        ? { ...customer, branchId: req.branchId, subBranchId: null }
        : customer;
    const branchPolicy = await getBranchCreditPolicy(prisma, { ispId: req.ispId, customer: branchCustomer });
    if (!branchPolicy.allowTrialToActive) {
        return {
            ok: false,
            status: 403,
            error: `${branchPolicy.branchName || 'This branch'} is not allowed to convert trial subscribers to active. Enable "Allow Trial to Active" in Branch Actions or contact an administrator.`
        };
    }

    return { ok: true };
}

/**
 * Shared helper to activate customer, compute/update subscription cycle & expiry,
 * link order, and sync FreeRADIUS plan group + expiration for a paid order.
 */
async function activateAndSyncPaidOrderBilling(prisma, { ispId, orderId, contextLabel = 'payment activation' }) {
    const order = await prisma.customerOrderManagement.findFirst({
        where: { id: Number(orderId), isDeleted: false, customer: { ispId: Number(ispId) } },
        include: {
            packagePrice: { include: { packagePlanDetails: { select: { planName: true } } } },
            customer: {
                include: {
                    subscribedPkg: { include: { packagePlanDetails: { select: { planName: true } } } },
                    connectionUsers: { where: { isDeleted: false } }
                }
            }
        }
    });
    if (!order || !order.customer) {
        return { synced: false, error: 'Order or customer not found' };
    }

    const customer = order.customer;
    let pkgPrice = order.packagePrice || customer.subscribedPkg || null;
    if (!pkgPrice && customer.assignedPkg) {
        pkgPrice = await prisma.packagePrice.findUnique({
            where: { id: Number(customer.assignedPkg) },
            include: { packagePlanDetails: { select: { planName: true } } }
        }).catch(() => null);
    }

    let existingSub = order.subscriptionId
        ? await prisma.customerSubscription.findUnique({ where: { id: Number(order.subscriptionId) } })
        : null;
    if (!existingSub) {
        existingSub = await prisma.customerSubscription.findFirst({
            where: { customerId: customer.id },
            orderBy: [{ isActive: 'desc' }, { id: 'desc' }]
        });
    }

    let syncedSub = existingSub;
    let syncedOrder = order;
    let planGroupName = pkgPrice?.packagePlanDetails?.planName || null;

    if (pkgPrice) {
        const durationStr = String(pkgPrice.packageDuration || '1 month').toLowerCase();
        const isShortDayPkg = /(\d+)\s*d/i.test(durationStr) && Number(durationStr.match(/(\d+)/)?.[1] || 30) <= 15;
        const existingOrderSpanDays = (order.packageStart && order.packageEnd)
            ? Math.round((new Date(order.packageEnd).getTime() - new Date(order.packageStart).getTime()) / 86400000)
            : 0;
        const orderHasFullCycleWindow = Boolean(
            order.packageStart &&
            order.packageEnd &&
            (isShortDayPkg ? existingOrderSpanDays >= 1 : existingOrderSpanDays > 10)
        );

        let planStart;
        let planEnd;

        if (orderHasFullCycleWindow && existingSub && !existingSub.isTrial && order.subscriptionId === existingSub.id) {
            planStart = new Date(order.packageStart);
            planEnd = new Date(order.packageEnd);
            if (existingSub.planEnd && new Date(existingSub.planEnd) > planEnd) {
                planEnd = new Date(existingSub.planEnd);
            }
        } else if (orderHasFullCycleWindow && !existingSub?.isTrial) {
            planStart = new Date(order.packageStart);
            planEnd = new Date(order.packageEnd);
        } else {
            const anchorDate = order.orderDate ? new Date(order.orderDate) : new Date();
            const renewalWindow = await getRenewalWindow(prisma, ispId, existingSub, anchorDate);
            planStart = renewalWindow.planStart;
            planEnd = computeExpiryFromBase(planStart, pkgPrice.packageDuration || '1 month');
            if (renewalWindow.trialDeductionDays > 0) {
                planEnd.setDate(planEnd.getDate() - renewalWindow.trialDeductionDays);
            }
        }

        const isStillValid = planEnd > new Date();

        const txResult = await prisma.$transaction(async (tx) => {
            // Deactivate any other active subscriptions on this customer
            await tx.customerSubscription.updateMany({
                where: {
                    customerId: customer.id,
                    isActive: true,
                    ...(existingSub ? { id: { not: existingSub.id } } : {})
                },
                data: { isActive: false }
            });

            let subRecord;
            if (existingSub) {
                subRecord = await tx.customerSubscription.update({
                    where: { id: existingSub.id },
                    data: {
                        package: pkgPrice.id,
                        planStart,
                        planEnd,
                        isTrial: false,
                        isActive: true,
                        isInvoicing: true,
                        graceDaysBalance: 0,
                        adminExtensionDays: 0,
                        updatedAt: new Date()
                    }
                });
            } else {
                subRecord = await tx.customerSubscription.create({
                    data: {
                        customerId: customer.id,
                        package: pkgPrice.id,
                        planStart,
                        planEnd,
                        isTrial: false,
                        isActive: true,
                        isInvoicing: true,
                        extensionCount: 0,
                        graceDaysBalance: 0,
                        compensationDays: 0,
                        adminExtensionDays: 0
                    }
                });
            }

            const updOrd = await tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    subscriptionId: subRecord.id,
                    package: pkgPrice.id,
                    packageStart: planStart,
                    packageEnd: planEnd,
                    updatedAt: new Date()
                }
            });

            await tx.customer.update({
                where: { id: customer.id },
                data: {
                    subscribedPkgId: pkgPrice.id,
                    assignedPkg: pkgPrice.id,
                    isRechargeable: true,
                    status: isStillValid ? 'active' : 'inactive',
                    onboardStatus: 'fully_onboarded'
                }
            });

            await tx.customerServiceConnection.updateMany({
                where: { customerId: customer.id },
                data: { status: isStillValid ? 'active' : 'inactive' }
            });
            await tx.connectionUser.updateMany({
                where: { customerId: customer.id, isDeleted: false },
                data: { isActive: true }
            });

            return { subRecord, updOrd };
        });

        syncedSub = txResult.subRecord;
        syncedOrder = txResult.updOrd;
    } else if (existingSub) {
        await prisma.$transaction(async (tx) => {
            await tx.customerSubscription.update({
                where: { id: existingSub.id },
                data: { isActive: true, isTrial: false, updatedAt: new Date() }
            });
            await tx.customer.update({
                where: { id: customer.id },
                data: { status: 'active', isRechargeable: true, onboardStatus: 'fully_onboarded' }
            });
            await tx.customerServiceConnection.updateMany({
                where: { customerId: customer.id },
                data: { status: 'active' }
            });
            await tx.connectionUser.updateMany({
                where: { customerId: customer.id, isDeleted: false },
                data: { isActive: true }
            });
        });
    }

    const pppUsers = await prisma.connectionUser.findMany({
        where: { customerId: customer.id, isDeleted: false, isActive: true },
        select: { username: true, isActive: true, isDeleted: true }
    }).catch(() => []);

    if (syncedSub?.planEnd && pppUsers.length > 0) {
        await syncRadiusExpirationAndDisconnect(
            ispId,
            pppUsers,
            syncedSub.planEnd,
            contextLabel,
            planGroupName
        );
    }

    return {
        synced: true,
        order: syncedOrder,
        subscription: syncedSub,
        planGroupName
    };
}

/**
 * Sync Billing & Subscription for an already-paid (or stuck trial) order:
 * POST /billing/orders/:orderId/sync-billing
 */
async function syncOrderBilling(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    if (!orderId || isNaN(orderId)) {
        return res.status(400).json({ error: 'Valid orderId is required' });
    }

    try {
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: {
                    ispId: req.ispId,
                    ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
                }
            },
            include: {
                customer: { select: { id: true, branchId: true, subBranchId: true, isRechargeable: true } },
                subscription: { select: { id: true, isTrial: true } }
            }
        });

        if (!order) return res.status(404).json({ error: 'Invoice not found or access denied' });
        if (!order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED') {
            return res.status(400).json({ error: 'Cannot sync billing for a cancelled invoice' });
        }
        if (!order.isPaid) {
            return res.status(400).json({ error: 'Only paid invoices can sync & activate billing. Please mark the invoice as paid first.' });
        }

        const trialCheck = await assertCanConvertTrialToActive(prisma, {
            req,
            customer: order.customer,
            subscription: order.subscription
        });
        if (!trialCheck.ok) {
            return res.status(trialCheck.status || 403).json({ error: trialCheck.error });
        }

        const syncRes = await activateAndSyncPaidOrderBilling(prisma, {
            ispId: req.ispId,
            orderId: order.id,
            contextLabel: 'manual invoice billing sync'
        });
        if (!syncRes.synced) {
            return res.status(400).json({ error: syncRes.error || 'Failed to sync billing' });
        }

        await syncPaidOrderAccounting(prisma, req.ispId, order.id);

        await logAudit(prisma, req.user?.id, 'ORDER_BILLING_SYNCED', {
            orderId: order.id,
            customerId: order.customer.id,
            subscriptionId: syncRes.subscription?.id || null,
            planEnd: syncRes.subscription?.planEnd || null,
            planGroupName: syncRes.planGroupName || null
        }, req).catch(() => { });

        return res.json({
            success: true,
            message: 'Customer status, package, expiration date, and FreeRADIUS synced successfully',
            order: syncRes.order,
            subscription: syncRes.subscription
        });
    } catch (err) {
        next(err);
    }
}

/**
 * 100% Settlement for First Invoice Only (sets all items & total to 0, activates subscription,
 * requires mandatory note, and explicitly does NOT send invoice to Accounting).
 * Default allowed for Admin/SuperAdmin; assignable via special permission `finance_first_invoice_full_settlement`.
 */
async function fullSettleFirstInvoice(req, res, next) {
    const prisma = req.prisma;
    const orderId = Number(req.params.orderId || req.body.orderId);
    const reason = String(req.body.reason || req.body.note || '').trim();

    if (isNaN(orderId)) {
        return res.status(400).json({ error: 'Invalid orderId' });
    }
    if (reason.length < 3) {
        return res.status(400).json({ error: 'A mandatory reason/note (at least 3 characters) is required for 100% settlement.' });
    }

    try {
        const order = await prisma.customerOrderManagement.findFirst({
            where: { id: orderId, isDeleted: false, customer: { ispId: Number(req.ispId) } },
            include: {
                items: true,
                customer: {
                    include: {
                        branch: true,
                        subBranch: true,
                        lead: { select: { firstName: true, middleName: true, lastName: true } }
                    }
                }
            }
        });

        if (!order) {
            return res.status(404).json({ error: 'Invoice / order not found' });
        }
        if (order.isPaid) {
            return res.status(400).json({ error: 'This invoice is already paid.' });
        }
        if (order.isActive === false) {
            return res.status(400).json({ error: 'Cannot settle a cancelled or inactive invoice.' });
        }

        // Verify this is the customer's FIRST active non-deleted invoice (not a renewal)
        const earlierOrder = await prisma.customerOrderManagement.findFirst({
            where: {
                customerId: order.customerId,
                isDeleted: false,
                isActive: true,
                id: { lt: order.id }
            },
            select: { id: true }
        });
        if (earlierOrder) {
            return res.status(400).json({
                error: '100% Settlement is only allowed on the customer\'s first invoice (not on renewal invoices).'
            });
        }

        const previousTotal = Number(order.totalAmount || 0);
        const actorLabel = req.user?.name || req.user?.email || `User #${req.user?.id || 'system'}`;

        const settledOrder = await prisma.$transaction(async (tx) => {
            // Set all items to 0 (and remove Taxes & VAT line)
            for (const item of (order.items || [])) {
                if (isTaxLineItem(item.itemName)) {
                    await tx.orderDetail.delete({ where: { id: item.id } });
                } else {
                    await tx.orderDetail.update({
                        where: { id: item.id },
                        data: { itemPrice: 0 }
                    });
                }
            }

            const updated = await tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    totalAmount: 0,
                    isPaid: true,
                    paymentId: '100% Settlement (No Accounting)',
                    accountingSyncError: 'Skipped: 100% First-Invoice Settlement (No Accounting Sync)'
                },
                include: { items: true }
            });

            if (tx.customerNote) {
                await tx.customerNote.create({
                    data: {
                        customerId: order.customerId,
                        ispId: Number(req.ispId),
                        createdById: req.user?.id ? Number(req.user.id) : null,
                        content: `[100% First-Invoice Settlement] Invoice #${order.invoiceId || order.id} settled to NPR 0 (Previous Total: NPR ${previousTotal.toLocaleString()}). Not sent to Accounting. Reason: ${reason} — Settled by: ${actorLabel}`
                    }
                }).catch(() => { });
            }

            await logAudit(tx, req.user?.id, 'FIRST_INVOICE_100_PERCENT_SETTLEMENT', {
                orderId: order.id,
                invoiceId: order.invoiceId || `INV-${order.id}`,
                customerId: order.customerId,
                previousTotal,
                settledTotal: 0,
                reason,
                sentToAccounting: false
            }, req);

            return updated;
        });

        // Activate customer subscription & sync RADIUS (explicitly NO accounting sync!)
        let activationResult = null;
        try {
            activationResult = await activateAndSyncPaidOrderBilling(prisma, {
                ispId: req.ispId,
                orderId: order.id,
                contextLabel: 'first invoice 100% settlement'
            });
        } catch (actErr) {
            console.warn('[100% SETTLEMENT] Activation/RADIUS sync warning:', actErr?.message);
        }

        return res.json({
            success: true,
            message: 'First invoice settled to NPR 0 (100% Settlement) and customer activated. Not sent to Accounting.',
            order: settledOrder,
            activation: activationResult,
            sentToAccounting: false
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Pay an arbitrary order with invoice ID validation
 */
async function payOrder(req, res, next) {
    const prisma = req.prisma;
    const orderId = req.params.orderId || req.body.orderId;
    const { invoiceId, paymentMethod, amount, fiscalYearId, paymentMethodId } = req.body;

    try {
        const order = await prisma.customerOrderManagement.findUnique({
            where: { id: Number(orderId) }
        });

        if (!order) return res.status(404).json({ error: 'Order not found' });
        if (order.isPaid) return res.status(400).json({ error: 'Order already paid' });

        const customer = await prisma.customer.findFirst({
            where: {
                id: order.customerId,
                ispId: req.ispId,
                isDeleted: false,
                ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
            },
            select: {
                id: true,
                leadId: true,
                branchId: true,
                subBranchId: true,
                isFree: true,
                isRechargeable: true,
                customerUniqueId: true,
                lead: { select: { firstName: true, lastName: true, branchId: true, subBranchId: true } }
            }
        });

        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        const orderSub = order.subscriptionId
            ? await prisma.customerSubscription.findUnique({ where: { id: order.subscriptionId }, select: { isTrial: true } })
            : await prisma.customerSubscription.findFirst({ where: { customerId: customer.id }, orderBy: [{ isActive: 'desc' }, { id: 'desc' }], select: { isTrial: true } });
        const trialCheck = await assertCanConvertTrialToActive(prisma, { req, customer, subscription: orderSub });
        if (!trialCheck.ok) {
            return res.status(trialCheck.status || 403).json({ error: trialCheck.error });
        }

        if (amount === undefined || amount === null) {
            return res.status(400).json({ error: 'Payment amount is required for validation' });
        }
        if (Number(amount) !== Number(order.totalAmount)) {
            return res.status(400).json({ error: `Incorrect payment amount. Expected: ${order.totalAmount}, Received: ${amount}` });
        }

        const fiscalYear = await resolveActiveFiscalYear(prisma, req.ispId, fiscalYearId);
        if (!fiscalYear) return res.status(400).json({ error: 'Select the fiscal year that is active for the current date' });

        const paymentMethodRecord = paymentMethodId
            ? await prisma.billingPaymentMethod.findUnique({ where: { id: Number(paymentMethodId) } })
            : null;

        const isZeroChargeOrder = Boolean(customer.isFree) || Number(order.totalAmount || 0) === 0;
        const invValidation = await validateCustomerInvoiceNumber(prisma, {
            ispId: req.ispId,
            customer,
            fiscalYear,
            invoiceId: isZeroChargeOrder ? null : invoiceId,
            isCredit: false,
            checkPaidOnlyDuplicate: true,
            skipInvoiceRequirement: isZeroChargeOrder,
            fallbackBranchId: req.branchId || req.selectedBranchId || null
        });
        if (!invValidation.ok) {
            return res.status(400).json({ error: invValidation.error });
        }
        const hasInvoiceId = invValidation.hasInvoiceId;

        const {
            ensureWalletSchemaBeforeTx,
            validateAndDeductWalletForRecharge,
            hasCreditOrderWalletDeduction
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);

        const customerFullName = customer.lead
            ? `${customer.lead.firstName || ''} ${customer.lead.lastName || ''}`.trim()
            : (customer.customerUniqueId || `Customer #${customer.id}`);
        const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;
        const payMethodCode = paymentMethodRecord ? paymentMethodRecord.code : (paymentMethod || 'CASH');

        const { updatedOrder, walletDeduction } = await prisma.$transaction(async (tx) => {
            const alreadyDeductedOnCredit = await hasCreditOrderWalletDeduction(tx, { ispId: req.ispId, orderId: order.id });
            const walletDeduction = (alreadyDeductedOnCredit || Number(order.totalAmount || 0) <= 0)
                ? { skipped: true, reason: alreadyDeductedOnCredit ? 'ALREADY_DEDUCTED_ON_CREDIT' : 'ZERO_AMOUNT', amount: 0 }
                : await validateAndDeductWalletForRecharge(tx, {
                    ispId: req.ispId,
                    customer,
                    orderId: order.id,
                    amount: Number(order.totalAmount || 0),
                    paymentMethod: payMethodCode,
                    referenceNumber: hasInvoiceId ? invoiceId.toString() : (order.invoiceId || `ORD-${order.id}`),
                    notes: `Invoice #${order.id} payment for ${customerFullName}${customer.customerUniqueId ? ` (${customer.customerUniqueId})` : ''}`,
                    performedById: req.user?.id || null,
                    performedByName: performerName
                });

            if (invValidation.matchedRange && invValidation.invoiceNumber >= invValidation.matchedRange.current) {
                await tx.branchInvoiceRange.update({
                    where: { id: invValidation.matchedRange.id },
                    data: { current: invValidation.invoiceNumber + 1, updatedAt: new Date() }
                }).catch(() => { });
            }

            const updatedOrder = await tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    isPaid: true,
                    invoiceId: hasInvoiceId ? invoiceId.toString() : order.invoiceId,
                    paymentId: payMethodCode,
                    fiscalYearId: fiscalYear.id,
                    paymentMethodId: paymentMethodRecord ? paymentMethodRecord.id : undefined,
                    updatedAt: new Date()
                }
            });

            return { updatedOrder, walletDeduction };
        });

        // Full billing & RADIUS activation (converts trial -> active, sets subscribedPkgId/isRechargeable, updates planStart/planEnd & syncs FreeRADIUS group + Expiration)
        const syncRes = await activateAndSyncPaidOrderBilling(prisma, {
            ispId: req.ispId,
            orderId: updatedOrder.id,
            contextLabel: 'payment approval'
        });

        await syncPaidOrderAccounting(prisma, req.ispId, updatedOrder.id);

        res.json({ ...(syncRes.order || updatedOrder), subscription: syncRes.subscription || null, walletDeduction });
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        next(err);
    }
}

/**
 * Renew a subscription
 */
async function renewSubscription(req, res, next) {
    const prisma = req.prisma;
    const { customerId, packageId, invoiceId, amount, fiscalYearId, paymentMethodId, invoiceType, discountType, discountValue, discountReason } = req.body;
    const isCredit = String(invoiceType || 'cash').trim().toLowerCase() === 'credit';

    try {
        const subscription = await prisma.customerSubscription.findFirst({
            where: { customerId: Number(customerId), isActive: true }
        });

        if (!subscription) return res.status(404).json({ error: 'Active subscription not found' });

        const pkgPrice = await prisma.packagePrice.findUnique({
            where: { id: Number(packageId) },
            include: {
                packagePlanDetails: { select: { planName: true, isActive: true, allowRenew: true } },
                oneTimeCharges: { where: { isDeleted: false, isRenewal: true } }
            }
        });

        if (!pkgPrice || pkgPrice.isDeleted || !pkgPrice.isActive || pkgPrice.ispId !== req.ispId) return res.status(404).json({ error: 'Package Price not found' });
        if (pkgPrice.packagePlanDetails?.isActive === false) return res.status(400).json({ error: 'Selected internet plan is inactive and cannot be renewed.' });
        if (pkgPrice.packagePlanDetails?.allowRenew === false) return res.status(400).json({ error: 'Renewal is disabled (Allow Renew = No) for this internet plan.' });

        const customer = await prisma.customer.findFirst({
            where: {
                id: Number(customerId),
                ispId: req.ispId,
                isDeleted: false,
                ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
            },
            include: {
                lead: true,
                subscribedPkg: {
                    select: {
                        id: true,
                        planId: true,
                        packagePlanDetails: {
                            select: { upgradePlanIds: true }
                        }
                    }
                }
            }
        });

        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        // Prevent changing internet plan during renewal unless user has sub_quick_package_change permission
        const currentPlanId = Number(customer.subscribedPkg?.planId || 0);
        if (currentPlanId > 0 && Number(pkgPrice.planId) !== currentPlanId && Number(pkgPrice.id) !== Number(customer.subscribedPkgId)) {
            const rawUpgradeIds = customer.subscribedPkg?.packagePlanDetails?.upgradePlanIds;
            const allowedUpgradeIds = customer.isRechargeable && Array.isArray(rawUpgradeIds)
                ? rawUpgradeIds.map(Number).filter(id => id > 0)
                : [];
            if (!allowedUpgradeIds.includes(Number(pkgPrice.planId))) {
                const roleStr = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').trim().toLowerCase();
                const isAdmin = ['admin', 'isp_admin', 'administrator', 'super_admin', 'super admin', 'global admin', 'global_admin'].includes(roleStr);
                const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
                const denied = Array.isArray(req.user?.deniedPermissions) ? req.user.deniedPermissions : [];
                const canChangePlan = isAdmin || (perms.includes('sub_quick_package_change') && !denied.includes('sub_quick_package_change'));
                if (!canChangePlan) {
                    return res.status(403).json({
                        error: 'Your role does not have permission to change the customer plan during renewal.'
                    });
                }
            }
        }

        if (packageId) {
            const trialCheck = await assertCanConvertTrialToActive(prisma, { req, customer, subscription });
            if (!trialCheck.ok) {
                return res.status(trialCheck.status || 403).json({ error: trialCheck.error });
            }
        }

        const packageBranchId = customer.subBranchId || customer.branchId;
        if (packageBranchId) {
            const assigned = await prisma.packagePlanBranch.findUnique({
                where: { packagePlanId_branchId: { packagePlanId: pkgPrice.planId, branchId: Number(packageBranchId) } }
            });
            if (!assigned) return res.status(400).json({ error: 'Package is not assigned to this customer branch' });
        }

        const fiscalYear = await resolveActiveFiscalYear(prisma, req.ispId, fiscalYearId);
        if (!fiscalYear) return res.status(400).json({ error: 'Select the fiscal year that is active for the current date' });

        const newPackageAmount = pkgPrice.initialTotalWithTax !== null && pkgPrice.initialTotalWithTax !== undefined
            ? Number(pkgPrice.initialTotalWithTax)
            : Number(pkgPrice.price || 0);
        const renewalAmount = pkgPrice.renewAmountWithTax !== null && pkgPrice.renewAmountWithTax !== undefined
            ? Number(pkgPrice.renewAmountWithTax)
            : Number(pkgPrice.price || 0);
        const baseAmount = customer.isFree ? 0 : (customer.isRechargeable ? renewalAmount : newPackageAmount);

        // Calculate discount if provided
        let discountAmount = 0;
        let discountLabel = '';
        const parsedDiscount = parseFloat(discountValue);

        if (!customer.isFree && !isNaN(parsedDiscount) && parsedDiscount > 0) {
            if (discountType === 'percentage') {
                if (parsedDiscount > 100) {
                    return res.status(400).json({ error: 'Percentage discount cannot exceed 100%' });
                }
                discountAmount = Math.round((baseAmount * parsedDiscount) / 100 * 100) / 100;
                discountLabel = discountReason?.trim()
                    ? `${discountReason.trim()} (${parsedDiscount}%)`
                    : `Renewal Discount (${parsedDiscount}%)`;
            } else {
                discountAmount = Math.min(baseAmount, Math.round(parsedDiscount * 100) / 100);
                discountLabel = discountReason?.trim()
                    ? `${discountReason.trim()} (Flat NPR ${discountAmount})`
                    : `Renewal Discount (Flat NPR ${discountAmount})`;
            }
        }

        // Enforce branch discount cap first (if set on branch), otherwise role discount cap
        if (!customer.isFree && discountAmount > 0) {
            const limitCheck = await validateBranchDiscountLimits(prisma, req, customer.id, discountAmount, baseAmount);
            if (!limitCheck.ok) {
                return res.status(limitCheck.status).json(limitCheck.body);
            }
        }

        const expectedAmount = Math.max(0, Math.round((baseAmount - discountAmount) * 100) / 100);
        const isZeroCharge = Boolean(customer.isFree) || (baseAmount > 0 && expectedAmount === 0);

        const paymentMethod = (!isCredit && paymentMethodId) ? await prisma.billingPaymentMethod.findFirst({
            where: { id: Number(paymentMethodId), ispId: req.ispId, isEnabled: true }
        }) : null;
        if (!isCredit && !isZeroCharge && !paymentMethod) {
            return res.status(400).json({ error: 'Select an enabled payment method' });
        }

        const invValidation = await validateCustomerInvoiceNumber(prisma, {
            ispId: req.ispId,
            customer,
            fiscalYear,
            invoiceId: isZeroCharge ? null : invoiceId,
            isCredit,
            checkPaidOnlyDuplicate: false,
            skipInvoiceRequirement: isZeroCharge,
            fallbackBranchId: req.branchId || req.selectedBranchId || null
        });
        if (!invValidation.ok) {
            return res.status(400).json({ error: invValidation.error });
        }

        // Amount validation
        if (amount !== undefined && amount !== null) {
            if (Number(amount) !== Number(expectedAmount)) {
                return res.status(400).json({ error: `Incorrect payment amount. Expected: ${expectedAmount}, Received: ${amount}` });
            }
        }

        let invoiceRange = invValidation.matchedRange;

        const renewalWindow = await getRenewalWindow(prisma, req.ispId, subscription);
        const planStart = renewalWindow.planStart;
        const planEnd = computeExpiryFromBase(planStart, pkgPrice.packageDuration);
        if (renewalWindow.trialDeductionDays > 0) planEnd.setDate(planEnd.getDate() - renewalWindow.trialDeductionDays);

        const {
            ensureWalletSchemaBeforeTx,
            validateAndDeductWalletForRecharge,
            getBranchCreditPolicy
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);

        const branchPolicy = await getBranchCreditPolicy(prisma, { ispId: req.ispId, customer });
        if (isCredit && !isZeroCharge && !branchPolicy.allowCredit) {
            return res.status(403).json({
                error: `Credit / unpaid recharge is disabled for ${branchPolicy.branchName || 'this branch'}. Please select Cash or another paid payment mode.`
            });
        }

        const finalChargeAmount = amount !== undefined ? Number(amount) : expectedAmount;
        const customerFullName = customer.lead
            ? `${customer.lead.firstName || ''} ${customer.lead.lastName || ''}`.trim()
            : (customer.customerUniqueId || `Customer #${customer.id}`);
        const planTitle = pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Package Renewal';
        const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

        const { created: newSub, createdOrderId, walletDeduction } = await prisma.$transaction(async (tx) => {
            // End old sub
            await tx.customerSubscription.update({
                where: { id: subscription.id },
                data: { isActive: false }
            });

            // Create new sub
            const created = await tx.customerSubscription.create({
                data: {
                    customerId: Number(customerId),
                    package: pkgPrice.id,
                    planStart,
                    planEnd,
                    isTrial: false,
                    isActive: true,
                    isInvoicing: true,
                    extensionCount: 0,
                    graceDaysBalance: 0,
                    compensationDays: 0,
                    adminExtensionDays: 0,
                }
            });

            // Create order for renewal/initial recharge using exact Package Creation add-on items & addonPricesJson
            const basePrice = customer.isFree ? 0 : (pkgPrice.price || 0);
            const configuredPkgItems = customer.isFree
                ? []
                : await resolvePackageLineItemsFromConfig(tx, pkgPrice, {
                    isRenewal: Boolean(customer.isRechargeable),
                    dropWireMeters: Number(customer.dropWireMeters || 0),
                    isFree: Boolean(customer.isFree)
                });
            const orderItems = [];
            if (configuredPkgItems.length > 0) {
                orderItems.push(...configuredPkgItems.map(it => ({
                    itemName: it.itemName,
                    referenceId: it.referenceId,
                    itemPrice: it.itemPrice
                })));
            } else {
                orderItems.push({
                    itemName: pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Package Renewal',
                    referenceId: pkgPrice.referenceId,
                    itemPrice: basePrice
                });
            }
            if (discountAmount > 0) {
                const grossNonTax = orderItems.reduce((sum, item) => sum + Math.max(0, Number(item.itemPrice || 0)), 0);
                const itemDiscount = isZeroCharge ? grossNonTax : discountAmount;
                orderItems.push({
                    itemName: discountLabel,
                    referenceId: 'DISCOUNT',
                    itemPrice: -itemDiscount
                });
            }
            const finalOrderTotal = isZeroCharge ? 0 : finalChargeAmount;
            const nonTaxSum = orderItems.reduce((sum, item) => sum + Number(item.itemPrice || 0), 0);
            const taxRemainder = isZeroCharge ? 0 : Math.max(0, Math.round((finalOrderTotal - nonTaxSum) * 100) / 100);
            if (!customer.isFree && !isZeroCharge && taxRemainder > 0) {
                orderItems.push({
                    itemName: 'Taxes & VAT',
                    referenceId: null,
                    itemPrice: taxRemainder
                });
            }

            const createdOrder = await tx.customerOrderManagement.create({
                data: {
                    customerId: Number(customerId),
                    subscriptionId: created.id,
                    package: pkgPrice.id,
                    orderDate: new Date(),
                    packageStart: planStart,
                    packageEnd: planEnd,
                    totalAmount: finalOrderTotal,
                    isPaid: !isCredit || isZeroCharge,
                    isActive: true,
                    invoiceId: !isCredit && !isZeroCharge && invoiceId ? String(invoiceId) : null,
                    paymentId: isZeroCharge ? (customer.isFree ? 'FREE' : 'DISCOUNT_100') : (isCredit ? 'CREDIT' : (paymentMethod ? paymentMethod.code : 'CASH')),
                    fiscalYearId: fiscalYear.id,
                    paymentMethodId: isCredit || isZeroCharge ? null : (paymentMethod ? paymentMethod.id : null),
                    updatedAt: new Date(),
                    items: {
                        create: orderItems.map(i => ({
                            itemName: i.itemName,
                            referenceId: i.referenceId,
                            itemPrice: i.itemPrice
                        }))
                    }
                }
            });

            let walletDeduction = null;
            const shouldDeductWallet = !isZeroCharge && !customer.isFree && finalOrderTotal > 0 && (!isCredit || branchPolicy.deductBalanceOnCredit);
            if (shouldDeductWallet) {
                walletDeduction = await validateAndDeductWalletForRecharge(tx, {
                    ispId: req.ispId,
                    customer,
                    orderId: createdOrder.id,
                    amount: finalOrderTotal,
                    paymentMethod: isCredit ? 'CREDIT' : (paymentMethod?.code || 'CASH'),
                    referenceNumber: isCredit
                        ? `CREDIT-ORD-${createdOrder.id}`
                        : (invoiceId ? String(invoiceId) : `RENEW-${customer.id}`),
                    notes: `${isCredit ? 'Credit ' : ''}Recharge (${planTitle}) for ${customerFullName}${customer.customerUniqueId ? ` (${customer.customerUniqueId})` : ''}`,
                    performedById: req.user?.id || null,
                    performedByName: performerName
                });
            }
            if (invoiceRange && invoiceId) {
                await tx.branchInvoiceRange.update({
                    where: { id: invoiceRange.id },
                    data: { current: Math.max(Number(invoiceRange.current), Number(invoiceId) + 1), updatedAt: new Date() }
                });
            }

            await tx.customer.update({
                where: { id: customer.id },
                data: {
                    subscribedPkgId: pkgPrice.id,
                    assignedPkg: pkgPrice.id,
                    isRechargeable: true,
                    status: 'active',
                    onboardStatus: 'fully_onboarded'
                }
            });

            await tx.customerServiceConnection.updateMany({
                where: { customerId: customer.id },
                data: { status: 'active' }
            });
            await tx.connectionUser.updateMany({
                where: { customerId: customer.id, isDeleted: false },
                data: { isActive: true }
            });

            return { created, createdOrderId: createdOrder.id, walletDeduction };
        });

        if (createdOrderId) {
            await syncPaidOrderAccounting(prisma, req.ispId, createdOrderId);
        }

        // Sync with FreeRADIUS immediately after successful renewal
        const pppUsers = await prisma.connectionUser.findMany({
            where: { customerId: Number(customerId), isDeleted: false, isActive: true },
            select: { username: true }
        }).catch(() => []);

        if (pppUsers.length > 0) {
            const renewedPlanGroup = pkgPrice.packagePlanDetails?.planName || null;
            await syncRadiusExpirationAndDisconnect(req.ispId, pppUsers, planEnd, 'subscription renewal', renewedPlanGroup);
        }

        // Trigger Recharge Successful Email & SMS notifications
        try {
            const isp = await prisma.iSP.findUnique({ where: { id: req.ispId } });
            const ispName = isp?.companyName || isp?.name || 'ISP';
            const customerName = customer.lead ? `${customer.lead.firstName || ''} ${customer.lead.lastName || ''}`.trim() : 'Customer';

            const customerTemplateData = {
                ispName,
                customerName,
                customerUniqueId: customer.customerUniqueId || `CUST-${customer.id}`,
                packageName: pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Package',
                amount: amount !== undefined ? Number(amount) : expectedAmount,
                expiryDate: planEnd.toLocaleDateString(),
                planEnd: planEnd.toLocaleDateString(),
                phoneNumber: customer.lead?.phoneNumber || ''
            };

            if (customer.lead?.email) {
                const { enqueueJob } = require('../utils/backgroundQueue');
                enqueueJob(`recharge email for customer ${customer.id}`, async () => {
                    const mailHelper = require('../utils/mailHelper');
                    const { renderTemplate, textToHtml } = require('../utils/templateHelper');
                    const rendered = await renderTemplate(req.ispId, 'EMAIL', 'recharge_success', customerTemplateData, {
                        subject: 'Recharge Successful',
                        body: `Dear ${customerName},\n\nYour recharge was successful.\n\nPackage: ${customerTemplateData.packageName}\nAmount: ${customerTemplateData.amount}\nValid Until: ${customerTemplateData.expiryDate}\n\nThank you,\n${ispName}`
                    }, prisma);
                    await mailHelper.sendMail(req.ispId, {
                        to: customer.lead.email,
                        subject: rendered.subject,
                        html: textToHtml(rendered.body)
                    }, { ignoreNotificationSetting: true });
                });
            }

            if (customer.lead?.phoneNumber) {
                try {
                    console.log('[billing.controller] Dispatching recharge_success SMS', {
                        ispId: req.ispId,
                        customerId: customer.id,
                        phone: customer.lead.phoneNumber,
                        amount: customerTemplateData.amount
                    });
                    const smsHelper = require('../utils/smsHelper');
                    const smsResult = await smsHelper.sendEventSms(req.ispId, 'recharge_success', customerTemplateData);
                    if (!smsResult?.success) {
                        console.warn('[billing.controller] recharge_success SMS was not accepted by provider', {
                            ispId: req.ispId,
                            customerId: customer.id,
                            phone: customer.lead.phoneNumber,
                            result: smsResult
                        });
                    } else {
                        console.log('[billing.controller] recharge_success SMS dispatch finished', {
                            ispId: req.ispId,
                            customerId: customer.id,
                            phone: customer.lead.phoneNumber,
                            result: smsResult
                        });
                    }
                } catch (smsErr) {
                    console.error('Failed to send recharge success SMS:', smsErr.message);
                }
            }
        } catch (notifErr) {
            console.error('Recharge notification dispatch error:', notifErr.message);
        }

        res.json({ success: true, subscription: newSub, walletDeduction });
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        next(err);
    }
}

/**
 * Generate Manual Invoice
 */
async function generateManualInvoice(req, res, next) {
    const prisma = req.prisma;
    const { customerId, items, description } = req.body; // items: [{itemName, itemPrice}]

    try {
        if (!items || items.length === 0) return res.status(400).json({ error: 'Items required' });

        const customer = await prisma.customer.findFirst({
            where: {
                id: Number(customerId),
                ispId: req.ispId,
                isDeleted: false,
                ...(req.branchId ? { branchId: req.branchId } : {})
            }
        });
        if (!customer) return res.status(404).json({ error: 'Customer not found or access denied' });

        const hasNegativeItem = items.some(i => Number(i?.itemPrice || 0) < 0);
        if (hasNegativeItem) {
            const positiveBase = items
                .filter(i => Number(i?.itemPrice || 0) > 0)
                .reduce((sum, i) => sum + Number(i.itemPrice || 0), 0);
            const totalNeg = items
                .filter(i => Number(i?.itemPrice || 0) < 0)
                .reduce((sum, i) => sum + Math.abs(Number(i.itemPrice || 0)), 0);
            const limitCheck = await validateBranchDiscountLimits(prisma, req, customer.id, totalNeg, positiveBase);
            if (!limitCheck.ok) {
                return res.status(limitCheck.status).json(limitCheck.body);
            }
        }

        const totalAmount = items.reduce((sum, i) => sum + parseFloat(i.itemPrice || 0), 0);

        const newOrder = await prisma.$transaction(async (tx) => {
            const allocated = await allocateNextBranchInvoiceNumber(tx, {
                ispId: req.ispId,
                customerId: Number(customerId)
            });
            return tx.customerOrderManagement.create({
                data: {
                    customer: { connect: { id: Number(customerId) } },
                    orderDate: new Date(),
                    totalAmount,
                    isPaid: false,
                    isActive: true,
                    ...(allocated.invoiceId ? { invoiceId: allocated.invoiceId } : {}),
                    ...(allocated.fiscalYearId ? { fiscalYearId: allocated.fiscalYearId } : {}),
                    items: {
                        create: items.map(i => ({
                            itemName: i.itemName,
                            itemPrice: parseFloat(i.itemPrice)
                        }))
                    }
                },
                include: { items: true }
            });
        });

        res.json(newOrder);
    } catch (err) {
        next(err);
    }
}

async function getBillingStats(req, res, next) {
    const prisma = req.prisma;
    try {
        const now = new Date();
        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(now.getMonth() - 5);
        sixMonthsAgo.setDate(1);

        const branchFilter = await getBranchFilter(req);
        const customerWhere = {
            ispId: req.ispId,
            ...(branchFilter || {})
        };

        const orders = await prisma.customerOrderManagement.findMany({
            where: {
                isPaid: true,
                isDeleted: false,
                isActive: true,
                orderDate: { gte: sixMonthsAgo },
                customer: customerWhere
            },
            select: {
                totalAmount: true,
                orderDate: true
            }
        });

        // Group by month
        const monthlyStats = {};
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

        for (let i = 0; i < 6; i++) {
            const d = new Date();
            d.setMonth(now.getMonth() - i);
            const monthName = months[d.getMonth()];
            monthlyStats[monthName] = { revenue: 0, expenses: 0 }; // We don't have expenses yet, but keeping structure
        }

        orders.forEach(order => {
            const monthName = months[new Date(order.orderDate).getMonth()];
            if (monthlyStats[monthName]) {
                monthlyStats[monthName].revenue += order.totalAmount;
                // Dummy expenses for visualization (e.g., 60% of revenue)
                monthlyStats[monthName].expenses += order.totalAmount * 0.6;
            }
        });

        const formattedStats = Object.keys(monthlyStats).map(month => ({
            month,
            revenue: monthlyStats[month].revenue,
            expenses: monthlyStats[month].expenses
        })).reverse();

        res.json(formattedStats);
    } catch (err) {
        next(err);
    }
}

/**
 * List Invoices (paid/unpaid orders)
 */
async function listInvoices(req, res, next) {
    const prisma = req.prisma;
    try {
        const branchFilter = await getBranchFilter(req);
        const { search, status, accountingStatus, startDate, endDate, page = 1, limit = 10 } = req.query;
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 5000);
        const skip = (Math.max(Number(page) || 1, 1) - 1) * parsedLimit;

        const where = {
            isDeleted: false,
            customer: {
                ispId: req.ispId,
                ...branchFilter
            }
        };

        const andConditions = [];
        if (startDate || endDate) {
            const orderDateFilter = {};
            if (startDate && String(startDate).trim()) {
                const start = new Date(`${String(startDate).trim()}T00:00:00.000Z`);
                if (!Number.isNaN(start.getTime())) {
                    // Adjust from UTC midnight to Nepal local day start (-05:45) if date-only string provided
                    orderDateFilter.gte = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate).trim())
                        ? new Date(start.getTime() - (5 * 60 + 45) * 60 * 1000)
                        : start;
                }
            }
            if (endDate && String(endDate).trim()) {
                const end = new Date(`${String(endDate).trim()}T23:59:59.999Z`);
                if (!Number.isNaN(end.getTime())) {
                    orderDateFilter.lte = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate).trim())
                        ? new Date(end.getTime() - (5 * 60 + 45) * 60 * 1000)
                        : end;
                }
            }
            if (Object.keys(orderDateFilter).length > 0) {
                andConditions.push({ orderDate: orderDateFilter });
            }
        }
        if (status === 'paid') {
            where.isPaid = true;
            where.isActive = true;
        } else if (status === 'credit') {
            where.isPaid = false;
            where.isActive = true;
            where.paymentId = 'CREDIT';
        } else if (status === 'pending') {
            where.isPaid = false;
            where.isActive = true;
            where.packageEnd = { gte: new Date() };
            andConditions.push({ OR: [{ paymentId: null }, { paymentId: { not: 'CREDIT' } }] });
        } else if (status === 'overdue') {
            where.isPaid = false;
            where.isActive = true;
            where.packageEnd = { lt: new Date() };
            andConditions.push({ OR: [{ paymentId: null }, { paymentId: { not: 'CREDIT' } }] });
        } else if (status === 'cancelled') {
            andConditions.push({ OR: [{ isActive: false }, { paymentId: 'CANCELLED' }] });
        }

        const acctFilter = String(accountingStatus || '').trim().toLowerCase();
        if (acctFilter === 'failed') {
            andConditions.push(
                { isActive: true },
                { OR: [{ accountingInvoiceId: null }, { accountingInvoiceId: '' }] },
                { accountingSyncError: { not: null } },
                { NOT: { accountingSyncError: '' } }
            );
        } else if (acctFilter === 'not_synced') {
            andConditions.push(
                { isActive: true },
                { isPaid: true },
                { totalAmount: { gt: 0 } },
                { OR: [{ accountingInvoiceId: null }, { accountingInvoiceId: '' }] }
            );
        } else if (acctFilter === 'synced') {
            andConditions.push(
                { accountingInvoiceId: { not: null } },
                { NOT: { accountingInvoiceId: '' } }
            );
        }

        if (search && String(search).trim()) {
            const normalizedSearch = String(search).trim();
            const invoiceNumber = normalizedSearch.match(/^INV-0*(\d+)$/i)?.[1];
            const numericQuery = /^\d+$/.test(normalizedSearch) ? Number(normalizedSearch) : null;
            const searchWords = normalizedSearch.split(/\s+/).filter(Boolean);
            const searchOr = [
                { invoiceId: { contains: normalizedSearch } },
                ...(invoiceNumber ? [
                    { invoiceId: { contains: invoiceNumber } },
                    { id: Number(invoiceNumber) }
                ] : []),
                ...(numericQuery && !isNaN(numericQuery) ? [{ id: numericQuery }] : []),
                { customer: { lead: { firstName: { contains: normalizedSearch } } } },
                { customer: { lead: { middleName: { contains: normalizedSearch } } } },
                { customer: { lead: { lastName: { contains: normalizedSearch } } } },
                { customer: { lead: { phoneNumber: { contains: normalizedSearch } } } },
                { customer: { lead: { email: { contains: normalizedSearch } } } },
                { customer: { customerUniqueId: { contains: normalizedSearch } } },
                { customer: { connectionUsers: { some: { username: { contains: normalizedSearch }, isDeleted: false } } } },
                { packagePrice: { packageName: { contains: normalizedSearch } } },
                { packagePrice: { packagePlanDetails: { planName: { contains: normalizedSearch } } } }
            ];

            if (searchWords.length > 1) {
                searchOr.push({
                    customer: {
                        lead: {
                            AND: searchWords.map((word) => ({
                                OR: [
                                    { firstName: { contains: word } },
                                    { middleName: { contains: word } },
                                    { lastName: { contains: word } }
                                ]
                            }))
                        }
                    }
                });
            }

            andConditions.push({ OR: searchOr });
        }

        if (andConditions.length > 0) {
            where.AND = andConditions;
        }

        const [orders, total] = await Promise.all([
            prisma.customerOrderManagement.findMany({
                where,
                include: {
                    customer: {
                        include: {
                            lead: {
                                select: {
                                    firstName: true,
                                    lastName: true,
                                    email: true,
                                    phoneNumber: true
                                }
                            },
                            branch: {
                                select: {
                                    id: true,
                                    name: true,
                                    isReseller: true,
                                    parent: { select: { id: true, name: true, isReseller: true } }
                                }
                            },
                            subBranch: {
                                select: {
                                    id: true,
                                    name: true,
                                    isReseller: true,
                                    parent: { select: { id: true, name: true, isReseller: true } }
                                }
                            }
                        }
                    },
                    items: true,
                    packagePrice: {
                        include: {
                            packagePlanDetails: true,
                            oneTimeCharges: {
                                where: { isDeleted: false },
                                orderBy: { id: 'asc' }
                            }
                        }
                    }
                },
                orderBy: { orderDate: 'desc' },
                skip,
                take: parsedLimit
            }),
            prisma.customerOrderManagement.count({ where })
        ]);
        const paymentMethodIds = [...new Set(orders.map(order => order.paymentMethodId).filter(Boolean))];
        const packageIds = [...new Set(orders.map(order => order.package).filter(Boolean))];
        const orderCustomerIds = [...new Set(orders.map(order => order.customerId).filter(Boolean))];
        const orderIdsStr = orders.map(order => String(order.id));

        const [paymentMethods, legacyPackageLinks, firstCustomerOrders, esewaPayments] = await Promise.all([
            paymentMethodIds.length
                ? prisma.billingPaymentMethod.findMany({ where: { id: { in: paymentMethodIds }, ispId: req.ispId }, select: { id: true, name: true, code: true } })
                : Promise.resolve([]),
            packageIds.length
                ? prisma.packageonetimecharges.findMany({ where: { A: { in: packageIds } } })
                : Promise.resolve([]),
            orderCustomerIds.length
                ? prisma.customerOrderManagement.groupBy({
                    by: ['customerId'],
                    where: {
                        isDeleted: false,
                        isActive: true,
                        totalAmount: { gt: 0 },
                        customerId: { in: orderCustomerIds }
                    },
                    _min: { id: true }
                })
                : Promise.resolve([]),
            orderIdsStr.length
                ? prisma.eSewaTokenPayment.findMany({
                    where: {
                        orderId: { in: orderIdsStr },
                        status: 'COMPLETED'
                    },
                    select: {
                        orderId: true,
                        eSewaTransactionCode: true,
                        referenceCode: true
                    }
                })
                : Promise.resolve([])
        ]);

        const paymentMethodById = new Map(paymentMethods.map(method => [method.id, method]));
        const legacyChargeIds = [...new Set(legacyPackageLinks.map(link => link.B))];
        const legacyCharges = legacyChargeIds.length
            ? await prisma.OneTimeCharge.findMany({
                where: { id: { in: legacyChargeIds }, isDeleted: false },
                orderBy: { id: 'asc' }
            })
            : [];
        const legacyChargeById = new Map(legacyCharges.map(charge => [charge.id, charge]));
        const legacyChargesByPackage = new Map();
        for (const link of legacyPackageLinks) {
            const charge = legacyChargeById.get(link.B);
            if (!charge) continue;
            const current = legacyChargesByPackage.get(link.A) || [];
            current.push(charge);
            legacyChargesByPackage.set(link.A, current);
        }

        const firstOrderIdByCustomer = new Map(
            firstCustomerOrders.map(row => [row.customerId, row._min.id])
        );
        const esewaPaymentByOrderId = new Map(esewaPayments.map(p => [p.orderId, p]));

        const accountingInvoices = await fetchAccountingInvoices(prisma, req.ispId, orders, {
            liveRefresh: String(req.query.refreshAccounting || '').toLowerCase() === 'true'
        });
        const formattedInvoices = orders.map(order => {
            const esewaPayment = esewaPaymentByOrderId.get(String(order.id)) || null;
            const accountingInvoice = accountingInvoices.get(order.id) || null;
            const customerName = order.customer?.lead
                ? `${order.customer.lead.firstName} ${order.customer.lead.lastName || ''}`.trim()
                : 'Unknown';

            const customerAddress = order.customer
                ? [order.customer.street, order.customer.district, order.customer.state].filter(Boolean).join(', ')
                : '';

            const firstOrderId = firstOrderIdByCustomer.get(order.customerId);
            const isTrialInvoice = Number(order.totalAmount || 0) === 0;
            const matchesRenewPricing = Boolean(
                order.customer?.isRechargeable &&
                Number(order.packagePrice?.renewAmountWithTax || 0) > 0 &&
                Number(order.packagePrice?.initialTotalWithTax || 0) > Number(order.packagePrice?.renewAmountWithTax || 0) &&
                Math.abs(Number(order.totalAmount || 0) - Number(order.packagePrice.renewAmountWithTax)) <
                Math.abs(Number(order.totalAmount || 0) - Number(order.packagePrice.initialTotalWithTax))
            );
            const isRenewalInvoice = !isTrialInvoice && Boolean(
                (firstOrderId && order.id > firstOrderId) ||
                matchesRenewPricing ||
                (order.customer?.isRechargeable && !order.isPaid)
            );
            const configuredAddons = legacyChargesByPackage.get(order.package)
                || order.packagePrice?.oneTimeCharges
                || [];
            const customPrices = order.packagePrice?.addonPricesJson
                ? (typeof order.packagePrice.addonPricesJson === 'string'
                    ? JSON.parse(order.packagePrice.addonPricesJson)
                    : order.packagePrice.addonPricesJson)
                : {};
            const customerDropWireMeters = Number(order.customer?.dropWireMeters || 0);
            const packageItems = isTrialInvoice
                ? []
                : configuredAddons.filter(item => !isRenewalInvoice || item.isRenewal).map(charge => {
                    const unitRate = Number(customPrices[String(charge.id)] !== undefined ? customPrices[String(charge.id)] : (charge.amount || 0));
                    const isDw = !isRenewalInvoice && customerDropWireMeters > 0 && isDropWireCharge(charge);
                    const qty = isDw ? customerDropWireMeters : 1;
                    return {
                        ...charge,
                        name: isDw ? `${charge.name || 'Drop Wire'} (${customerDropWireMeters}m x ${unitRate})` : charge.name,
                        qty,
                        unitPrice: unitRate,
                        amount: Math.round(unitRate * qty * 100) / 100
                    };
                });

            const isCancelled = !order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED';
            const isCreditOrder = !isCancelled && !order.isPaid && String(order.paymentId || '').toUpperCase().includes('CREDIT');
            const isReseller = resolveCustomerReseller(order.customer);
            const resolvedPaymentMethodLabel = isCancelled
                ? 'Cancelled'
                : order.isPaid
                    ? formatPaymentModeLabel({
                        value: order.paymentId,
                        methodName: paymentMethodById.get(order.paymentMethodId)?.name,
                        isReseller
                    })
                    : isCreditOrder
                        ? formatPaymentModeLabel({ value: 'CREDIT', isCredit: true, isReseller })
                        : null;
            const cancelDetail = (order.items || []).find(it => isCancelAuditLineItem(it));

            return {
                id: order.id,
                invoiceId: order.invoiceId || `INV-${order.id.toString().padStart(4, '0')}`,
                rawInvoiceId: order.invoiceId || null,
                customer: customerName,
                customerEmail: order.customer?.lead?.email || '',
                customerPhone: order.customer?.lead?.phoneNumber || '',
                customerId: order.customer?.customerUniqueId || `CUST-${order.customer?.id}`,
                customerAddress: customerAddress,
                customerPan: order.customer?.panNo || '',
                date: order.orderDate,
                dueDate: order.packageEnd,
                packageStart: formatADDate(order.packageStart),
                packageEnd: formatADDate(order.packageEnd),
                amount: order.totalAmount,
                status: isCancelled ? 'cancelled' : (order.isPaid ? 'paid' : (isCreditOrder ? 'credit' : (new Date(order.packageEnd) < new Date() ? 'overdue' : 'pending'))),
                isCredit: isCreditOrder,
                isReseller,
                isCancelled,
                cancelNote: cancelDetail?.itemName || null,
                packageName: order.packagePrice?.packageName || 'Package Renewal',
                planName: order.packagePrice?.packagePlanDetails?.planName || 'Package Plan',
                downSpeed: order.packagePrice?.packagePlanDetails?.downSpeed || null,
                upSpeed: order.packagePrice?.packagePlanDetails?.upSpeed || null,
                packageDuration: order.packagePrice?.packageDuration || '',
                isTscApplicable: order.packagePrice?.isTscApplicable || false,
                paymentMethod: resolvedPaymentMethodLabel,
                paymentMethodId: order.paymentMethodId || null,
                paymentTransactionCode: esewaPayment ? (esewaPayment.eSewaTransactionCode || esewaPayment.referenceCode) : null,
                paymentReferenceCode: esewaPayment ? esewaPayment.referenceCode : null,
                accountingProvider: order.accountingProvider || null,
                accountingInvoiceId: order.accountingInvoiceId || null,
                accountingInvoiceUrl: order.accountingInvoiceUrl || accountingInvoice?.InvoicePrintUrl || accountingInvoice?.invoicePrintUrl || null,
                accountingSyncError: order.accountingSyncError || null,
                accountingInvoice,
                items: order.items,
                dropWireMeters: order.customer?.dropWireMeters ?? null,
                isRenewalInvoice,
                isTrialInvoice,
                packageItems,
                packagePrice: order.packagePrice
            };
        });

        res.json({
            success: true,
            invoices: formattedInvoices,
            total,
            pagination: {
                page: Number(page),
                limit: Number(limit),
                total,
                totalPages: Math.ceil(total / Number(limit))
            }
        });
    } catch (err) {
        next(err);
    }
}

async function syncInvoiceToAccounting(req, res, next) {
    try {
        const order = await req.prisma.customerOrderManagement.findFirst({
            where: {
                id: Number(req.params.id),
                isDeleted: false,
                isActive: true,
                OR: [{ isPaid: true }, { paymentId: 'CREDIT' }],
                totalAmount: { gt: 0 },
                customer: { ispId: req.ispId, ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {}) }
            }
        });
        if (!order) return res.status(404).json({ error: 'Paid or credit non-trial invoice not found' });

        if (order.accountingInvoiceId) {
            return res.status(400).json({ error: 'Sales invoice has already been generated/synchronized for this order.' });
        }

        const accountingInvoice = await syncOrderToAccounting(req.prisma, req.ispId, order.id);
        const updated = await req.prisma.customerOrderManagement.findUnique({ where: { id: order.id } });
        return res.json({ success: true, accountingInvoice, order: updated });
    } catch (err) {
        next(err);
    }
}

async function getOrderAccountingLogs(req, res, next) {
    try {
        const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
        await ensureFinanceSchemaOnce(req.prisma);

        const orderId = Number(req.params.orderId || req.params.id);
        if (isNaN(orderId)) return res.status(400).json({ error: 'Invalid order ID' });

        const order = await req.prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: { ispId: req.ispId }
            },
            select: {
                id: true,
                invoiceId: true,
                accountingProvider: true,
                accountingInvoiceId: true,
                accountingInvoiceUrl: true,
                accountingSyncError: true,
                accountingApiEndpoint: true,
                accountingApiPayload: true,
                accountingApiResponse: true
            }
        });
        if (!order) return res.status(404).json({ error: 'Invoice not found' });

        const logs = await req.prisma.accountingApiLog.findMany({
            where: { orderId: order.id, ispId: req.ispId },
            orderBy: { createdAt: 'desc' }
        }).catch(() => []);

        return res.json({
            success: true,
            data: {
                ...order,
                logs
            }
        });
    } catch (err) {
        next(err);
    }
}

async function markOrderAsCredit(req, res, next) {
    const prisma = req.prisma;
    try {
        const orderId = Number(req.params.id || req.params.orderId || req.body?.orderId);
        if (!orderId || isNaN(orderId)) return res.status(400).json({ error: 'Valid invoice/order ID is required' });

        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: orderId,
                isDeleted: false,
                customer: {
                    ispId: req.ispId,
                    isDeleted: false,
                    ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
                }
            },
            include: {
                customer: {
                    include: {
                        lead: { select: { firstName: true, lastName: true, branchId: true, subBranchId: true } },
                        branch: true,
                        subBranch: true
                    }
                }
            }
        });

        if (!order) return res.status(404).json({ error: 'Invoice not found' });
        if (!order.isActive || String(order.paymentId || '').toUpperCase() === 'CANCELLED') {
            return res.status(400).json({ error: 'Cannot mark a cancelled invoice as credit' });
        }
        if (order.isPaid) return res.status(400).json({ error: 'Invoice is already marked as paid' });

        const customer = order.customer;
        const orderSub = order.subscriptionId
            ? await prisma.customerSubscription.findUnique({ where: { id: order.subscriptionId }, select: { isTrial: true } })
            : await prisma.customerSubscription.findFirst({ where: { customerId: customer.id }, orderBy: [{ isActive: 'desc' }, { id: 'desc' }], select: { isTrial: true } });
        const trialCheck = await assertCanConvertTrialToActive(prisma, { req, customer, subscription: orderSub });
        if (!trialCheck.ok) {
            return res.status(trialCheck.status || 403).json({ error: trialCheck.error });
        }

        const {
            ensureWalletSchemaBeforeTx,
            validateAndDeductWalletForRecharge,
            hasCreditOrderWalletDeduction,
            getBranchCreditPolicy
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);

        const branchPolicy = await getBranchCreditPolicy(prisma, { ispId: req.ispId, customer });
        if (!branchPolicy.allowCredit && Number(order.totalAmount || 0) > 0 && !customer.isFree) {
            return res.status(403).json({
                error: `Credit / unpaid invoice is disabled for ${branchPolicy.branchName || 'this branch'}. Please mark as paid instead.`
            });
        }

        const customerFullName = customer.lead
            ? `${customer.lead.firstName || ''} ${customer.lead.lastName || ''}`.trim()
            : (customer.customerUniqueId || `Customer #${customer.id}`);
        const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

        const updatedOrder = await prisma.$transaction(async (tx) => {
            const alreadyDeducted = await hasCreditOrderWalletDeduction(tx, { ispId: req.ispId, orderId: order.id });
            if (!alreadyDeducted && !customer.isFree && Number(order.totalAmount || 0) > 0 && branchPolicy.deductBalanceOnCredit) {
                await validateAndDeductWalletForRecharge(tx, {
                    ispId: req.ispId,
                    customer,
                    orderId: order.id,
                    amount: Number(order.totalAmount || 0),
                    paymentMethod: 'CREDIT',
                    referenceNumber: order.invoiceId || `CREDIT-ORD-${order.id}`,
                    notes: `Credit invoice #${order.id} for ${customerFullName}${customer.customerUniqueId ? ` (${customer.customerUniqueId})` : ''}`,
                    performedById: req.user?.id || null,
                    performedByName: performerName
                });
            }

            return tx.customerOrderManagement.update({
                where: { id: order.id },
                data: {
                    isPaid: false,
                    paymentId: 'CREDIT',
                    paymentMethodId: null,
                    approvedForOnlinePayment: true,
                    updatedAt: new Date()
                }
            });
        });

        await syncPaidOrderAccounting(prisma, req.ispId, updatedOrder.id);
        const finalOrder = await prisma.customerOrderManagement.findUnique({ where: { id: updatedOrder.id } });
        return res.json({ success: true, order: finalOrder });
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        return next(err);
    }
}

/**
 * Get Invoice Summary statistics
 */
async function getInvoiceSummary(req, res, next) {
    const prisma = req.prisma;
    try {
        const branchFilter = await getBranchFilter(req);
        const baseWhere = {
            isDeleted: false,
            isActive: true,
            customer: {
                ispId: req.ispId,
                ...branchFilter
            }
        };
        const now = new Date();

        const [paidAgg, creditAgg, pendingAgg, overdueAgg] = await Promise.all([
            prisma.customerOrderManagement.aggregate({
                where: { ...baseWhere, isPaid: true },
                _sum: { totalAmount: true },
                _count: { _all: true }
            }),
            prisma.customerOrderManagement.aggregate({
                where: { ...baseWhere, isPaid: false, paymentId: 'CREDIT' },
                _sum: { totalAmount: true },
                _count: { _all: true }
            }),
            prisma.customerOrderManagement.aggregate({
                where: {
                    ...baseWhere,
                    isPaid: false,
                    packageEnd: { gte: now },
                    OR: [{ paymentId: null }, { paymentId: { not: 'CREDIT' } }]
                },
                _sum: { totalAmount: true },
                _count: { _all: true }
            }),
            prisma.customerOrderManagement.aggregate({
                where: {
                    ...baseWhere,
                    isPaid: false,
                    packageEnd: { lt: now },
                    OR: [{ paymentId: null }, { paymentId: { not: 'CREDIT' } }]
                },
                _sum: { totalAmount: true },
                _count: { _all: true }
            })
        ]);

        const paidAmount = Number(paidAgg?._sum?.totalAmount || 0);
        const paidCount = Number(paidAgg?._count?._all || 0);
        const creditAmount = Number(creditAgg?._sum?.totalAmount || 0);
        const creditCount = Number(creditAgg?._count?._all || 0);
        const pendingAmount = Number(pendingAgg?._sum?.totalAmount || 0);
        const pendingCount = Number(pendingAgg?._count?._all || 0);
        const overdueAmount = Number(overdueAgg?._sum?.totalAmount || 0);
        const overdueCount = Number(overdueAgg?._count?._all || 0);

        res.json({
            success: true,
            summary: {
                totalRevenue: {
                    value: paidAmount,
                    count: paidCount
                },
                credit: {
                    value: creditAmount,
                    count: creditCount
                },
                pending: {
                    value: pendingAmount,
                    count: pendingCount
                },
                overdue: {
                    value: overdueAmount,
                    count: overdueCount
                },
                paid: {
                    value: paidAmount,
                    count: paidCount
                }
            }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * List Invoice Ranges
 */
async function listInvoiceRanges(req, res, next) {
    const prisma = req.prisma;
    try {
        const branches = await prisma.branch.findMany({ where: { ispId: req.ispId, isDeleted: false }, select: { id: true } });
        const ranges = await prisma.branchInvoiceRange.findMany({
            where: { branchId: { in: branches.map(branch => branch.id) } },
            orderBy: { createdAt: 'desc' }
        });

        res.json({
            success: true,
            ranges
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Create/Allocate a new invoice range for a branch
 */
async function createInvoiceRange(req, res, next) {
    const prisma = req.prisma;
    const { branchId, rangeStart, rangeEnd, fiscalYearId } = req.body;

    try {
        if (!branchId || !rangeStart || !rangeEnd || !fiscalYearId) {
            return res.status(400).json({ error: 'branchId, fiscalYearId, rangeStart, and rangeEnd are required' });
        }

        const fiscalYear = await prisma.fiscalYear.findFirst({ where: { id: Number(fiscalYearId), ispId: req.ispId } });
        if (!fiscalYear) return res.status(400).json({ error: 'Invalid fiscal year' });

        const start = Number(rangeStart);
        const end = Number(rangeEnd);

        if (isNaN(start) || isNaN(end) || start > end) {
            return res.status(400).json({ error: 'Invalid range bounds' });
        }

        // Check if there is an overlapping range for this branch
        const overlapping = await prisma.branchInvoiceRange.findFirst({
            where: {
                branchId: Number(branchId),
                fiscalYearId: Number(fiscalYearId),
                isActive: true,
                OR: [
                    { rangeStart: { lte: start }, rangeEnd: { gte: start } },
                    { rangeStart: { lte: end }, rangeEnd: { gte: end } },
                    { rangeStart: { gte: start }, rangeEnd: { lte: end } }
                ]
            }
        });

        if (overlapping) {
            return res.status(400).json({ error: 'Range overlaps with an existing active range for this branch' });
        }

        const newRange = await prisma.branchInvoiceRange.create({
            data: {
                branchId: Number(branchId),
                fiscalYearId: Number(fiscalYearId),
                rangeStart: start,
                rangeEnd: end,
                current: start,
                isActive: true,
                updatedAt: new Date()
            }
        });

        res.status(201).json(newRange);
    } catch (err) {
        next(err);
    }
}

/**
 * Toggle an invoice range status (active/inactive)
 */
async function toggleInvoiceRange(req, res, next) {
    const prisma = req.prisma;
    const { id } = req.params;
    const { isActive } = req.body;

    try {
        const updated = await prisma.branchInvoiceRange.update({
            where: { id: Number(id) },
            data: {
                isActive: !!isActive,
                updatedAt: new Date()
            }
        });

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

/**
 * Delete an invoice range
 */
async function deleteInvoiceRange(req, res, next) {
    const prisma = req.prisma;
    const { id } = req.params;

    try {
        await prisma.branchInvoiceRange.delete({
            where: { id: Number(id) }
        });

        res.json({ success: true, message: 'Invoice range deleted successfully' });
    } catch (err) {
        next(err);
    }
}

async function listFiscalYears(req, res, next) {
    try {
        const now = new Date();
        const rows = await req.prisma.fiscalYear.findMany({ where: { ispId: req.ispId }, orderBy: { startDate: 'desc' } });
        res.json(rows.map(row => ({ ...row, isActive: row.isEnabled && row.startDate <= now && row.endDate >= now })));
    } catch (err) { next(err); }
}

async function createFiscalYear(req, res, next) {
    try {
        const { name, startDate, endDate, isEnabled = true } = req.body;
        const start = new Date(startDate); const end = new Date(endDate);
        if (!name || isNaN(start.getTime()) || isNaN(end.getTime()) || start >= end) return res.status(400).json({ error: 'Valid name, start date and end date are required' });
        const overlap = await req.prisma.fiscalYear.findFirst({ where: { ispId: req.ispId, isEnabled: true, startDate: { lte: end }, endDate: { gte: start } } });
        if (overlap) return res.status(400).json({ error: `Fiscal year overlaps ${overlap.name}` });
        res.status(201).json(await req.prisma.fiscalYear.create({ data: { ispId: req.ispId, name: String(name).trim(), startDate: start, endDate: end, isEnabled: Boolean(isEnabled) } }));
    } catch (err) { next(err); }
}

async function updateFiscalYear(req, res, next) {
    try {
        const current = await req.prisma.fiscalYear.findFirst({ where: { id: Number(req.params.id), ispId: req.ispId } });
        if (!current) return res.status(404).json({ error: 'Fiscal year not found' });
        const start = req.body.startDate ? new Date(req.body.startDate) : current.startDate;
        const end = req.body.endDate ? new Date(req.body.endDate) : current.endDate;
        if (start >= end) return res.status(400).json({ error: 'End date must be after start date' });
        res.json(await req.prisma.fiscalYear.update({ where: { id: current.id }, data: { name: req.body.name, startDate: start, endDate: end, isEnabled: req.body.isEnabled } }));
    } catch (err) { next(err); }
}

async function listPaymentMethods(req, res, next) {
    try { res.json(await req.prisma.billingPaymentMethod.findMany({ where: { ispId: req.ispId, ...(req.query.enabled === 'true' ? { isEnabled: true } : {}) }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] })); } catch (err) { next(err); }
}

async function savePaymentMethod(req, res, next) {
    try {
        const { name, code, description, isEnabled = true, isDefault = false } = req.body;
        if (!name || !code) return res.status(400).json({ error: 'Name and code are required' });
        if (isDefault) await req.prisma.billingPaymentMethod.updateMany({ where: { ispId: req.ispId }, data: { isDefault: false } });
        const data = { name: String(name).trim(), code: String(code).trim().toUpperCase(), description: description || null, isEnabled: Boolean(isEnabled), isDefault: Boolean(isDefault) };
        const existing = req.params.id ? await req.prisma.billingPaymentMethod.findFirst({ where: { id: Number(req.params.id), ispId: req.ispId } }) : null;
        if (req.params.id && !existing) return res.status(404).json({ error: 'Payment method not found' });
        const row = req.params.id
            ? await req.prisma.billingPaymentMethod.update({ where: { id: existing.id }, data })
            : await req.prisma.billingPaymentMethod.create({ data: { ...data, ispId: req.ispId } });
        res.status(req.params.id ? 200 : 201).json(row);
    } catch (err) { next(err); }
}

async function updatePaymentMode(req, res, next) {
    const prisma = req.prisma;
    const { orderId, paymentMethodId, paymentMethod } = req.body;

    try {
        const order = await prisma.customerOrderManagement.findFirst({
            where: {
                id: Number(orderId),
                isPaid: true,
                isDeleted: false,
                customer: {
                    ispId: req.ispId,
                    ...(req.branchId ? { branchId: req.branchId } : {})
                }
            }
        });

        if (!order) return res.status(404).json({ error: 'Paid invoice not found' });

        const paymentMethodRecord = paymentMethodId
            ? await prisma.billingPaymentMethod.findFirst({ where: { id: Number(paymentMethodId), ispId: req.ispId, isEnabled: true } })
            : null;

        if (paymentMethodId && !paymentMethodRecord) {
            return res.status(400).json({ error: 'Select a valid enabled payment method' });
        }

        const updated = await prisma.customerOrderManagement.update({
            where: { id: order.id },
            data: {
                paymentId: paymentMethodRecord ? paymentMethodRecord.code : (paymentMethod || 'CASH'),
                paymentMethodId: paymentMethodRecord ? paymentMethodRecord.id : null,
                updatedAt: new Date()
            }
        });

        res.json({ success: true, order: updated });
    } catch (err) {
        next(err);
    }
}

async function createCustomInvoice(req, res, next) {
    const prisma = req.prisma;
    try {
        const {
            customerId,
            packageId = null,
            items = [],
            invoiceType = 'cash',
            paymentMethodId,
            invoiceId,
            fiscalYearId
        } = req.body || {};

        if (!customerId) return res.status(400).json({ error: 'customerId is required' });
        const hasPackageId = packageId !== null && packageId !== undefined && String(packageId).trim() !== '';
        if (!hasPackageId && (!Array.isArray(items) || items.length === 0)) {
            return res.status(400).json({ error: 'Select an internet plan/package or add at least one invoice item' });
        }

        const customer = await prisma.customer.findFirst({
            where: {
                id: Number(customerId),
                ispId: req.ispId,
                isDeleted: false,
                ...(req.branchId ? { OR: [{ branchId: req.branchId }, { subBranchId: req.branchId }] } : {})
            },
            include: {
                lead: { select: { firstName: true, lastName: true } }
            }
        });
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        if (hasPackageId) {
            const existingTrialSub = await prisma.customerSubscription.findFirst({
                where: { customerId: customer.id, isActive: true },
                orderBy: { createdAt: 'desc' },
                select: { isTrial: true }
            });
            const trialCheck = await assertCanConvertTrialToActive(prisma, { req, customer, subscription: existingTrialSub });
            if (!trialCheck.ok) {
                return res.status(trialCheck.status || 403).json({ error: trialCheck.error });
            }
        }

        let pkgPrice = null;
        let packageLineItems = [];
        let packageTotalWithTax = 0;

        if (hasPackageId) {
            pkgPrice = await prisma.packagePrice.findUnique({
                where: { id: Number(packageId) },
                include: {
                    packagePlanDetails: { select: { id: true, planName: true } },
                    oneTimeCharges: { where: { isDeleted: false } }
                }
            });
            if (!pkgPrice || pkgPrice.isDeleted || !pkgPrice.isActive || pkgPrice.ispId !== req.ispId) {
                return res.status(404).json({ error: 'Selected internet package not found' });
            }

            const packageBranchId = customer.subBranchId || customer.branchId;
            if (packageBranchId) {
                const assigned = await prisma.packagePlanBranch.findUnique({
                    where: { packagePlanId_branchId: { packagePlanId: pkgPrice.planId, branchId: Number(packageBranchId) } }
                });
                if (!assigned) {
                    return res.status(400).json({ error: 'Selected internet plan is not assigned to this customer branch' });
                }
            }

            const newPkgAmt =
                pkgPrice.initialTotalWithTax !== null && pkgPrice.initialTotalWithTax !== undefined
                    ? Number(pkgPrice.initialTotalWithTax)
                    : Number(pkgPrice.price || 0);
            const renewPkgAmt =
                pkgPrice.renewAmountWithTax !== null && pkgPrice.renewAmountWithTax !== undefined
                    ? Number(pkgPrice.renewAmountWithTax)
                    : Number(pkgPrice.price || 0);
            packageTotalWithTax = customer.isFree ? 0 : (customer.isRechargeable ? renewPkgAmt : newPkgAmt);

            const resolvedPkgCharges = customer.isFree
                ? []
                : await resolvePackageLineItemsFromConfig(prisma, pkgPrice, {
                    isRenewal: Boolean(customer.isRechargeable),
                    dropWireMeters: Number(customer.dropWireMeters || 0),
                    isFree: Boolean(customer.isFree)
                });
            const pkgLabel = `${pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName}${pkgPrice.packageDuration ? ` (${pkgPrice.packageDuration})` : ''}`;
            if (resolvedPkgCharges.length > 0) {
                packageLineItems.push(...resolvedPkgCharges.map((item) => ({
                    itemName: item.itemName,
                    referenceId: item.referenceId,
                    itemPrice: item.itemPrice
                })));
            } else {
                const basePrice = customer.isFree ? 0 : Number(pkgPrice.price || 0);
                packageLineItems.push({
                    itemName: pkgLabel,
                    referenceId: pkgPrice.referenceId || null,
                    itemPrice: basePrice
                });
            }
        }

        const isCredit = String(invoiceType || 'cash').trim().toLowerCase() === 'credit';
        const fiscalYear = await resolveActiveFiscalYear(prisma, req.ispId, fiscalYearId);
        if (!fiscalYear) return res.status(400).json({ error: 'Select an active fiscal year' });

        const preparedItems = (Array.isArray(items) ? items : [])
            .map((it) => {
                const qty = Math.max(1, Number(it.quantity || 1));
                const unitPrice = Math.max(0, Number(it.unitPrice ?? it.amount ?? 0));
                const lineBase = Math.round(qty * unitPrice * 100) / 100;
                const lineTotal = it.isTaxable !== false ? Math.round(lineBase * 1.13 * 100) / 100 : lineBase;
                return {
                    itemName: qty > 1 ? `${String(it.itemName || 'Item').trim()} (x${qty})` : String(it.itemName || 'Item').trim(),
                    referenceId: it.referenceId ? String(it.referenceId) : null,
                    itemPrice: lineBase,
                    lineTotal
                };
            })
            .filter((it) => it.itemName && it.lineTotal >= 0);

        if (!pkgPrice && preparedItems.length === 0) {
            return res.status(400).json({ error: 'No valid invoice items or internet package provided' });
        }

        const customItemsTotal = Math.round(preparedItems.reduce((s, it) => s + it.lineTotal, 0) * 100) / 100;
        const totalAmount = Math.round((packageTotalWithTax + customItemsTotal) * 100) / 100;
        const isZeroCharge = totalAmount === 0;

        const paymentMethod = (!isCredit && paymentMethodId)
            ? await prisma.billingPaymentMethod.findFirst({
                where: { id: Number(paymentMethodId), ispId: req.ispId, isEnabled: true }
            })
            : null;
        if (!isCredit && !isZeroCharge && !paymentMethod) {
            return res.status(400).json({ error: 'Select an enabled payment method' });
        }

        const invValidation = await validateCustomerInvoiceNumber(prisma, {
            ispId: req.ispId,
            customer,
            fiscalYear,
            invoiceId: isCredit || isZeroCharge ? null : invoiceId,
            isCredit,
            checkPaidOnlyDuplicate: false,
            skipInvoiceRequirement: isCredit || isZeroCharge,
            fallbackBranchId: req.branchId || req.selectedBranchId || null
        });
        if (!invValidation.ok) {
            return res.status(400).json({ error: invValidation.error });
        }

        // Resolve subscription window if an internet package recharge is included
        let existingSub = null;
        let planStart = null;
        let planEnd = null;
        if (pkgPrice) {
            existingSub = await prisma.customerSubscription.findFirst({
                where: { customerId: customer.id, isActive: true },
                orderBy: { createdAt: 'desc' }
            });
            if (existingSub) {
                const renewalWindow = await getRenewalWindow(prisma, req.ispId, existingSub);
                planStart = renewalWindow.planStart;
                planEnd = computeExpiryFromBase(planStart, pkgPrice.packageDuration);
                if (renewalWindow.trialDeductionDays > 0) {
                    planEnd.setDate(planEnd.getDate() - renewalWindow.trialDeductionDays);
                }
            } else {
                planStart = atPlanBoundary();
                planEnd = computeExpiryFromBase(planStart, pkgPrice.packageDuration);
            }
        }

        const {
            ensureWalletSchemaBeforeTx,
            validateAndDeductWalletForRecharge,
            getBranchCreditPolicy
        } = require('../utils/walletHelper');
        await ensureWalletSchemaBeforeTx(prisma);

        const branchPolicy = await getBranchCreditPolicy(prisma, { ispId: req.ispId, customer });
        if (isCredit && !isZeroCharge && !branchPolicy.allowCredit) {
            return res.status(403).json({
                error: `Credit / unpaid invoice is disabled for ${branchPolicy.branchName || 'this branch'}. Please select Cash or another paid payment mode.`
            });
        }

        const customerFullName = customer.lead
            ? `${customer.lead.firstName || ''} ${customer.lead.lastName || ''}`.trim()
            : (customer.customerUniqueId || `Customer #${customer.id}`);
        const performerName = req.user?.name || req.user?.email || `User #${req.user?.id || 0}`;

        const allOrderItems = [
            ...packageLineItems,
            ...preparedItems.map((i) => ({
                itemName: i.itemName,
                referenceId: i.referenceId,
                itemPrice: i.itemPrice
            }))
        ];
        const customNonTaxSum = allOrderItems.reduce((sum, item) => sum + Number(item.itemPrice || 0), 0);
        const customTaxRemainder = isZeroCharge ? 0 : Math.max(0, Math.round((totalAmount - customNonTaxSum) * 100) / 100);
        if (!isZeroCharge && customTaxRemainder > 0) {
            allOrderItems.push({
                itemName: 'Taxes & VAT',
                referenceId: null,
                itemPrice: customTaxRemainder
            });
        }

        const { order, createdSub, walletDeduction } = await prisma.$transaction(async (tx) => {
            let createdSub = null;
            if (pkgPrice) {
                if (existingSub) {
                    await tx.customerSubscription.update({
                        where: { id: existingSub.id },
                        data: { isActive: false }
                    });
                }
                createdSub = await tx.customerSubscription.create({
                    data: {
                        customerId: customer.id,
                        package: pkgPrice.id,
                        planStart,
                        planEnd,
                        isTrial: false,
                        isActive: true,
                        isInvoicing: true,
                        extensionCount: 0,
                        graceDaysBalance: 0,
                        compensationDays: 0,
                        adminExtensionDays: 0
                    }
                });

                await tx.customer.update({
                    where: { id: customer.id },
                    data: {
                        subscribedPkgId: pkgPrice.id,
                        assignedPkg: pkgPrice.id,
                        isRechargeable: true,
                        status: 'active',
                        onboardStatus: 'fully_onboarded'
                    }
                });
                await tx.customerServiceConnection.updateMany({
                    where: { customerId: customer.id },
                    data: { status: 'active' }
                });
                await tx.connectionUser.updateMany({
                    where: { customerId: customer.id, isDeleted: false },
                    data: { isActive: true }
                });
            }

            if (invValidation.matchedRange && invoiceId) {
                await tx.branchInvoiceRange.update({
                    where: { id: invValidation.matchedRange.id },
                    data: {
                        current: Math.max(Number(invValidation.matchedRange.current), Number(invoiceId) + 1),
                        updatedAt: new Date()
                    }
                });
            }

            const order = await tx.customerOrderManagement.create({
                data: {
                    customerId: customer.id,
                    subscriptionId: createdSub ? createdSub.id : null,
                    package: pkgPrice ? pkgPrice.id : null,
                    orderDate: new Date(),
                    ...(planStart ? { packageStart: planStart } : {}),
                    ...(planEnd ? { packageEnd: planEnd } : {}),
                    totalAmount,
                    isPaid: !isCredit || isZeroCharge,
                    approvedForOnlinePayment: isCredit && !isZeroCharge ? true : false,
                    isActive: true,
                    invoiceId: !isCredit && !isZeroCharge && invoiceId ? String(invoiceId).trim() : null,
                    paymentId: isZeroCharge ? 'FREE' : (isCredit ? 'CREDIT' : (paymentMethod ? paymentMethod.code : 'CASH')),
                    fiscalYearId: fiscalYear.id,
                    paymentMethodId: !isCredit && paymentMethod ? paymentMethod.id : null,
                    updatedAt: new Date(),
                    items: {
                        create: allOrderItems
                    }
                },
                include: { items: true }
            });

            let walletDeduction = null;
            const shouldDeductWallet = !isZeroCharge && totalAmount > 0 && (!isCredit || branchPolicy.deductBalanceOnCredit);
            if (shouldDeductWallet) {
                walletDeduction = await validateAndDeductWalletForRecharge(tx, {
                    ispId: req.ispId,
                    customer,
                    orderId: order.id,
                    amount: totalAmount,
                    paymentMethod: isCredit ? 'CREDIT' : (paymentMethod?.code || 'CASH'),
                    referenceNumber: isCredit
                        ? `CREDIT-ORD-${order.id}`
                        : (invoiceId ? String(invoiceId).trim() : `INV-CUST-${customer.id}`),
                    notes: `${isCredit ? 'Credit ' : ''}${pkgPrice ? `Plan (${pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName}) + ` : ''}Custom invoice for ${customerFullName}`,
                    performedById: req.user?.id || null,
                    performedByName: performerName
                });
            }

            return { order, createdSub, walletDeduction };
        });

        if (createdSub && planEnd) {
            const pppUsers = await prisma.connectionUser.findMany({
                where: { customerId: customer.id, isDeleted: false, isActive: true },
                select: { username: true }
            }).catch(() => []);
            if (pppUsers.length > 0) {
                const customPlanGroup = pkgPrice?.packagePlanDetails?.planName || null;
                await syncRadiusExpirationAndDisconnect(req.ispId, pppUsers, planEnd, 'custom invoice plan recharge', customPlanGroup);
            }
        }

        await syncPaidOrderAccounting(prisma, req.ispId, order.id);

        return res.status(201).json({ success: true, order, subscription: createdSub, walletDeduction });
    } catch (err) {
        if (err && err.statusCode) {
            return res.status(err.statusCode).json({ error: err.message });
        }
        return next(err);
    }
}

module.exports = {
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
    listInvoiceRanges,
    createInvoiceRange,
    toggleInvoiceRange,
    deleteInvoiceRange
    , listFiscalYears
    , createFiscalYear
    , updateFiscalYear
    , listPaymentMethods
    , savePaymentMethod
    , syncInvoiceToAccounting
    , markOrderAsCredit
    , getOrderAccountingLogs
};

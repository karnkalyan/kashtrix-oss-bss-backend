/**
 * Branch Helper Utility
 */

/**
 * Get all sub-branch IDs recursively for a given branch ID
 * @param {Object} prisma Prisma client instance
 * @param {number} branchId The root branch ID
 * @returns {Promise<number[]>} Array of all branch IDs in the hierarchy
 */
async function getAllSubBranchIds(prisma, branchId) {
    let allIds = [branchId];
    
    const subBranches = await prisma.branch.findMany({
        where: { 
            parentId: branchId,
            isDeleted: false 
        },
        select: { id: true }
    });

    for (const sub of subBranches) {
        const nestedIds = await getAllSubBranchIds(prisma, sub.id);
        allIds = allIds.concat(nestedIds);
    }

    return allIds;
}

function isGlobalUserContext({ role, branchId, userBranches } = {}) {
    const roleName = (typeof role === 'string' ? role : role?.name || '').trim().toLowerCase();
    const isGlobalNamedRole = [
        'administrator',
        'admin',
        'super admin',
        'superadmin',
        'super_admin',
        'isp_admin',
        'isp admin',
        'global',
        'global manager'
    ].includes(roleName) || roleName.startsWith('global ') || roleName.startsWith('global_') || roleName.includes('global');

    if (isGlobalNamedRole) return true;

    // Users created with "No Primary Branch (Global / All Branches)" and no assigned branches
    // have global visibility unless their role is explicitly customer or branch/field-scoped.
    const hasNoBranchScope = !branchId && (!Array.isArray(userBranches) || userBranches.length === 0);
    const isExplicitBranchOrCustomerRole =
        roleName === 'customer' ||
        roleName.startsWith('branch ') ||
        roleName.startsWith('branch_') ||
        roleName.includes('field staff') ||
        roleName.includes('field_staff');

    return hasNoBranchScope && !isExplicitBranchOrCustomerRole;
}

/**
 * Get the branch filter for Prisma queries based on user role and selected branch
 * @param {Object} req Express request object
 * @param {string} fieldName The name of the field to filter on (default: 'branchId')
 * @returns {Promise<Object|undefined>} The 'where' clause for branch filtering
 */
async function getBranchFilter(req, fieldName = 'branchId') {
    const isGlobal = isGlobalUserContext({
        role: req.user?.role,
        branchId: req.user?.branchId,
        userBranches: req.user?.userBranches
    });
                    
    // If user has global access (Admin, Global roles, or unscoped non-branch user),
    // they see all data across all branches by default.
    if (isGlobal) {
        return undefined;
    }

    // Otherwise, we must filter for branch-level users (including Branch Support).
    // If a specific branch is selected (header or primary), scope to that branch + its sub-branches.
    // Also union any assigned userBranches if no explicit header branch was selected.
    const headerBranch = req.headers?.['x-selected-branch-id'] || req.headers?.['x-branch-id'];
    const hasExplicitHeaderBranch = Boolean(headerBranch && String(headerBranch).toLowerCase() !== 'all' && !isNaN(parseInt(headerBranch)));
    const branchIdToFilter = req.branchId || req.selectedBranchId || req.user?.branchId;

    const targetRootIds = new Set();
    if (hasExplicitHeaderBranch && branchIdToFilter) {
        targetRootIds.add(Number(branchIdToFilter));
    } else {
        if (branchIdToFilter) targetRootIds.add(Number(branchIdToFilter));
        if (Array.isArray(req.user?.userBranches)) {
            req.user.userBranches.forEach(ub => {
                if (ub?.branchId) targetRootIds.add(Number(ub.branchId));
            });
        }
    }

    if (targetRootIds.size > 0) {
        const allIds = new Set();
        for (const bId of targetRootIds) {
            const subIds = await getAllSubBranchIds(req.prisma, bId);
            subIds.forEach(id => allIds.add(id));
        }
        return { [fieldName]: { in: Array.from(allIds) } };
    }

    return { [fieldName]: -1 }; // Deny access if no branch context
}

async function getResellerBranchContext(prisma, branchId) {
    if (!branchId || !prisma) {
        return { isReseller: false, resellerRootBranchId: null, resellerRequireHardware: false, resellerSyncToAccounting: false };
    }
    let currentId = Number(branchId);
    if (isNaN(currentId) || currentId <= 0) {
        return { isReseller: false, resellerRootBranchId: null, resellerRequireHardware: false, resellerSyncToAccounting: false };
    }

    let isReseller = false;
    let resellerRootBranchId = null;
    let resellerRequireHardware = false;
    let resellerSyncToAccounting = false;
    const visited = new Set();

    while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const branch = await prisma.branch.findUnique({
            where: { id: currentId },
            select: {
                id: true,
                parentId: true,
                isReseller: true,
                resellerRequireHardware: true,
                resellerSyncToAccounting: true
            }
        }).catch(() => null);
        if (!branch) break;
        if (branch.isReseller === true) {
            isReseller = true;
            resellerRootBranchId = branch.id;
            if (branch.resellerRequireHardware === true) resellerRequireHardware = true;
            if (branch.resellerSyncToAccounting === true) resellerSyncToAccounting = true;
        }
        currentId = branch.parentId || null;
    }

    return { isReseller, resellerRootBranchId, resellerRequireHardware, resellerSyncToAccounting };
}

async function getBranchCustomerFilter(req) {
    const branchFilter = await getBranchFilter(req, 'branchId');
    if (!branchFilter || !branchFilter.branchId) return branchFilter;
    return {
        OR: [
            { branchId: branchFilter.branchId },
            { subBranchId: branchFilter.branchId }
        ]
    };
}

module.exports = {
    getAllSubBranchIds,
    isGlobalUserContext,
    getBranchFilter,
    getBranchCustomerFilter,
    getResellerBranchContext
};

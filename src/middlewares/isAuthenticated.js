// src/middleware/authenticate.js
const jwt = require('jsonwebtoken');
const { computeEffectivePermissions } = require('../utils/permissionHelper');
const { ensureUiPermissionsOnce } = require('../controllers/roles.controller');
const { checkIspIpWhitelist } = require('../utils/ipWhitelistHelper');

if (!process.env.ACCESS_SECRET) {
  throw new Error('ACCESS_SECRET is not defined');
}

const ACCESS_SECRET = process.env.ACCESS_SECRET;

// Cache defaultReadPermissions setting per ISP for 15 seconds (invalidated on settings update)
// Cache all system permission names for Platform Super Admin default full access (60s)
let ALL_PERMISSION_NAMES_CACHE = { names: null, expiresAt: 0 };
async function getAllPermissionNames(prisma) {
  if (ALL_PERMISSION_NAMES_CACHE.names && Date.now() < ALL_PERMISSION_NAMES_CACHE.expiresAt) {
    return ALL_PERMISSION_NAMES_CACHE.names;
  }
  try {
    const rows = await prisma.permission.findMany({ select: { name: true } });
    const names = rows.map((r) => r.name).filter(Boolean);
    ALL_PERMISSION_NAMES_CACHE = { names, expiresAt: Date.now() + 60 * 1000 };
    return names;
  } catch (_) {
    return ALL_PERMISSION_NAMES_CACHE.names || [];
  }
}

const DEFAULT_READ_PERM_CACHE = new Map();
const DEFAULT_READ_PERM_TTL_MS = 15 * 1000;

async function getDefaultReadPermissionsEnabled(prisma, ispId) {
  if (!ispId) return true;
  const key = String(ispId);
  const cached = DEFAULT_READ_PERM_CACHE.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  try {
    const setting = await prisma.ISPSettings.findFirst({
      where: { ispId, key: 'defaultReadPermissions' },
      select: { value: true }
    });
    // Default to enabled unless explicitly set to 'false'
    const enabled = setting ? String(setting.value).trim().toLowerCase() !== 'false' : true;
    DEFAULT_READ_PERM_CACHE.set(key, { value: enabled, expiresAt: Date.now() + DEFAULT_READ_PERM_TTL_MS });
    return enabled;
  } catch (_) {
    return true;
  }
}

function invalidateDefaultReadPermissionsCache(ispId) {
  if (ispId) {
    DEFAULT_READ_PERM_CACHE.delete(String(ispId));
  } else {
    DEFAULT_READ_PERM_CACHE.clear();
  }
}

const isAuthenticatedMiddleware = (prisma) => {
  return async (req, res, next) => {
    req.prisma = prisma;
    await ensureUiPermissionsOnce(prisma);

    // 1) Get token (cookie > header)
    let token = req.cookies?.access_token;

    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      token = req.headers.authorization.slice(7).trim();
    }

    if (!token) {
      return res.status(401).json({ error: 'Unauthorized: No token provided' });
    }

    // 2) Verify token
    let payload;
    try {
      payload = jwt.verify(token, ACCESS_SECRET);
    } catch (err) {
      console.error('JWT verification failed:', err.message);
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }

    // 3) Load user + role + permissions (MINIMAL & CORRECT)
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        email: true,
        ispId: true,
        branchId: true,
        departmentId: true,
        status: true,
        isDeleted: true,
        isPlatformSuperAdmin: true,
        yeastarExt: true,
        customerId: true,
        department: {
          select: { id: true, name: true }
        },
        branch: {
          select: { id: true, parentId: true }
        },
        userBranches: {
          select: { branchId: true }
        },
        role: {
          select: {
            name: true,
            isActive: true,
            permissions: {
              select: { id: true, name: true, menuName: true }
            }
          }
        },
        userPermissions: {
          select: {
            permissionId: true,
            isAllowed: true,
            permission: {
              select: { id: true, name: true, menuName: true }
            }
          }
        }
      }
    });

    if (!user || user.isDeleted) {
      return res.status(401).json({ error: 'Unauthorized: User not found or deleted' });
    }

    const ipCheck = await checkIspIpWhitelist(prisma, user.ispId, req);
    if (!ipCheck.allowed) {
      return res.status(403).json({
        error: 'Your IP address is not authorized.'
      });
    }

    const userStatus = String(user.status || '').toLowerCase();
    if (userStatus === 'inactive' || userStatus === 'disabled') {
      return res.status(403).json({ error: 'Unauthorized: Your account is currently inactive or disabled' });
    }

    if (user.role && user.role.isActive === false) {
      return res.status(403).json({ error: 'Unauthorized: Your role is currently deactivated' });
    }

    // 4) Branch Validation & Isolation
    const headerBranchId = req.headers['x-selected-branch-id'] || req.headers['x-branch-id'];
    const isExplicitAll = String(headerBranchId || '').trim().toLowerCase() === 'all';
    const parsedHeaderBranchId = headerBranchId && !isExplicitAll ? parseInt(headerBranchId) : null;
    let selectedBranchId = !isNaN(parsedHeaderBranchId) && parsedHeaderBranchId ? parsedHeaderBranchId : user.branchId;

    // Global roles and unscoped users (No Primary Branch + no assigned branches, except customer/branch/field roles) bypass branch restrictions
    const { isGlobalUserContext } = require('../utils/branchHelper');
    const roleName = user.role?.name?.trim().toLowerCase() || '';
    const isPlatformSuperAdmin = Boolean(user.isPlatformSuperAdmin);
    const isGlobal = isPlatformSuperAdmin || isGlobalUserContext({
      role: user.role,
      branchId: user.branchId,
      userBranches: user.userBranches
    });
    const isAllAccess = isGlobal;
    if (isAllAccess && (isExplicitAll || !parsedHeaderBranchId || isNaN(parsedHeaderBranchId))) {
      selectedBranchId = null;
    }
    let hasAccess = isAllAccess ||
      user.branchId === selectedBranchId ||
      user.userBranches.some(ub => ub.branchId === selectedBranchId);

    // Fast bottom-up parent check for sub-branches
    if (selectedBranchId && !hasAccess) {
      const assignedIds = new Set();
      if (user.branchId) assignedIds.add(user.branchId);
      user.userBranches.forEach(ub => assignedIds.add(ub.branchId));

      let currentBranchId = selectedBranchId;
      while (currentBranchId && !hasAccess) {
        if (assignedIds.has(currentBranchId)) {
          hasAccess = true;
          break;
        }
        const b = await prisma.branch.findUnique({ where: { id: currentBranchId }, select: { parentId: true } });
        currentBranchId = b ? b.parentId : null;
      }
    }

    // Check if an Admin impersonation session is active
    let isImpersonatingAdmin = false;
    const impersonatorCookie = req.cookies?.impersonator_token;
    if (impersonatorCookie) {
      try {
        const impDecoded = jwt.verify(impersonatorCookie, ACCESS_SECRET);
        if (impDecoded?.adminId) isImpersonatingAdmin = true;
      } catch (_) { }
    }

    const isSwitchBranchRoute = /\/auth\/switch-branch/i.test(req.originalUrl || req.url || '');

    if (selectedBranchId && !hasAccess) {
      if (isSwitchBranchRoute) {
        console.error(`[Auth] Access Denied (${req.method} ${req.originalUrl}): User ${user.email} (Role: ${user.role?.name}, Primary: ${user.branchId}) tried to switch to branch ${selectedBranchId}. userBranches:`, user.userBranches);
        return res.status(403).json({
          error: 'Access denied: You do not have permission for this branch',
          branchId: selectedBranchId,
          primaryBranchId: user.branchId
        });
      }
      // Stale x-selected-branch-id header from browser localStorage: safely clamp to user's own primary branch
      selectedBranchId = user.branchId || user.userBranches?.[0]?.branchId || null;
    }

    const resolvedPermissions = computeEffectivePermissions(
      user.role?.permissions,
      isPlatformSuperAdmin ? [] : user.userPermissions
    );

    let platformDisabledPermissions = [];
    if (!isPlatformSuperAdmin && user.ispId) {
      try {
        const { getStoredCustomizationCached } = require('../controllers/platformCustomization.controller');
        const cfg = await getStoredCustomizationCached(prisma, user.ispId);
        if (Array.isArray(cfg?.disabledPermissions)) {
          platformDisabledPermissions = cfg.disabledPermissions;
        }
      } catch (_) {}
    }

    const disabledSet = new Set(platformDisabledPermissions.map((p) => String(p).toLowerCase()));
    const superAdminAllPerms = isPlatformSuperAdmin ? await getAllPermissionNames(prisma) : [];
    const finalPermissions = isPlatformSuperAdmin
      ? Array.from(new Set([...resolvedPermissions.permissionNames, ...superAdminAllPerms]))
      : resolvedPermissions.permissionNames.filter((p) => !disabledSet.has(String(p).toLowerCase()));
    const finalDenied = isPlatformSuperAdmin
      ? []
      : [...new Set([...resolvedPermissions.deniedPermissionNames, ...platformDisabledPermissions])];

    const adminRoleNames = new Set(['administrator', 'admin', 'super admin', 'superadmin', 'super_admin', 'isp_admin', 'isp admin', 'global admin', 'global_admin']);
    const normalizedRoleForReq = isPlatformSuperAdmin
      ? (adminRoleNames.has(roleName) ? (user.role?.name || 'Super Admin') : 'Super Admin')
      : (user.role?.name ?? null);

    // 5) Attach normalized auth context
    req.user = {
      id: user.id,
      email: user.email,
      role: normalizedRoleForReq,
      originalRole: user.role?.name ?? null,
      isPlatformSuperAdmin,
      permissions: finalPermissions,
      deniedPermissions: finalDenied,
      platformDisabledPermissions,
      ispId: user.ispId,
      branchId: isPlatformSuperAdmin ? null : user.branchId, // User's primary branch
      departmentId: user.departmentId || null,
      department: user.department || null,
      userBranches: user.userBranches || [],
      selectedBranchId: selectedBranchId, // Current context branch
      extId: user.yeastarExt,
      customerId: user.customerId
    };

    req.ispId = user.ispId;
    req.selectedBranchId = selectedBranchId;
    req.branchId = isAllAccess ? null : selectedBranchId; // Only global roles see all; branch roles are strictly scoped
    req.extId = user.yeastarExt;
    try {
      const { getRequestContext } = require('../utils/requestContext');
      const ctx = getRequestContext();
      if (ctx) {
        ctx.ispId = user.ispId;
        ctx.userId = user.id;
        ctx.body = req.body;
      }
    } catch (_) { }
    req.defaultReadPermissions = isPlatformSuperAdmin
      ? true
      : (roleName === 'customer'
        ? false
        : await getDefaultReadPermissionsEnabled(prisma, user.ispId));

    next();
  };
};

isAuthenticatedMiddleware.invalidateDefaultReadPermissionsCache = invalidateDefaultReadPermissionsCache;
isAuthenticatedMiddleware.getDefaultReadPermissionsEnabled = getDefaultReadPermissionsEnabled;

module.exports = isAuthenticatedMiddleware;

const { matchesPermissionCandidate } = require('../utils/permissionHelper');

function isReadOnlyPermission(permissionName = '') {
    const p = String(permissionName || '').trim().toLowerCase();
    if (!p || p.startsWith('nav_') || p.startsWith('tab_')) return false;
    return (
        p.endsWith('_read') ||
        p.endsWith('_read_self') ||
        p.endsWith('_view') ||
        p.endsWith('_list') ||
        p === 'dashboard_view' ||
        p === 'reports_read' ||
        p === 'audit_log_read'
    );
}

module.exports = function checkAnyPermission(permissionNames = []) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(403).json({ message: 'Access denied: User authentication incomplete or invalid' });
        }

        if (req.user.isPlatformSuperAdmin === true) {
            return next();
        }

        const platformDisabledSet = new Set(
            (Array.isArray(req.user.platformDisabledPermissions) ? req.user.platformDisabledPermissions : []).map((p) => String(p).toLowerCase())
        );
        const activeCandidates = permissionNames.filter((p) => !platformDisabledSet.has(String(p || '').toLowerCase()));
        if (permissionNames.length > 0 && activeCandidates.length === 0) {
            return res.status(403).json({
                message: `Access Denied: Required features [${permissionNames.join(', ')}] are disabled by Platform Setup.`,
                requiredPermissions: permissionNames
            });
        }

        const rawRole = typeof req.user.role === 'string' ? req.user.role : (req.user.role?.name || '');
        const roleName = String(rawRole).trim().toLowerCase();
        if (
            roleName === 'administrator' ||
            roleName === 'admin' ||
            roleName === 'super admin' ||
            roleName === 'superadmin' ||
            roleName === 'super_admin' ||
            roleName === 'isp_admin' ||
            roleName === 'isp admin' ||
            roleName === 'global admin' ||
            roleName === 'global_admin' ||
            roleName === 'system administrator' ||
            roleName === 'system admin'
        ) {
            return next();
        }

        const userPermissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
        const deniedPermissions = Array.isArray(req.user.deniedPermissions) ? req.user.deniedPermissions : [];

        // System Setting: Default Read Permissions for all non-customer roles (unless explicitly revoked for this user)
        if (
            req.defaultReadPermissions === true &&
            roleName !== 'customer' &&
            permissionNames.some((permission) =>
              isReadOnlyPermission(permission) &&
              !deniedPermissions.includes(permission) &&
              !deniedPermissions.includes(permission.toLowerCase())
            )
        ) {
            return next();
        }

        const hasPermission = permissionNames.some(permission =>
            matchesPermissionCandidate(userPermissions, deniedPermissions, permission)
        );

        if (!hasPermission) {
            console.warn(`[checkAnyPermission] Access Denied (${req.method} ${req.originalUrl}) for ${req.user.email} (Role: ${req.user.role}). Required one of: ${permissionNames.join(', ')}. User has:`, userPermissions);
            return res.status(403).json({
                message: `Access Denied: Missing one of required permissions [${permissionNames.join(', ')}]`,
                requiredPermissions: permissionNames
            });
        }

        next();
    };
};

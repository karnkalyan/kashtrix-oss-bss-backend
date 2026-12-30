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

module.exports = function checkPermission(permissionName) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(403).json({ message: 'Access denied: User authentication incomplete or invalid' });
        }

        if (req.user.isPlatformSuperAdmin === true) {
            return next();
        }

        const platformDisabled = Array.isArray(req.user.platformDisabledPermissions)
            ? req.user.platformDisabledPermissions.map((p) => String(p).toLowerCase())
            : [];
        if (platformDisabled.includes(String(permissionName || '').toLowerCase())) {
            return res.status(403).json({
                message: `Access Denied: Feature '${permissionName}' is disabled by Platform Setup.`,
                requiredPermission: permissionName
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
        const isExplicitlyDenied = deniedPermissions.includes(permissionName) || deniedPermissions.includes(permissionName.toLowerCase());

        // System Setting: Default Read Permissions for all non-customer roles (unless explicitly revoked for this user)
        if (!isExplicitlyDenied && req.defaultReadPermissions === true && roleName !== 'customer' && isReadOnlyPermission(permissionName)) {
            return next();
        }

        const hasPermission = matchesPermissionCandidate(userPermissions, deniedPermissions, permissionName);

        if (!hasPermission) {
            console.warn(`[checkPermission] Access Denied (${req.method} ${req.originalUrl}) for ${req.user.email} (Role: ${req.user.role}). Required: ${permissionName}. User has:`, userPermissions);
            return res.status(403).json({
                message: `Access Denied: Missing required permission '${permissionName}'`,
                requiredPermission: permissionName
            });
        }

        next();
    };
};
/**
 * Shared permission computation and auth user serialization for Role + per-User permission overrides.
 */

function computeEffectivePermissions(rolePermissions = [], userPermissions = []) {
  const effectiveMap = new Map();
  const rolePermissionIds = [];
  const grantedPermissionIds = [];
  const deniedPermissionIds = [];
  const deniedNames = new Set();

  for (const perm of (Array.isArray(rolePermissions) ? rolePermissions : [])) {
    if (!perm?.name) continue;
    const pid = Number(perm.id);
    if (Number.isInteger(pid) && pid > 0) rolePermissionIds.push(pid);
    effectiveMap.set(perm.name, perm);
  }

  for (const override of (Array.isArray(userPermissions) ? userPermissions : [])) {
    const perm = override?.permission || override;
    if (!perm?.name) continue;
    const pid = Number(override?.permissionId ?? perm.id);
    if (override?.isAllowed === false) {
      deniedNames.add(perm.name);
      if (Number.isInteger(pid) && pid > 0) deniedPermissionIds.push(pid);
      effectiveMap.delete(perm.name);
    } else {
      deniedNames.delete(perm.name);
      if (Number.isInteger(pid) && pid > 0) grantedPermissionIds.push(pid);
      effectiveMap.set(perm.name, perm);
    }
  }

  const effectivePermissions = Array.from(effectiveMap.values());
  return {
    effectivePermissions,
    permissionNames: effectivePermissions.map((p) => p.name),
    deniedPermissionNames: Array.from(deniedNames),
    rolePermissionIds,
    grantedPermissionIds,
    deniedPermissionIds,
  };
}

function serializeAuthUser(user) {
  if (!user) return user;
  const { passwordHash, userPermissions, ...rest } = user;
  const isPlatformSuperAdmin = Boolean(rest.isPlatformSuperAdmin);
  const resolved = computeEffectivePermissions(rest.role?.permissions || [], isPlatformSuperAdmin ? [] : (userPermissions || []));
  return {
    ...rest,
    isPlatformSuperAdmin,
    role: rest.role ? { ...rest.role, permissions: resolved.effectivePermissions } : rest.role,
    effectivePermissions: resolved.effectivePermissions,
    deniedPermissionNames: isPlatformSuperAdmin ? [] : resolved.deniedPermissionNames,
    userPermissionOverrides: {
      grantedPermissionIds: resolved.grantedPermissionIds,
      deniedPermissionIds: isPlatformSuperAdmin ? [] : resolved.deniedPermissionIds,
    },
  };
}

function matchesPermissionCandidate(userPermissions, deniedPermissions, permissionName) {
  if (!permissionName) return false;
  const lower = permissionName.toLowerCase();
  if (Array.isArray(deniedPermissions) && (deniedPermissions.includes(permissionName) || deniedPermissions.includes(lower))) {
    return false;
  }
  const packagePlanFallbacks = {
    package_plans_read: ['package_plan_read', 'plans_read', 'plan_read', 'nav_settings_package', 'settings_read'],
    package_plans_create: ['package_plan_create', 'plans_create', 'plan_create', 'nav_settings_package', 'settings_update'],
    package_plans_update: ['package_plan_update', 'plans_update', 'plan_update', 'nav_settings_package', 'settings_update'],
    package_plans_delete: ['package_plan_delete', 'plans_delete', 'plan_delete', 'nav_settings_package', 'settings_update'],
  };
  const fallbackList = packagePlanFallbacks[lower] || [];
  if (fallbackList.some((cand) => userPermissions.includes(cand) && !(Array.isArray(deniedPermissions) && deniedPermissions.includes(cand)))) {
    return true;
  }
  return (
    userPermissions.includes(permissionName) ||
    userPermissions.includes(lower) ||
    userPermissions.includes(permissionName.replace(/s_/, '_')) ||
    userPermissions.includes(permissionName.replace(/_plans_/, '_plan_')) ||
    userPermissions.includes(permissionName.replace(/_packages_/, '_package_'))
  );
}

module.exports = {
  computeEffectivePermissions,
  serializeAuthUser,
  matchesPermissionCandidate,
};

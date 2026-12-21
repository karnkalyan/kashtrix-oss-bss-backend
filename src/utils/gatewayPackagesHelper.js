/**
 * Shared helper for resolving all available duration packages (1m, 3m, 6m, 12m, etc.)
 * belonging to a customer's assigned/subscribed plan across all payment gateways
 * (eSewa, Khalti, External Payment, and Customer Portal).
 */

function parseDurationToDays(durationStr) {
  const s = String(durationStr || '')
    .trim()
    .toLowerCase()
    .replace(/\u00A0/g, ' ')
    .replace(/–|—/g, '-')
    .replace(/\s+/g, ' ');

  if (!s) return 30;

  const isoMatch = s.match(/^p\s*(\d+)\s*([dmy])$/i);
  if (isoMatch) {
    const val = parseInt(isoMatch[1], 10);
    const unit = isoMatch[2].toLowerCase();
    if (unit === 'd') return val;
    if (unit === 'm') return val * 30;
    if (unit === 'y') return val * 365;
  }

  const m = s.match(/(\d+)\s*(?:-?\s*)?(d(?:ays?)?|day|m(?:o(?:nths?)?)?|mo|month(?:s)?|months?|y(?:ears?|r)?|yr|year(?:s)?)/i);
  if (m) {
    const val = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    if (unit.startsWith('d')) return val;
    if (unit.startsWith('m')) return val * 30;
    if (unit.startsWith('y')) return val * 365;
  }

  const num = s.match(/(\d+)/);
  if (num) return parseInt(num[1], 10) * 30;
  return 30;
}

function getAllowedPlanIdsForCustomer(customer, basePkg) {
  const basePlanId = Number(basePkg?.planId || 0);
  const rawUpgradePlanIds = basePkg?.packagePlanDetails?.upgradePlanIds;
  const upgradePlanIds = Array.isArray(rawUpgradePlanIds)
    ? rawUpgradePlanIds.map(Number).filter((id) => Number.isInteger(id) && id > 0 && id !== basePlanId)
    : [];

  // Always include the customer's assigned/subscribed planId so all duration packages
  // (e.g. 1, 3, 6, 12 months) created for that plan remain selectable.
  const ids = [basePlanId];
  if (Boolean(customer?.isRechargeable) && upgradePlanIds.length > 0) {
    ids.push(...upgradePlanIds);
  }
  return Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
}

function resolvePackagePricing(pkg, isRechargeable, isFree = false) {
  const initialAmount =
    pkg?.initialTotalWithTax !== null && pkg?.initialTotalWithTax !== undefined
      ? Number(pkg.initialTotalWithTax)
      : Number(pkg?.price || 0);
  const renewalAmount =
    pkg?.renewAmountWithTax !== null && pkg?.renewAmountWithTax !== undefined
      ? Number(pkg.renewAmountWithTax)
      : Number(pkg?.price || 0);

  const selectedAmount = isFree ? 0 : (isRechargeable ? renewalAmount : initialAmount);
  return {
    initialAmount: isFree ? 0 : initialAmount,
    renewalAmount: isFree ? 0 : renewalAmount,
    amount: selectedAmount
  };
}

async function fetchPlanPackagesForCustomer(prisma, customer, basePkg) {
  if (!basePkg) return [];

  const allowedPlanIds = getAllowedPlanIdsForCustomer(customer, basePkg);
  const whereClause = {
    planId: { in: allowedPlanIds.length > 0 ? allowedPlanIds : [Number(basePkg.planId)] },
    isDeleted: false,
    isActive: true,
    isOnline: true,
    packagePlanDetails: {
      isDeleted: false,
      isActive: true,
      allowRenew: true,
      listOnOnlineGw: true
    }
  };

  if (customer?.ispId) {
    whereClause.OR = [{ ispId: Number(customer.ispId) }, { ispId: null }];
  }

  const dbPrices = await prisma.packagePrice.findMany({
    where: whereClause,
    include: {
      packagePlanDetails: {
        select: { id: true, planName: true, downSpeed: true, upSpeed: true, isActive: true, allowRenew: true, listOnOnlineGw: true }
      },
      oneTimeCharges: {
        where: { isDeleted: false },
        select: { id: true, name: true, amount: true, referenceId: true, isRenewal: true, isDropWireDynamic: true, isTaxable: true }
      }
    }
  });

  const basePlanFlags = basePkg.planId && prisma.packagePlan?.findUnique
    ? await prisma.packagePlan.findUnique({
        where: { id: Number(basePkg.planId) },
        select: { isActive: true, allowRenew: true, listOnOnlineGw: true }
      }).catch(() => null)
    : null;

  const pricesMap = new Map();
  // Include basePkg only if it is online-enabled and its plan is active, allows renewal, and lists on Online GW
  if (
    basePkg.isOnline === true &&
    !basePkg.isDeleted &&
    basePkg.isActive !== false &&
    (basePlanFlags?.isActive ?? basePkg.packagePlanDetails?.isActive) !== false &&
    (basePlanFlags?.allowRenew ?? basePkg.packagePlanDetails?.allowRenew) !== false &&
    (basePlanFlags?.listOnOnlineGw ?? basePkg.packagePlanDetails?.listOnOnlineGw) !== false
  ) {
    pricesMap.set(basePkg.id, basePkg);
  }

  for (const p of dbPrices) {
    // Skip trial-only packages unless it is the customer's own online-enabled current package
    if (p.isTrial && p.id !== basePkg.id) continue;
    pricesMap.set(p.id, p);
  }

  const allPrices = Array.from(pricesMap.values());
  allPrices.sort((a, b) => {
    const da = parseDurationToDays(a.packageDuration);
    const db = parseDurationToDays(b.packageDuration);
    if (da !== db) return da - db;
    return Number(a.renewAmountWithTax ?? a.price ?? 0) - Number(b.renewAmountWithTax ?? b.price ?? 0);
  });

  const isRechargeable = Boolean(customer?.isRechargeable);
  const isFree = Boolean(customer?.isFree);

  return allPrices.map((p) => {
    const { initialAmount, renewalAmount, amount } = resolvePackagePricing(p, isRechargeable, isFree);
    return {
      raw: p,
      id: p.id,
      planId: p.planId,
      planName: p.packagePlanDetails?.planName || basePkg.packagePlanDetails?.planName || null,
      packageName: p.packageName || 'Package',
      packageDuration: p.packageDuration || '1 month',
      durationDays: parseDurationToDays(p.packageDuration),
      price: Number(p.price || 0),
      initialAmount,
      renewalAmount,
      amount,
      isCurrent: p.id === basePkg.id
    };
  });
}

module.exports = {
  parseDurationToDays,
  getAllowedPlanIdsForCustomer,
  resolvePackagePricing,
  fetchPlanPackagesForCustomer
};

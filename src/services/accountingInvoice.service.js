const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { convertToNepaliDate } = require('../utils/dateHelper');
const { allocateTaxAwareDiscount } = require('../utils/discountHelper');

const number = value => Number(value || 0);
const round = value => Math.round((number(value) + Number.EPSILON) * 100) / 100;
const dateOnly = value => new Date(value || Date.now()).toISOString().slice(0, 10);

function resolveCustomerReseller(customer) {
  const nodes = [
    customer?.subBranch,
    customer?.subBranch?.parent,
    customer?.subBranch?.parent?.parent,
    customer?.branch,
    customer?.branch?.parent,
    customer?.branch?.parent?.parent
  ].filter(Boolean);
  return nodes.some(node => node.isReseller === true);
}

function resolveCustomerResellerAccountingSync(customer) {
  const nodes = [
    customer?.subBranch,
    customer?.subBranch?.parent,
    customer?.subBranch?.parent?.parent,
    customer?.branch,
    customer?.branch?.parent,
    customer?.branch?.parent?.parent
  ].filter(Boolean);
  const resellerNodes = nodes.filter(node => node.isReseller === true);
  if (resellerNodes.length === 0) return true;
  return resellerNodes.some(node => node.resellerSyncToAccounting === true);
}

function formatBasePaymentMode(value, methodName = null) {
  const raw = String(methodName || value || '').trim();
  const normalized = raw.toUpperCase();
  if (!raw) return 'Cash';
  if (normalized === 'CREDIT') return 'Credit';
  if (normalized.includes('FONEPAY')) return 'Fonepay';
  if (normalized.includes('NEPALPAY')) return 'NepalPay';
  if (normalized.includes('CONNECTIPS')) return 'ConnectIPS';
  if (normalized.includes('IMEPAY') || normalized.includes('IME_PAY')) return 'IME Pay';
  if (normalized.includes('ESEWA')) return 'eSewa';
  if (normalized.includes('KHALTI')) return 'Khalti';
  if (normalized.includes('EPAY')) return 'ePay';
  if (normalized === 'CASH') return 'Cash';
  if (methodName) return String(methodName).trim();
  return raw.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function formatPaymentModeLabel({ value, methodName = null, isCredit = false, isReseller = false } = {}) {
  const base = isCredit ? 'Credit' : formatBasePaymentMode(value, methodName);
  if (!isReseller) return base;
  if (base.toLowerCase().startsWith('reseller')) return base;
  return `Reseller - ${base}`;
}

const paymentMode = value => formatBasePaymentMode(value);

const safeUrl = url => {
  if (!url || typeof url !== 'string') return url;
  return url.replace(/\+/g, '%2B');
};

async function getEnabledAccountingClient(prisma, ispId) {
  const [service] = await ServiceFactory.getActiveBillingClients(Number(ispId), prisma);
  return service || null;
}

function taxName(isTaxable, isTscApplicable) {
  if (isTaxable && isTscApplicable) return 'TSC + VAT';
  if (isTaxable) return 'VAT';
  return null;
}

async function loadOrder(prisma, ispId, orderId) {
  const order = await prisma.customerOrderManagement.findFirst({
    where: { id: Number(orderId), isDeleted: false, customer: { ispId: Number(ispId) } },
    include: {
      items: true,
      customer: {
        include: {
          lead: true,
          connectionUsers: { where: { isDeleted: false } },
          devices: true,
          branch: { include: { parent: true } },
          subBranch: { include: { parent: true } }
        }
      },
      packagePrice: {
        include: {
          packagePlanDetails: true,
          oneTimeCharges: { where: { isDeleted: false } }
        }
      }
    }
  });
  if (!order) return order;
  if (order.paymentMethodId) {
    order.paymentMethod = await prisma.billingPaymentMethod.findUnique({
      where: { id: Number(order.paymentMethodId) },
      select: { id: true, name: true, code: true }
    }).catch(() => null);
  }
  if (!order.package) return order;

  // Package item links are stored in the explicit legacy join table. Load
  // those definitions so each historical order line keeps its VAT/TSC rule.
  const links = await prisma.packageonetimecharges.findMany({ where: { A: order.package } });
  if (links.length) {
    const charges = await prisma.OneTimeCharge.findMany({
      where: { id: { in: links.map(link => link.B) }, isDeleted: false },
      orderBy: { id: 'asc' }
    });
    order.packagePrice = { ...order.packagePrice, oneTimeCharges: charges };
  }
  return order;
}

function isStandardItemName(name) {
  if (!name) return false;
  const n = name.toUpperCase();
  return n.includes('INTERNET') || n.includes('SUPPORT') || n.includes('NETTV') || n.includes('NET TV') || n.includes('CHARGE') || n.includes('INSTALLATION') || n.includes('DEPOSIT') || n.includes('WIRE');
}

function parseAccountingItemTaxFlags(item, fallbackTaxable = true, fallbackTsc = false) {
  if (!item || typeof item !== 'object') {
    return { isTaxable: fallbackTaxable, isTscApplicable: fallbackTsc };
  }
  const hasTaxField = Object.prototype.hasOwnProperty.call(item, 'Tax') || Object.prototype.hasOwnProperty.call(item, 'tax');
  if (hasTaxField) {
    const rawTax = item.Tax !== undefined ? item.Tax : item.tax;
    const taxStr = rawTax !== null && rawTax !== undefined ? String(rawTax).trim().toUpperCase() : '';
    if (!taxStr) {
      return { isTaxable: false, isTscApplicable: false };
    }
    return {
      isTaxable: taxStr.includes('VAT'),
      isTscApplicable: taxStr.includes('TSC')
    };
  }
  const hasExplicitBool =
    item.IsTaxable !== undefined ||
    item.IsTSCApplied !== undefined ||
    item.IsExcisable !== undefined;
  if (hasExplicitBool) {
    return {
      isTaxable: item.IsTaxable !== undefined ? Boolean(item.IsTaxable) : fallbackTaxable,
      isTscApplicable: Boolean(item.IsTSCApplied ?? item.IsExcisable ?? fallbackTsc)
    };
  }
  return { isTaxable: fallbackTaxable, isTscApplicable: fallbackTsc };
}

async function detectOrderIsRenewal(prisma, order) {
  if (!order) return false;
  if (!order.customerId || !order.id) return false;
  const earlierNonZeroOrder = await prisma.customerOrderManagement.findFirst({
    where: {
      customerId: Number(order.customerId),
      isDeleted: false,
      isActive: true,
      isPaid: true,
      id: { lt: Number(order.id) },
      totalAmount: { gt: 0 },
      NOT: { paymentId: 'CANCELLED' }
    },
    select: { id: true }
  }).catch(() => null);
  return Boolean(earlierNonZeroOrder);
}

function cleanAccountingItemLabel(rawName = '') {
  return String(rawName || '')
    .replace(/\s*\(\s*\d+(?:\.\d+)?\s*(?:m|mtr|meter|meters|pcs|unit|units)?\s*(?:x\s*\d+(?:\.\d+)?)?\s*\)\s*$/i, '')
    .trim();
}

async function buildAccountingItems(prisma, ispId, order, service = null, { bypassCatalogCache = false } = {}) {
  const tscSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'tscPercentage' } });
  const tscRate = number(tscSetting?.value || 10) / 100;

  const isTrial = Number(order.totalAmount || 0) === 0;

  const pkgCharges = Array.isArray(order.packagePrice?.oneTimeCharges) ? order.packagePrice.oneTimeCharges : [];
  const isTaxLine = (name = '') => {
    const cleaned = String(name || '').trim().toLowerCase();
    return cleaned === 'taxes & vat' || cleaned === 'tax & vat' || cleaned === 'vat' || cleaned === 'tax' || cleaned === 'taxes' || /^taxes\s*&\s*vat/i.test(cleaned);
  };
  const normPkgText = (v = '') => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const pkgNameCandidates = new Set(
    [
      order.packagePrice?.packageName,
      order.packagePrice?.packagePlanDetails?.planName,
      order.package
    ]
      .map(v => normPkgText(v))
      .filter(Boolean)
  );
  const pkgRefId = String(order.packagePrice?.referenceId || '').trim().toUpperCase();

  const matchesAnyPkgCharge = (it) => {
    const refKey = String(it.referenceId || '').trim().toUpperCase();
    const nameKey = String(it.itemName || '').split(' (')[0].trim().toUpperCase();
    return pkgCharges.some((c) => {
      const cRef = String(c.referenceId || '').trim().toUpperCase();
      const cName = String(c.name || '').split(' (')[0].trim().toUpperCase();
      return (refKey && cRef === refKey) || (nameKey && cName === nameKey);
    });
  };

  // Detect renewal orders so one-time setup charges (Drop Wire, Router, Service Charge, etc.) are never
  // pushed on renewal invoices (matching getCustomerById / local invoice PDF behavior).
  const isRenewalOrder = !isTrial && pkgCharges.length > 0
    ? await detectOrderIsRenewal(prisma, order)
    : false;

  const recurringPkgCharges = pkgCharges.filter(c => c && c.isRenewal === true);
  const nonRecurringRefs = new Set(
    pkgCharges.filter(c => c && c.isRenewal !== true && c.referenceId).map(c => String(c.referenceId).trim().toUpperCase())
  );
  const nonRecurringNames = new Set(
    pkgCharges.filter(c => c && c.isRenewal !== true && c.name).map(c => String(c.name).split(' (')[0].trim().toLowerCase())
  );
  const { isDropWireCharge } = require('../utils/dropWireHelper');

  const isNonRecurringOrderItem = (it) => {
    const ref = String(it.referenceId || '').trim().toUpperCase();
    const cleanNameLower = String(it.itemName || '').split(' (')[0].trim().toLowerCase();
    return Boolean(
      (ref && nonRecurringRefs.has(ref)) ||
      (cleanNameLower && nonRecurringNames.has(cleanNameLower)) ||
      isDropWireCharge({ name: it.itemName, referenceId: it.referenceId })
    );
  };

  // Load custom addon prices early so estimateGross can accurately price package/recurring charges when Order.items is sparse
  let customPrices = {};
  try {
    if (order.packagePrice?.addonPricesJson) {
      customPrices = typeof order.packagePrice.addonPricesJson === 'string'
        ? JSON.parse(order.packagePrice.addonPricesJson)
        : (order.packagePrice.addonPricesJson || {});
    }
  } catch (_) {
    customPrices = {};
  }
  const customPriceKeys = Object.keys(customPrices).map(Number).filter(n => Number.isFinite(n) && n > 0);
  const resolvedCustomPrices = {};
  if (customPriceKeys.length > 0) {
    const originalCharges = await prisma.OneTimeCharge.findMany({
      where: { id: { in: customPriceKeys } }
    });
    for (const oc of originalCharges) {
      const cleanName = (oc.name || '').split(' (')[0].trim().toUpperCase();
      resolvedCustomPrices[cleanName] = Number(customPrices[String(oc.id)]);
    }
  }

  const estimateGross = (itemsList) => {
    const mapped = itemsList.map(it => {
      const ref = String(it.referenceId || '').trim().toUpperCase();
      const nameKey = String(it.itemName || it.name || '').split(' (')[0].trim().toUpperCase();
      const matched = pkgCharges.find(c =>
        (ref && String(c.referenceId || '').trim().toUpperCase() === ref) ||
        (nameKey && String(c.name || '').split(' (')[0].trim().toUpperCase() === nameKey)
      );
      const isTaxable = matched ? matched.isTaxable !== false : true;
      const isTsc = matched ? (matched.isTscApplicable === true || /internet/i.test(nameKey)) : /internet/i.test(nameKey);
      const resolvedVal = it.itemPrice !== undefined && it.itemPrice !== null
        ? Number(it.itemPrice)
        : (resolvedCustomPrices[nameKey] !== undefined
          ? resolvedCustomPrices[nameKey]
          : (it.id !== undefined && customPrices[String(it.id)] !== undefined
            ? Number(customPrices[String(it.id)])
            : Number(it.amount ?? 0)));
      const price = Number.isFinite(resolvedVal) ? resolvedVal : 0;
      const tsc = isTsc ? price * tscRate : 0;
      const vat = isTaxable ? (price + tsc) * 0.13 : 0;
      return price + tsc + vat;
    });
    return mapped.reduce((a, b) => a + b, 0);
  };

  const discountAbs = extractOrderDiscountAmount(order);
  const expectedGross = Number(order.totalAmount || 0) + discountAbs;

  const baseOrderItems = (Array.isArray(order.items) ? order.items : []).filter((it) => {
    if (!it) return false;
    const ref = String(it.referenceId || '').trim().toUpperCase();
    if (ref === 'DISCOUNT' || number(it.itemPrice) < 0) return false;
    if (isTaxLine(it.itemName)) return false;
    // Skip legacy single-line order items that just store the package name instead of add-on charge items
    const itemNameNorm = normPkgText(it.itemName);
    const isPackageNameRow =
      (pkgNameCandidates.has(itemNameNorm) || (pkgRefId && ref === pkgRefId)) &&
      !matchesAnyPkgCharge(it);
    if (isPackageNameRow) return false;
    return true;
  });

  // Only strip non-recurring items if the invoice is a renewal (or total matches recurring-only pricing)
  // AND the full item list doesn't already match the order's actual total (e.g., renewal + extra router bought).
  const recurringOrderItems = recurringPkgCharges.length > 0
    ? baseOrderItems.filter(it => !isNonRecurringOrderItem(it))
    : baseOrderItems;
  let useRecurringOnly = isRenewalOrder;
  let inferredRenewal = isRenewalOrder;
  if (!isTrial && expectedGross > 0 && recurringPkgCharges.length > 0) {
    const renewAmt = Number(order.packagePrice?.renewAmountWithTax || 0);
    const initAmt = Number(order.packagePrice?.initialTotalWithTax || 0);
    const matchesPackageRenewAmt = renewAmt > 0 && Math.abs(renewAmt - expectedGross) <= 2 && (initAmt === 0 || Math.abs(initAmt - expectedGross) > 5);

    if (baseOrderItems.length > 0 && recurringOrderItems.length > 0 && recurringOrderItems.length < baseOrderItems.length) {
      const diffFull = Math.abs(estimateGross(baseOrderItems) - expectedGross);
      const diffRecurring = Math.abs(estimateGross(recurringOrderItems) - expectedGross);
      useRecurringOnly = diffRecurring <= diffFull;
      if (useRecurringOnly) inferredRenewal = true;
    } else if (baseOrderItems.length === 0 && pkgCharges.length > recurringPkgCharges.length) {
      const diffFull = Math.abs(estimateGross(pkgCharges) - expectedGross);
      const diffRecurring = Math.abs(estimateGross(recurringPkgCharges) - expectedGross);
      useRecurringOnly = isRenewalOrder
        ? diffRecurring <= diffFull + 1
        : ((diffRecurring + 5 < diffFull && diffRecurring <= 2) || matchesPackageRenewAmt);
      if (useRecurringOnly) inferredRenewal = true;
    } else if (baseOrderItems.length > 0 && recurringOrderItems.length === baseOrderItems.length && pkgCharges.length > recurringPkgCharges.length) {
      if (matchesPackageRenewAmt || Math.abs(estimateGross(recurringPkgCharges) - expectedGross) <= 2) {
        inferredRenewal = true;
      }
    }
  }

  const realOrderItems = useRecurringOnly && recurringOrderItems.length > 0 ? recurringOrderItems : baseOrderItems;
  const effectivePkgCharges = (useRecurringOnly && recurringPkgCharges.length > 0) ? recurringPkgCharges : pkgCharges;

  let charges = [];
  if (realOrderItems.length > 0) {
    charges = realOrderItems.map((it) => {
      const refKey = String(it.referenceId || '').trim().toUpperCase();
      const nameKey = String(it.itemName || '').split(' (')[0].trim().toUpperCase();
      const matchedPkgCharge = effectivePkgCharges.find((c) => {
        const cRef = String(c.referenceId || '').trim().toUpperCase();
        const cName = String(c.name || '').split(' (')[0].trim().toUpperCase();
        return (refKey && cRef === refKey) || (nameKey && cName === nameKey);
      });
      if (matchedPkgCharge) {
        const hasDeviceDashPrefix = /^(?:drop\s*wire|ont|router|set\s*top\s*box|stb)\s*-/i.test(String(it.itemName || ''));
        return {
          ...matchedPkgCharge,
          name: hasDeviceDashPrefix ? (it.itemName || matchedPkgCharge.name) : (matchedPkgCharge.name || it.itemName),
          amount: Number(it.itemPrice || 0),
          accountingBatchId: it.accountingBatchId ?? matchedPkgCharge.accountingBatchId ?? null,
          _fromOrderItem: true
        };
      }
      return {
        id: it.id || 0,
        name: it.itemName,
        referenceId: it.referenceId,
        code: it.referenceId ? it.referenceId.replace(/^INT-/, '') : null,
        isTaxable: true,
        isTscApplicable: String(it.itemName || '').toUpperCase().includes('INTERNET'),
        amount: Number(it.itemPrice || 0),
        accountingBatchId: it.accountingBatchId ?? null,
        _fromOrderItem: true
      };
    });
  } else if (effectivePkgCharges.length > 0) {
    charges = effectivePkgCharges;
  }

  // If we still have no charges, create the standard ones based on plan/package name
  if (charges.length === 0) {
    const packName = order.packagePrice?.packageName || order.packagePrice?.packagePlanDetails?.planName || order.package || '';
    const isTvBundle = /tv|nettv/i.test(packName);

    const catalogCharges = await prisma.OneTimeCharge.findMany({
      where: { ispId: Number(ispId), forPackageCreation: true, isDeleted: false }
    });

    const internetCharge = catalogCharges.find(c => c.name.toUpperCase().includes('INTERNET')) || { id: 10001, name: 'INTERNET', referenceId: 'INT-INT', code: 'INT', isTaxable: true, isTscApplicable: true, amount: 0 };
    const supportCharge = catalogCharges.find(c => c.name.toUpperCase().includes('SUPPORT') || c.name.toUpperCase().includes('MAINTENANCE')) || { id: 10002, name: 'SUPPORT & MAINTENANCE', referenceId: 'INT-SM', code: 'SM', isTaxable: true, isTscApplicable: false, amount: 0 };

    charges.push(internetCharge);
    charges.push(supportCharge);

    if (isTvBundle) {
      const nettvCharge = catalogCharges.find(c => c.name.toUpperCase().includes('NETTV') || c.name.toUpperCase().includes('NET TV')) || { id: 10003, name: 'NETTV CHARGE', referenceId: 'INT-NETTVKSN75', code: 'NETTVKSN75', isTaxable: true, isTscApplicable: false, amount: 0 };
      charges.push(nettvCharge);
    }
  }

  // Custom prices already loaded above for estimateGross and item mapping

  // Fetch Nepurix catalog items (cached per ISP for 5 minutes to avoid repeated 300KB+ downloads in bulk pushes)
  let nepurixItems = [];
  if (service && service.code === SERVICE_CODES.NEPURIX && service.client?.item?.list) {
    try {
      const cacheKey = String(ispId);
      const cached = global.__nepurixItemsCache?.get(cacheKey);
      if (!bypassCatalogCache && cached && (Date.now() - cached.ts) < 5 * 60 * 1000) {
        nepurixItems = cached.items;
      } else {
        nepurixItems = await service.client.item.list().catch(() => []);
        if (!global.__nepurixItemsCache) global.__nepurixItemsCache = new Map();
        global.__nepurixItemsCache.set(cacheKey, { ts: Date.now(), items: nepurixItems });
      }
    } catch (e) {
      console.warn('[NEPURIX] Failed to fetch items list for matching:', e.message);
    }
  }

  // Preload linked InventoryItem names so devices without accountingItemName still resolve to their exact inventory item name (e.g. "XPON wifi 6")
  const orderDevices = Array.isArray(order.customer?.devices) ? order.customer.devices : [];
  const invIdsToLookup = [...new Set(orderDevices.map(d => Number(d?.inventoryItemId)).filter(id => Number.isFinite(id) && id > 0))];
  const invNameById = new Map();
  if (invIdsToLookup.length > 0 && prisma?.inventoryItem?.findMany) {
    const invRows = await prisma.inventoryItem.findMany({
      where: { id: { in: invIdsToLookup } },
      select: { id: true, name: true }
    }).catch(() => []);
    for (const r of invRows) {
      if (r?.id && r?.name) invNameById.set(Number(r.id), String(r.name).trim());
    }
  }
  const findNepurixExactByName = (name) => {
    const target = cleanAccountingItemLabel(name || '').toUpperCase().trim();
    if (!target || !Array.isArray(nepurixItems) || nepurixItems.length === 0) return null;
    return nepurixItems.find(ni => String(ni.Name || '').toUpperCase().trim() === target) || null;
  };
  const resolveDeviceAccountingName = (dev, currentFinalName = null) => {
    if (!dev) return null;
    const candidates = [
      dev.accountingItemName,
      dev.inventoryItemId ? invNameById.get(Number(dev.inventoryItemId)) : null,
      dev.brand,
      dev.model
    ].map(v => cleanAccountingItemLabel(v || '')).filter(Boolean);
    if (candidates.length === 0) return null;
    if (Array.isArray(nepurixItems) && nepurixItems.length > 0) {
      const exactNepurix = candidates.find(c => Boolean(findNepurixExactByName(c)));
      if (exactNepurix) return exactNepurix;
      // Do not overwrite an item that already matches Nepurix catalog (e.g. "Double Play Router Dual Band Router 5G")
      // with an unrecognized local/branch device name (e.g. "Chakmake-ONT").
      if (currentFinalName && findNepurixExactByName(currentFinalName)) {
        return null;
      }
    }
    return candidates[0];
  };

  let itemsToUse = charges.map(charge => {
    const cleanChargeName = (charge.name || '').split(' (')[0].trim().toUpperCase();
    const customVal = charge._fromOrderItem
      ? Number(charge.amount || 0)
      : (resolvedCustomPrices[cleanChargeName] !== undefined
        ? resolvedCustomPrices[cleanChargeName]
        : customPrices[String(charge.id)]);

    let finalName = cleanAccountingItemLabel(charge.name || 'Package Item') || 'Package Item';
    let hasSelectedInventoryName = false;
    const devices = orderDevices;
    const cType = String(charge.itemType || '').toUpperCase();

    // Extract selected item if order item was formatted like "Drop Wire - <Item Name> (25m x 25)" or "ONT - <Item Name> - <SerialNumber>"
    const dashMatch = finalName.match(/^(?:drop\s*wire|ont|douplex\s*router|duplex\s*router|router|set\s*top\s*box|stb)\s*-\s*(.+)$/i);
    if (dashMatch && dashMatch[1]?.trim()) {
      let extracted = cleanAccountingItemLabel(dashMatch[1].trim());
      // Strip trailing " - <Device Serial Number>" if it matches one of the customer's devices
      for (const dev of devices) {
        const sn = String(dev?.serialNumber || dev?.ponSerial || '').trim();
        if (sn && extracted.toLowerCase().endsWith(` - ${sn.toLowerCase()}`)) {
          extracted = extracted.slice(0, -(sn.length + 3)).trim();
          break;
        }
      }
      if (extracted) {
        finalName = extracted;
        hasSelectedInventoryName = true;
      }
    }

    let resolvedBatchId = charge.accountingBatchId ? Number(charge.accountingBatchId) : null;
    if (cType === 'DROP_WIRE' || /drop\s*wire/i.test(charge.name || '') || String(charge.referenceId || '').toUpperCase() === 'INT-DW') {
      const dwDev = devices.find(d => String(d.deviceType || '').toUpperCase() === 'DROPWIRE');
      if (!resolvedBatchId && dwDev?.accountingBatchId) resolvedBatchId = Number(dwDev.accountingBatchId);
      const dwName = resolveDeviceAccountingName(dwDev, finalName);
      if (dwName) {
        finalName = cleanAccountingItemLabel(dwName);
        hasSelectedInventoryName = true;
      }
    } else if (cType === 'ONT' || /\bont\b/i.test(charge.name || '') || cType === 'ROUTER' || /router/i.test(charge.name || '') || String(charge.referenceId || '').toUpperCase() === 'INT-DR') {
      const ontDev = devices.find(d => ['ONT', 'ONU'].includes(String(d.deviceType || '').toUpperCase()))
        || devices.find(d => String(d.deviceType || '').toUpperCase() === 'ROUTER');
      if (!resolvedBatchId && ontDev?.accountingBatchId) resolvedBatchId = Number(ontDev.accountingBatchId);
      const ontName = resolveDeviceAccountingName(ontDev, finalName);
      if (ontName) {
        finalName = cleanAccountingItemLabel(ontName);
        hasSelectedInventoryName = true;
      }
    } else if (cType === 'SET_TOP_BOX' || /\bstb\b|set\s*top\s*box/i.test(charge.name || '')) {
      const stbDev = devices.find(d => String(d.deviceType || '').toUpperCase() === 'STB');
      if (!resolvedBatchId && stbDev?.accountingBatchId) resolvedBatchId = Number(stbDev.accountingBatchId);
      const stbName = resolveDeviceAccountingName(stbDev, finalName);
      if (stbName) {
        finalName = cleanAccountingItemLabel(stbName);
        hasSelectedInventoryName = true;
      }
    }

    // Tax rules from database OneTimeCharge record (guarantee Internet=TSC+VAT and Support=VAT even if imported duplicate has 0)
    const isInternetLine = /internet/i.test(finalName) || String(charge.referenceId || '').toUpperCase() === 'INT-INT';
    const isSupportLine = /support/i.test(finalName) || String(charge.referenceId || '').toUpperCase() === 'INT-SM';
    let finalIsTaxable = (isInternetLine || isSupportLine) ? true : (charge.isTaxable !== false);
    let finalIsTscApplicable = isInternetLine ? true : (charge.isTscApplicable === true);
    const finalAllowDiscount = charge.allowDiscount === true;

    console.log(`[ACCOUNTING ITEM] "${finalName}" DB: isTaxable=${charge.isTaxable}, isTscApplicable=${charge.isTscApplicable} => resolved: taxable=${finalIsTaxable}, tsc=${finalIsTscApplicable}`);

    // Override with Nepurix catalog item properties if matched
    if (Array.isArray(nepurixItems) && nepurixItems.length > 0) {
      const selectedTargetName = String(finalName || '').toUpperCase().trim();
      let match = hasSelectedInventoryName
        ? nepurixItems.find(ni => String(ni.Name || '').toUpperCase().trim() === selectedTargetName)
        : null;

      if (match && match.Name) {
        finalName = String(match.Name).trim();
      } else if (!match && !hasSelectedInventoryName) {
        // Only match by code/referenceId/base name for non-inventory package items (Internet, Support, Service Charge, etc.)
        // Never silently overwrite a user-selected inventory item with a generic fallback item.
        const cleanedChargeName = cleanAccountingItemLabel(charge.name || '').toUpperCase().trim();
        match = nepurixItems.find(ni => {
          const niCode = String(ni.Code || '').toUpperCase().trim();
          const niRef = String(ni.ReferenceId || '').toUpperCase().trim();
          const niName = String(ni.Name || '').toUpperCase().trim();

          const chargeCode = String(charge.code || '').toUpperCase().trim();
          const chargeRef = String(charge.referenceId || '').toUpperCase().trim();

          return (chargeCode && niCode === chargeCode) ||
            (chargeRef && niRef === chargeRef) ||
            (chargeRef && niCode === chargeRef) ||
            (cleanedChargeName && niName === cleanedChargeName);
        });
      }

      if (match) {
        const parsedTax = parseAccountingItemTaxFlags(match, finalIsTaxable, finalIsTscApplicable);
        finalIsTaxable = parsedTax.isTaxable || finalIsTaxable;
        finalIsTscApplicable = parsedTax.isTscApplicable || finalIsTscApplicable;
        console.log(`[ACCOUNTING ITEM] "${finalName}" Nepurix match: Tax=${match.Tax ?? null}, IsTaxable=${match.IsTaxable}, IsExcisable=${match.IsExcisable} => final: taxable=${finalIsTaxable}, tsc=${finalIsTscApplicable}`);
      }

      return {
        itemName: finalName,
        referenceId: charge.referenceId || null,
        itemPrice: customVal !== undefined ? Number(customVal) : Number(charge.amount || 0),
        isTaxable: finalIsTaxable,
        isTscApplicable: finalIsTscApplicable,
        allowDiscount: finalAllowDiscount,
        quantity: 1,
        batchId: Number.isInteger(resolvedBatchId) && resolvedBatchId > 0 ? resolvedBatchId : null,
        accountingItemId: match?.Id != null ? String(match.Id) : (charge.accountingItemId ? String(charge.accountingItemId) : null)
      };
    }

    return {
      itemName: finalName,
      referenceId: charge.referenceId || null,
      itemPrice: customVal !== undefined ? Number(customVal) : Number(charge.amount || 0),
      isTaxable: finalIsTaxable,
      isTscApplicable: finalIsTscApplicable,
      allowDiscount: finalAllowDiscount,
      quantity: 1,
      batchId: Number.isInteger(resolvedBatchId) && resolvedBatchId > 0 ? resolvedBatchId : null,
      accountingItemId: charge.accountingItemId ? String(charge.accountingItemId) : null
    };
  });

  // Distribute total net amount if it's not a trial and sum of items is 0
  const sumOfPrices = itemsToUse.reduce((s, it) => s + it.itemPrice, 0);
  if (!isTrial && sumOfPrices === 0) {
    const netAmount = Number(order.totalAmount || 0);
    const tvItem = itemsToUse.find(it => /tv|nettv/i.test(it.itemName));

    let allocatedNets = itemsToUse.map(it => {
      if (tvItem) {
        if (/internet/i.test(it.itemName)) return round(netAmount * 0.375);
        if (/support/i.test(it.itemName)) return round(netAmount * 0.375);
        if (/tv|nettv/i.test(it.itemName)) return round(netAmount * 0.25);
      } else {
        if (/internet/i.test(it.itemName)) return round(netAmount * 0.50);
        if (/support/i.test(it.itemName)) return round(netAmount * 0.50);
      }
      return 0;
    });

    const totalAllocated = allocatedNets.reduce((s, v) => s + v, 0);
    if (totalAllocated === 0) {
      allocatedNets = itemsToUse.map(() => round(netAmount / itemsToUse.length));
    }

    const sumAllocated = allocatedNets.reduce((s, v) => s + v, 0);
    const diff = round(netAmount - sumAllocated);
    if (diff !== 0 && allocatedNets.length > 0) {
      const adjustIdx = allocatedNets.findIndex(v => v > 0) !== -1 ? allocatedNets.findIndex(v => v > 0) : allocatedNets.length - 1;
      allocatedNets[adjustIdx] = round(allocatedNets[adjustIdx] + diff);
    }

    itemsToUse = itemsToUse.map((it, idx) => {
      const allocatedNet = allocatedNets[idx];
      let basicPrice = 0;
      if (it.isTaxable && it.isTscApplicable) {
        basicPrice = allocatedNet / ((1 + tscRate) * 1.13);
      } else if (it.isTaxable) {
        basicPrice = allocatedNet / 1.13;
      } else {
        basicPrice = allocatedNet;
      }

      return {
        ...it,
        itemPrice: round(basicPrice)
      };
    });
  }

  Object.defineProperty(itemsToUse, '_isRenewalOrder', {
    value: Boolean(inferredRenewal),
    enumerable: false
  });
  return itemsToUse;
}

function extractOrderDiscountAmount(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  const total = items.reduce((sum, it) => {
    const ref = String(it?.referenceId || '').trim().toUpperCase();
    const price = number(it?.itemPrice);
    if (ref === 'DISCOUNT' || price < 0) {
      return sum + Math.abs(price);
    }
    return sum;
  }, 0);
  return round(total);
}

function allocateOrderDiscountWithGuard(itemsToUse, order, tscRate, mode = 'PROPORTIONAL_AMOUNT') {
  const orderDiscount = extractOrderDiscountAmount(order);
  const allocation = allocateTaxAwareDiscount(itemsToUse, orderDiscount, tscRate, mode);
  const isZeroTotalDiscount =
    Number(order?.totalAmount ?? 0) <= 0 &&
    (orderDiscount > 0 || String(order?.paymentId || '').toUpperCase().includes('DISCOUNT_100'));

  if (isZeroTotalDiscount && allocation.netTotal > 0.01 && allocation.subTotal > 0) {
    // When a 100% discount was stored pre-tax in order.items, re-allocate using the full gross (tax-inclusive) total
    // so every line discounts to 0 and taxableAmount / netAmount both become 0.
    const grossAlloc = allocateTaxAwareDiscount(itemsToUse, 0, tscRate, mode);
    return allocateTaxAwareDiscount(itemsToUse, grossAlloc.netTotal, tscRate, mode);
  }
  return allocation;
}

async function buildNepurixPayload(prisma, ispId, order, customItemsToUse = null, service = null) {
  const tscSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'tscPercentage' } });
  const tscRate = number(tscSetting?.value || 10) / 100;

  const isTrial = Number(order.totalAmount || 0) === 0;
  const rawItemsToUse = customItemsToUse || await buildAccountingItems(prisma, ispId, order, service);
  const itemsToUse = rawItemsToUse.filter(item => {
    const ref = String(item?.referenceId || '').trim().toUpperCase();
    return ref !== 'DISCOUNT' && number(item.itemPrice) >= 0;
  });

  const discModeSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'discountAllocationMode' } }).catch(() => null);
  const allocation = allocateOrderDiscountWithGuard(itemsToUse, order, tscRate, discModeSetting?.value || 'PROPORTIONAL_AMOUNT');

  // Resolve any missing batchId from local InventoryItemBatch cache, and live-fetch from accounting service if still missing
  const missingBatchLines = allocation.lines.filter(l => !l.batchId);
  const batchFallbackByAccId = new Map();
  const batchFallbackByName = new Map();
  if (missingBatchLines.length > 0 && prisma?.inventoryItemBatch) {
    const accIds = [...new Set(missingBatchLines.map(l => l.accountingItemId).filter(Boolean).map(String))];
    const names = [...new Set(missingBatchLines.map(l => l.itemName).filter(Boolean).map(String))];
    const candidateBatches = (accIds.length || names.length)
      ? await prisma.inventoryItemBatch.findMany({
          where: {
            ispId: Number(ispId),
            stockQty: { gt: 0 },
            OR: [
              ...(accIds.length ? [{ accountingItemId: { in: accIds } }] : []),
              ...(names.length ? [{ itemName: { in: names } }] : [])
            ]
          },
          orderBy: [{ accountingBatchId: 'asc' }],
          select: { accountingBatchId: true, accountingItemId: true, itemName: true }
        }).catch(() => [])
      : [];
    for (const cb of candidateBatches) {
      if (cb.accountingItemId && !batchFallbackByAccId.has(String(cb.accountingItemId))) {
        batchFallbackByAccId.set(String(cb.accountingItemId), Number(cb.accountingBatchId));
      }
      const nKey = String(cb.itemName || '').trim().toLowerCase();
      if (nKey && !batchFallbackByName.has(nKey)) {
        batchFallbackByName.set(nKey, Number(cb.accountingBatchId));
      }
    }

    // Live fallback via accounting item-batch endpoint (cached in memory for 10 min per ISP+ItemId)
    if (service?.client?.itemBatch?.list) {
      if (!global.__accountingItemBatchCache) global.__accountingItemBatchCache = new Map();
      const missingAccIds = accIds.filter((aid) => !batchFallbackByAccId.has(aid));
      for (const aid of missingAccIds) {
        const cacheKey = `${ispId}:${aid}`;
        const cached = global.__accountingItemBatchCache.get(cacheKey);
        if (cached && (Date.now() - cached.ts) < 10 * 60 * 1000) {
          if (cached.batchId) batchFallbackByAccId.set(aid, cached.batchId);
          continue;
        }
        try {
          const resp = await service.client.itemBatch.list(aid);
          const list = Array.isArray(resp)
            ? resp
            : (Array.isArray(resp?.Data) ? resp.Data : (Array.isArray(resp?.data) ? resp.data : []));
          const firstRow = list.find((r) => Number(r?.StockQty ?? r?.stockQty ?? 1) > 0) || list[0];
          const firstBId = firstRow ? Number(firstRow.BatchId ?? firstRow.batchId ?? firstRow.Id ?? firstRow.id) : null;
          const validBId = Number.isInteger(firstBId) && firstBId > 0 ? firstBId : null;
          global.__accountingItemBatchCache.set(cacheKey, { ts: Date.now(), batchId: validBId });
          if (validBId) {
            batchFallbackByAccId.set(aid, validBId);
            // Persist to local OneTimeCharge / InventoryItemBatch for future fast lookups
            const lineMatch = missingBatchLines.find((l) => String(l.accountingItemId) === aid);
            await prisma.oneTimeCharge.updateMany({
              where: {
                ispId: Number(ispId),
                isDeleted: false,
                OR: [
                  { accountingItemId: aid },
                  ...(lineMatch?.itemName ? [{ name: lineMatch.itemName }] : [])
                ]
              },
              data: { accountingItemId: aid, accountingBatchId: validBId }
            }).catch(() => {});
            await prisma.inventoryItemBatch.upsert({
              where: {
                ispId_accountingProvider_accountingBatchId: {
                  ispId: Number(ispId),
                  accountingProvider: String(service.code || 'NEPURIX'),
                  accountingBatchId: validBId
                }
              },
              update: {
                accountingItemId: aid,
                itemName: String(firstRow?.Item || lineMatch?.itemName || '').trim() || null,
                batchNo: firstRow?.BatchNo ? String(firstRow.BatchNo).trim() : null,
                stockQty: Number(firstRow?.StockQty ?? 1),
                lastSyncedAt: new Date()
              },
              create: {
                ispId: Number(ispId),
                accountingItemId: aid,
                accountingBatchId: validBId,
                accountingProvider: String(service.code || 'NEPURIX'),
                itemName: String(firstRow?.Item || lineMatch?.itemName || '').trim() || null,
                batchNo: firstRow?.BatchNo ? String(firstRow.BatchNo).trim() : null,
                stockQty: Number(firstRow?.StockQty ?? 1),
                status: 'IN_STOCK',
                lastSyncedAt: new Date()
              }
            }).catch(() => {});
          }
        } catch (_) {
          global.__accountingItemBatchCache.set(cacheKey, { ts: Date.now(), batchId: null });
        }
      }
    }
  }

  const detail = allocation.lines.map(line => {
    const qty = line.quantity || 1;
    const netLineAmount = round(line.newAmount);
    const netUnitRate = qty > 1 ? round(netLineAmount / qty) : netLineAmount;
    const resolvedBatchId =
      (Number.isInteger(Number(line.batchId)) && Number(line.batchId) > 0 ? Number(line.batchId) : null) ||
      (line.accountingItemId ? batchFallbackByAccId.get(String(line.accountingItemId)) : null) ||
      batchFallbackByName.get(String(line.itemName || '').trim().toLowerCase()) ||
      null;
    return {
      item: line.itemName,
      ...(resolvedBatchId ? { batchId: resolvedBatchId } : {}),
      quantity: qty,
      rate: netUnitRate,
      basicAmount: netLineAmount,
      discountAmount: null,
      amount: netLineAmount,
      tax: taxName(line.isTaxable !== false, line.isTscApplicable === true)
    };
  }).filter(d => d.rate > 0 || d.amount > 0 || isTrial);

  const subTotal = round(allocation.netSubTotal);
  const effectiveDiscount = allocation.totalPreTaxDiscount;
  const netSubTotal = allocation.netSubTotal;
  const taxableAmount = allocation.taxableAmount;
  const calculatedNet = allocation.netTotal;

  const lead = order.customer?.lead || {};
  const combinedFirstName = [lead.firstName, lead.middleName].map(s => String(s || '').trim()).filter(Boolean).join(' ');
  const customerName = [combinedFirstName, String(lead.lastName || '').trim()].filter(Boolean).join(' ').trim() || order.customer?.customerUniqueId;
  const packageName = order.packagePrice?.packagePlanDetails?.planName || order.packagePrice?.packageName || null;
  const packageDuration = order.packagePrice?.packageDuration || null;
  const packageLabel = [packageName, packageDuration].filter(Boolean).join(' - ') || null;
  const radiusUsername = order.customer?.connectionUsers?.[0]?.username || null;

  const finTagDetail = [];
  let orgNode = null;
  let branchNode = null;
  if (order.customer?.subBranch) {
    orgNode = order.customer.subBranch.parent || order.customer.branch || null;
    branchNode = order.customer.subBranch;
  } else if (order.customer?.branch?.parent) {
    orgNode = order.customer.branch.parent;
    branchNode = order.customer.branch;
  } else if (order.customer?.branch) {
    if (order.customer.branch.parentId) {
      branchNode = order.customer.branch;
    } else {
      orgNode = order.customer.branch;
    }
  }
  if (orgNode && (orgNode.accountingFinTag || orgNode.name)) {
    finTagDetail.push({
      category: orgNode.accountingFinTagCategory || 'Organization',
      finTag: orgNode.accountingFinTag || orgNode.name
    });
  }
  if (branchNode && (branchNode.accountingFinTag || branchNode.name) && branchNode.id !== orgNode?.id) {
    finTagDetail.push({
      category: branchNode.accountingFinTagCategory || 'Branch',
      finTag: branchNode.accountingFinTag || branchNode.name
    });
  }
  const isRenewalConnection = rawItemsToUse?._isRenewalOrder !== undefined
    ? Boolean(rawItemsToUse._isRenewalOrder) || await detectOrderIsRenewal(prisma, order)
    : await detectOrderIsRenewal(prisma, order);
  finTagDetail.push({
    category: 'Connection Type',
    finTag: isRenewalConnection ? 'Renew' : 'New Connection'
  });

  const isReseller = resolveCustomerReseller(order.customer);
  const isCreditInvoice =
    String(order.paymentMethod?.code || '').trim().toUpperCase().includes('CREDIT') ||
    String(order.paymentId || '').trim().toUpperCase().includes('CREDIT');
  const resolvedInvoiceType = isCreditInvoice ? 'Credit' : 'Cash';
  const resolvedPaymentMode = isReseller && !isCreditInvoice
    ? 'Reseller'
    : formatPaymentModeLabel({
      value: order.paymentId,
      methodName: order.paymentMethod?.name,
      isCredit: isCreditInvoice,
      isReseller: false
    });
  const finalNetAmount = netSubTotal <= 0 ? 0 : round(order.totalAmount !== undefined && order.totalAmount !== null ? order.totalAmount : calculatedNet);

  const payload = {
    invoiceType: resolvedInvoiceType,
    paymentMode: resolvedPaymentMode,
    customer: customerName,
    UserName: radiusUsername || order.customer?.customerUniqueId,
    date: dateOnly(order.orderDate),
    remarks: `Invoice of ${radiusUsername || order.customer?.customerUniqueId} - ${order.invoiceId || order.id}${packageLabel ? ` (${packageLabel})` : ''}`,
    subTotal,
    taxableAmount,
    discount: null,
    netAmount: finalNetAmount,
    package: packageLabel || packageName,
    packageAmount: finalNetAmount,
    activationDate: convertToNepaliDate(order.packageStart),
    deactivationDate: convertToNepaliDate(order.packageEnd),
    detail,
    ...(finTagDetail.length > 0 ? { finTagDetail } : {})
  };

  console.log('[NEPURIX PAYLOAD DEBUG]:', JSON.stringify(payload, null, 2));

  return payload;
}

function buildTshulPayload(order, rawItemsToUse, tscPercentage = 10, discountAllocationMode = 'PROPORTIONAL_AMOUNT') {
  const lead = order.customer?.lead || {};
  const customerReferenceId = order.customer?.customerUniqueId || `CUST-${order.customerId}`;
  const isReseller = resolveCustomerReseller(order.customer);
  const isCreditInvoice =
    String(order.paymentMethod?.code || '').trim().toUpperCase().includes('CREDIT') ||
    String(order.paymentId || '').trim().toUpperCase().includes('CREDIT');
  const resolvedInvoiceType = isCreditInvoice ? 'Credit' : 'Cash';
  const resolvedPaymentMode = isReseller && !isCreditInvoice
    ? 'Reseller'
    : formatPaymentModeLabel({
      value: order.paymentId,
      methodName: order.paymentMethod?.name,
      isCredit: isCreditInvoice,
      isReseller: false
    });

  const itemsToUse = (rawItemsToUse || []).filter(item => {
    const ref = String(item?.referenceId || '').trim().toUpperCase();
    return ref !== 'DISCOUNT' && number(item.itemPrice) >= 0;
  });
  const tscRate = number(tscPercentage || 10) / 100;
  const allocation = allocateOrderDiscountWithGuard(itemsToUse, order, tscRate, discountAllocationMode);
  const netAmount = allocation.netSubTotal <= 0 ? 0 : round(order.totalAmount !== undefined && order.totalAmount !== null ? order.totalAmount : allocation.netTotal);

  return {
    InvoiceType: resolvedInvoiceType,
    PaymentMode: resolvedPaymentMode,
    Date: dateOnly(order.orderDate),
    SubTotal: allocation.subTotal,
    Discount: allocation.totalPreTaxDiscount,
    DiscountAmount: allocation.totalPreTaxDiscount,
    TaxableAmount: allocation.taxableAmount,
    NetAmount: netAmount,
    CustomerReferenceId: customerReferenceId,
    OtherCustomerName: [
      [lead.firstName, lead.middleName].map(s => String(s || '').trim()).filter(Boolean).join(' '),
      String(lead.lastName || '').trim()
    ].filter(Boolean).join(' ').trim(),
    OtherCustomerMobile: lead.phoneNumber || '',
    Detail: allocation.lines.map(line => ({
      ItemReferenceId: line.referenceId,
      Quantity: line.quantity || 1,
      Rate: line.rate,
      BasicAmount: line.basicAmount,
      Amount: line.newAmount,
      DiscountAmount: line.discountAmount || 0
    }))
  };
}

function isCancelledOrder(order) {
  if (!order) return true;
  if (order.isDeleted === true || order.isActive === false) return true;
  const payUpper = String(order.paymentId || '').trim().toUpperCase();
  if (payUpper === 'CANCELLED' || payUpper.includes('CANCEL')) return true;
  if (Array.isArray(order.items) && order.items.some(it => String(it?.referenceId || '').trim().toUpperCase() === 'CANCELLED' || /^cancelled:/i.test(String(it?.itemName || '').trim()))) {
    return true;
  }
  return false;
}

async function syncOrderToAccounting(prisma, ispId, orderId) {
  const order = await loadOrder(prisma, ispId, orderId);
  if (isCancelledOrder(order)) {
    console.log(`[ACCOUNTING SYNC] Skipped cancelled order #${order?.id || orderId}`);
    return { skipped: true, reason: 'Cancelled invoice cannot be synced to accounting' };
  }
  const isCreditOrder = String(order?.paymentId || '').trim().toUpperCase().includes('CREDIT');
  if (!order || (!order.isPaid && !isCreditOrder) || !order.items.length) return null;
  if (order.accountingInvoiceId) return { provider: order.accountingProvider, id: order.accountingInvoiceId, url: order.accountingInvoiceUrl };

  // Respect Reseller Accounting Sync toggle (default false for resellers)
  if (!resolveCustomerResellerAccountingSync(order.customer)) {
    console.log(`[ACCOUNTING SYNC] Skipped order #${order.id} (resellerSyncToAccounting=false)`);
    return { skipped: true, reason: 'Accounting sync is disabled for this Reseller branch' };
  }

  // Respect System Settings: skip 100% Discount & 100% Settlement invoices by default (only send if explicitly enabled)
  const [fullDiscountSetting, fullSettlementSetting] = await Promise.all([
    prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'syncFullDiscountInvoicesToAccounting' }, select: { value: true } }).catch(() => null),
    prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'syncFullSettlementInvoicesToAccounting' }, select: { value: true } }).catch(() => null)
  ]);
  const allowFullDiscountSync = String(fullDiscountSetting?.value || 'false').toLowerCase() === 'true';
  const allowFullSettlementSync = String(fullSettlementSetting?.value || 'false').toLowerCase() === 'true';

  const payIdUpper = String(order.paymentId || '').trim().toUpperCase();
  const isFullSettlementOrder =
    payIdUpper.includes('FULL_SETTLE') ||
    payIdUpper.includes('SETTLE_100') ||
    (Array.isArray(order.items) && order.items.some(it => String(it?.referenceId || '').trim().toUpperCase().includes('FULL_SETTLE')));
  const isFullDiscountOrder =
    Number(order.totalAmount || 0) <= 0 ||
    payIdUpper.includes('DISCOUNT_100') ||
    payIdUpper.includes('100_DISCOUNT');

  if (isFullSettlementOrder && !allowFullSettlementSync) {
    console.log(`[ACCOUNTING SYNC] Skipped 100% settled invoice #${order.id} (syncFullSettlementInvoicesToAccounting=false)`);
    return { skipped: true, reason: '100% Settled invoices are excluded from Accounting sync in System Settings' };
  }
  if (isFullDiscountOrder && !allowFullDiscountSync) {
    console.log(`[ACCOUNTING SYNC] Skipped 100% discounted/zero invoice #${order.id} (syncFullDiscountInvoicesToAccounting=false)`);
    return { skipped: true, reason: '100% Discounted / zero-amount invoices are excluded from Accounting sync in System Settings' };
  }

  // Respect System Setting: syncFirstInvoiceToAccounting (default true)
  const firstInvSetting = await prisma.iSPSettings.findFirst({
    where: { ispId: Number(ispId), key: 'syncFirstInvoiceToAccounting' },
    select: { value: true }
  }).catch(() => null);
  if (firstInvSetting && String(firstInvSetting.value).toLowerCase() === 'false') {
    const earlierPaidCount = await prisma.customerOrderManagement.count({
      where: {
        customerId: order.customerId,
        id: { lt: order.id },
        isDeleted: false,
        isActive: true,
        isPaid: true,
        totalAmount: { gt: 0 },
        OR: [{ paymentId: null }, { NOT: { paymentId: { contains: 'CANCEL' } } }]
      }
    }).catch(() => 0);
    if (earlierPaidCount === 0) {
      console.log(`[ACCOUNTING SYNC] Skipped first invoice #${order.id} (syncFirstInvoiceToAccounting=false)`);
      return { skipped: true, reason: 'First invoice accounting sync is disabled in System Settings' };
    }
  }

  const service = await getEnabledAccountingClient(prisma, ispId);
  if (!service) {
    console.log(`[ACCOUNTING SYNC] No billing/accounting provider enabled for ispId: ${ispId}`);
    return null;
  }

  console.log(`[ACCOUNTING SYNC REQUEST] Syncing order ${orderId} to provider ${service.code}...`);

  const endpoint = service.code === SERVICE_CODES.NEPURIX
    ? '/api/v1/sales-invoices'
    : '/api/v1/sales-invoice';
  let payload = null;
  let apiResult = null;

  try {
    const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
    await ensureFinanceSchemaOnce(prisma);

    const itemsToUse = await buildAccountingItems(prisma, ispId, order, service, { bypassCatalogCache: true });
    const tscSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'tscPercentage' } });
    const discModeSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'discountAllocationMode' } }).catch(() => null);
    const tscPct = number(tscSetting?.value || 10);
    payload = service.code === SERVICE_CODES.NEPURIX
      ? await buildNepurixPayload(prisma, ispId, order, itemsToUse, service)
      : buildTshulPayload(order, itemsToUse, tscPct, discModeSetting?.value || 'PROPORTIONAL_AMOUNT');

    console.log(`[ACCOUNTING SYNC] Creating invoice on ${service.code} with payload:`, JSON.stringify(payload));
    let result = null;
    const maxDeadlockRetries = 3;
    for (let attempt = 0; attempt <= maxDeadlockRetries; attempt++) {
      try {
        result = await service.client.sales.create(payload);
        apiResult = result ?? null;
        if (result && result.Error) {
          const errStr = String(result.Error);
          if (/deadlock|lock resources|rerun the transaction/i.test(errStr) && attempt < maxDeadlockRetries) {
            const delayMs = (attempt + 1) * 800 + Math.floor(Math.random() * 400);
            console.warn(`[ACCOUNTING SYNC] Deadlock detected on attempt ${attempt + 1} for order ${order.id}, retrying in ${delayMs}ms...`);
            await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }
          console.error(`[ACCOUNTING SYNC ERROR] ${service.code} API error:`, result.Error);
          throw new Error(`Nepurix API Error: ${result.Error}`);
        }
        break;
      } catch (createErr) {
        const msg = String(createErr?.message || createErr || '');
        if (/deadlock|lock resources|rerun the transaction/i.test(msg) && attempt < maxDeadlockRetries) {
          const delayMs = (attempt + 1) * 800 + Math.floor(Math.random() * 400);
          console.warn(`[ACCOUNTING SYNC] Deadlock exception on attempt ${attempt + 1} for order ${order.id}, retrying in ${delayMs}ms...`);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw createErr;
      }
    }

    const data = result?.Data || result?.data || result || {};
    const id = data.Id ?? data.id ?? data.ReferenceId ?? data.referenceId;
    const url = safeUrl(data.InvoicePrintUrl ?? data.invoicePrintUrl ?? data.PrintUrl ?? null);

    if (!id) {
      console.error(`[ACCOUNTING SYNC ERROR] No invoice ID returned from ${service.code}. Response:`, JSON.stringify(result));
      throw new Error(result?.Message || 'Accounting service did not return a sales invoice ID');
    }

    console.log(`[ACCOUNTING SYNC SUCCESS] Invoice successfully synced to ${service.code}. Invoice ID: ${id}`);

    await prisma.accountingApiLog.create({
      data: {
        ispId: Number(ispId),
        orderId: order.id,
        invoiceId: order.invoiceId ? String(order.invoiceId) : null,
        provider: service.code,
        method: 'POST',
        endpoint,
        requestPayload: payload,
        responsePayload: apiResult,
        statusCode: Number(result?.Status || 200),
        success: true
      }
    }).catch((logErr) => console.warn('[ACCOUNTING API LOG] Failed to write log:', logErr.message));

    await prisma.customerOrderManagement.update({
      where: { id: order.id },
      data: {
        accountingProvider: service.code,
        accountingInvoiceId: String(id),
        accountingInvoiceUrl: url,
        accountingSyncError: null,
        accountingApiEndpoint: `POST ${endpoint}`,
        accountingApiPayload: payload,
        accountingApiResponse: apiResult
      }
    });
    return { provider: service.code, id: String(id), url, data };
  } catch (error) {
    console.error(`[ACCOUNTING SYNC ERROR] Exception during sync for order ${orderId}:`, error.message);
    await prisma.accountingApiLog.create({
      data: {
        ispId: Number(ispId),
        orderId: order.id,
        invoiceId: order.invoiceId ? String(order.invoiceId) : null,
        provider: service.code,
        method: 'POST',
        endpoint,
        requestPayload: payload,
        responsePayload: apiResult || { error: String(error.message || error) },
        statusCode: Number(apiResult?.Status || error?.statusCode || 500),
        success: false,
        errorMessage: String(error.message || error).slice(0, 2000)
      }
    }).catch(() => { });
    await prisma.customerOrderManagement.update({
      where: { id: order.id },
      data: {
        accountingProvider: service.code,
        accountingSyncError: String(error.message || error).slice(0, 2000),
        accountingApiEndpoint: `POST ${endpoint}`,
        ...(payload ? { accountingApiPayload: payload } : {}),
        ...(apiResult ? { accountingApiResponse: apiResult } : {})
      }
    }).catch(() => { });
    throw error;
  }
}

async function fetchAccountingInvoices(prisma, ispId, orders, { liveRefresh = false } = {}) {
  const eligible = orders.filter(order => order.accountingInvoiceId);
  if (!eligible.length) return new Map();

  // Fast path: return cached invoice IDs and print URLs directly from DB to keep invoice list fast.
  if (!liveRefresh) {
    return new Map(
      eligible.map(order => [
        order.id,
        {
          id: order.accountingInvoiceId,
          invoicePrintUrl: order.accountingInvoiceUrl || null
        }
      ])
    );
  }

  const service = await getEnabledAccountingClient(prisma, ispId);
  if (!service) return new Map();

  console.log(`[ACCOUNTING FETCH] Fetching ${eligible.length} invoices using provider ${service.code}...`);

  const pairs = await Promise.all(eligible.map(async order => {
    if (order.accountingProvider && order.accountingProvider !== service.code) return [order.id, null];
    try {
      console.log(`[ACCOUNTING FETCH REQUEST] Fetching invoice ${order.accountingInvoiceId} from ${service.code}...`);
      const invoice = await service.client.sales.get(order.accountingInvoiceId);
      console.log(`[ACCOUNTING FETCH SUCCESS] Invoice ${order.accountingInvoiceId} fetched successfully`);
      return [order.id, invoice?.Data || invoice?.data || invoice];
    } catch (error) {
      console.error(`[ACCOUNTING FETCH ERROR] Failed to fetch invoice ${order.accountingInvoiceId}:`, error.message);
      return [order.id, { id: order.accountingInvoiceId, invoicePrintUrl: order.accountingInvoiceUrl, fetchError: error.message }];
    }
  }));
  return new Map(pairs);
}

async function revalidateAccountingInvoice(prisma, ispId, { orderId = null, accountingInvoiceId = null, apiPath = '', method = 'POST' } = {}) {
  const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
  await ensureFinanceSchemaOnce(prisma);

  const where = {
    isDeleted: false,
    customer: { ispId: Number(ispId) }
  };
  if (orderId) {
    const parsedNum = Number(orderId);
    where.OR = [
      ...(!isNaN(parsedNum) ? [{ id: parsedNum }] : []),
      { invoiceId: String(orderId).trim() }
    ];
  } else if (accountingInvoiceId) {
    where.accountingInvoiceId = String(accountingInvoiceId).trim();
  } else {
    throw new Error('orderId or accountingInvoiceId is required');
  }

  const orderRow = await prisma.customerOrderManagement.findFirst({
    where,
    select: { id: true, invoiceId: true, accountingInvoiceId: true }
  });
  if (!orderRow) {
    throw new Error('Matching order/invoice not found');
  }

  const order = await loadOrder(prisma, ispId, orderRow.id);
  if (!order) {
    throw new Error(`Order #${orderRow.id} could not be loaded`);
  }
  if (isCancelledOrder(order)) {
    throw new Error(`Order #${order.id} is cancelled and cannot be synced/updated in accounting`);
  }

  const targetAccountingId = accountingInvoiceId
    ? String(accountingInvoiceId).trim()
    : (order.accountingInvoiceId ? String(order.accountingInvoiceId).trim() : '');
  if (!targetAccountingId) {
    throw new Error(`Order #${order.id} does not have an accountingInvoiceId yet`);
  }

  const service = await getEnabledAccountingClient(prisma, ispId);
  if (!service) {
    throw new Error('No active accounting service is enabled for this ISP');
  }

  const normalizedMethod = String(method || 'POST').trim().toUpperCase();
  const rawTemplate = String(apiPath || '').trim() || '/api/v1/update-sales-invoices';
  const resolvedEndpoint = rawTemplate
    .replace(/\{id\}/gi, encodeURIComponent(targetAccountingId))
    .replace(/\{orderId\}/gi, encodeURIComponent(String(order.id)))
    .replace(/\{invoiceId\}/gi, encodeURIComponent(String(order.invoiceId || order.id)));

  let payload = null;
  let apiResult = null;
  try {
    const itemsToUse = await buildAccountingItems(prisma, ispId, order, service, { bypassCatalogCache: true });
    const tscSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'tscPercentage' } });
    const discModeSetting = await prisma.iSPSettings.findFirst({ where: { ispId: Number(ispId), key: 'discountAllocationMode' } }).catch(() => null);
    const tscPct = number(tscSetting?.value || 10);

    if (service.code === SERVICE_CODES.NEPURIX) {
      const basePayload = await buildNepurixPayload(prisma, ispId, order, itemsToUse, service);
      const { deactivationDate, ...restPayload } = basePayload;
      payload = {
        ...restPayload,
        date: dateOnly(order.orderDate) || basePayload.date,
        deActivationDate: deactivationDate,
        salesinvoiceId: /^\d+$/.test(targetAccountingId) ? Number(targetAccountingId) : targetAccountingId
      };
    } else {
      payload = buildTshulPayload(order, itemsToUse, tscPct, discModeSetting?.value || 'PROPORTIONAL_AMOUNT');
    }

    if (typeof service.client.requestRaw === 'function') {
      apiResult = await service.client.requestRaw(normalizedMethod, resolvedEndpoint, payload);
    } else if (service.client?.sales?.update) {
      apiResult = await service.client.sales.update(targetAccountingId, payload);
    } else {
      throw new Error(`Update request is not supported for ${service.code}`);
    }

    if (apiResult && apiResult.Error) {
      throw new Error(String(apiResult.Error));
    }

    await prisma.accountingApiLog.create({
      data: {
        ispId: Number(ispId),
        orderId: order.id,
        invoiceId: order.invoiceId ? String(order.invoiceId) : null,
        provider: service.code,
        method: normalizedMethod,
        endpoint: resolvedEndpoint,
        requestPayload: payload,
        responsePayload: apiResult,
        statusCode: Number(apiResult?.Status || 200),
        success: true
      }
    }).catch(() => { });

    await prisma.customerOrderManagement.update({
      where: { id: order.id },
      data: {
        accountingProvider: service.code,
        accountingInvoiceId: targetAccountingId,
        accountingSyncError: null,
        accountingApiEndpoint: `${normalizedMethod} ${resolvedEndpoint}`,
        accountingApiPayload: payload,
        accountingApiResponse: apiResult
      }
    });

    const { recordChangeHistory } = require('./changeHistory.service');
    void recordChangeHistory(prisma, {
      ispId: Number(ispId),
      source: 'ACCOUNTING',
      provider: service.code,
      method: normalizedMethod,
      endpoint: resolvedEndpoint,
      model: 'CustomerOrderManagement',
      recordId: String(order.id),
      action: 'UPDATE',
      beforeData: order.accountingApiPayload || null,
      afterData: payload,
      requestPayload: payload,
      responsePayload: apiResult,
      statusCode: Number(apiResult?.Status || 200),
      success: true
    });

    return {
      orderId: order.id,
      invoiceId: order.invoiceId || `INV-${order.id}`,
      accountingInvoiceId: targetAccountingId,
      endpoint: `${normalizedMethod} ${resolvedEndpoint}`,
      success: true,
      payload,
      response: apiResult
    };
  } catch (error) {
    await prisma.accountingApiLog.create({
      data: {
        ispId: Number(ispId),
        orderId: order.id,
        invoiceId: order.invoiceId ? String(order.invoiceId) : null,
        provider: service.code,
        method: normalizedMethod,
        endpoint: resolvedEndpoint,
        requestPayload: payload,
        responsePayload: apiResult || { error: String(error.message || error) },
        statusCode: Number(apiResult?.Status || error?.statusCode || 500),
        success: false,
        errorMessage: String(error.message || error).slice(0, 2000)
      }
    }).catch(() => { });

    await prisma.customerOrderManagement.update({
      where: { id: order.id },
      data: {
        accountingSyncError: String(error.message || error).slice(0, 2000),
        accountingApiEndpoint: `${normalizedMethod} ${resolvedEndpoint}`,
        ...(payload ? { accountingApiPayload: payload } : {}),
        ...(apiResult ? { accountingApiResponse: apiResult } : {})
      }
    }).catch(() => { });

    throw error;
  }
}

async function revalidateNepurixCustomers(prisma, ispId, {
  accountingCustomerId = null,
  localCustomerId = null,
  username = null,
  accountingName = null,
  accountingUsername = null,
  accountingPhone = null,
  bulk = false,
  dryRun = false,
  includePreview = false,
  items = null,
  limit = 20,
  offset = 0,
  method = 'POST'
} = {}) {
  const service = await getEnabledAccountingClient(prisma, ispId);
  if (!service?.client?.customer) {
    throw new Error('No active accounting service customer client configured');
  }

  const normalizeText = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const normalizePhone = (v) => {
    const digits = String(v || '').replace(/\D/g, '');
    return digits.length >= 7 ? digits.slice(-10) : digits;
  };
  const buildFullName = (lead, fallback) => {
    const combinedFirst = [lead?.firstName, lead?.middleName].map((s) => String(s || '').trim()).filter(Boolean).join(' ');
    return [combinedFirst, String(lead?.lastName || '').trim()].filter(Boolean).join(' ').trim() || String(fallback || '').trim();
  };
  const buildUsername = (c) => String(c?.connectionUsers?.[0]?.username || c?.customerUniqueId || '').trim();

  const localInclude = {
    lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true } },
    connectionUsers: { where: { isDeleted: false }, take: 1, orderBy: { id: 'asc' }, select: { username: true } }
  };

  if (bulk) {
    const localCustomers = await prisma.customer.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { id: true, customerUniqueId: true, accountingCustomerId: true, ...localInclude }
    });
    const localById = new Map(localCustomers.map((c) => [c.id, c]));

    let matched = [];
    let nepurixCount = 0;

    if (Array.isArray(items) && items.length > 0) {
      // Explicit confirmed items from UI preview
      for (const reqItem of items) {
        const accId = String(reqItem?.accountingCustomerId || '').trim();
        const locId = Number(reqItem?.localCustomerId);
        const local = localById.get(locId);
        if (!accId || !local) continue;
        const targetUsername = buildUsername(local);
        const targetName = buildFullName(local.lead, targetUsername);
        if (!targetUsername && !targetName) continue;
        matched.push({
          accountingCustomerId: accId,
          localCustomerId: local.id,
          customerUniqueId: local.customerUniqueId || '',
          currentName: reqItem?.currentName || '',
          currentUsername: reqItem?.currentUsername || '',
          targetUsername,
          targetName,
          matchedBy: reqItem?.matchedBy || 'confirmed'
        });
      }
      nepurixCount = matched.length;
    } else {
      const rawList = await service.client.customer.list();
      const nepurixList = Array.isArray(rawList) ? rawList : [];
      nepurixCount = nepurixList.length;

      const byAccId = new Map();
      const byUsername = new Map();
      const byPhone = new Map();
      const byName = new Map();

      for (const c of localCustomers) {
        if (c.accountingCustomerId) byAccId.set(String(c.accountingCustomerId).trim(), c);
        const uname = normalizeText(c.connectionUsers?.[0]?.username);
        const uid = normalizeText(c.customerUniqueId);
        if (uname && !byUsername.has(uname)) byUsername.set(uname, c);
        if (uid && !byUsername.has(uid)) byUsername.set(uid, c);

        const phone = normalizePhone(c.lead?.phoneNumber);
        if (phone && !byPhone.has(phone)) byPhone.set(phone, c);

        const full = normalizeText(buildFullName(c.lead, ''));
        const shortName = normalizeText([c.lead?.firstName, c.lead?.lastName].filter(Boolean).join(' '));
        if (full && !byName.has(full)) byName.set(full, c);
        if (shortName && !byName.has(shortName)) byName.set(shortName, c);
      }

      for (const row of nepurixList) {
        const accId = row?.Id ?? row?.id;
        if (accId == null) continue;
        const rUnameRaw = String(row?.Username ?? row?.UserName ?? row?.username ?? '').trim();
        const rUname = normalizeText(rUnameRaw);
        const rPhone = normalizePhone(row?.Phone ?? row?.phone ?? row?.Mobile ?? row?.mobile);
        const rNameRaw = String(row?.Name ?? row?.name ?? '').trim();
        const rName = normalizeText(rNameRaw);

        let local = null;
        let matchedBy = null;
        if (byAccId.has(String(accId))) {
          local = byAccId.get(String(accId));
          matchedBy = 'linked';
        } else if (rUname && byUsername.has(rUname)) {
          local = byUsername.get(rUname);
          matchedBy = normalizeText(local.connectionUsers?.[0]?.username) === rUname ? 'username' : 'customerUniqueId';
        } else if (rPhone && byPhone.has(rPhone)) {
          local = byPhone.get(rPhone);
          matchedBy = 'phone';
        } else if (rName && byName.has(rName)) {
          local = byName.get(rName);
          matchedBy = 'name';
        }

        if (!local) continue;
        const targetUsername = buildUsername(local);
        const targetName = buildFullName(local.lead, targetUsername);
        if (!targetUsername && !targetName) continue;

        const alreadySynced =
          normalizeText(rUnameRaw) === normalizeText(targetUsername) &&
          normalizeText(rNameRaw) === normalizeText(targetName) &&
          String(local.accountingCustomerId || '') === String(accId);

        matched.push({
          accountingCustomerId: String(accId),
          localCustomerId: local.id,
          customerUniqueId: local.customerUniqueId || '',
          currentName: rNameRaw,
          currentUsername: rUnameRaw,
          targetUsername,
          targetName,
          matchedBy,
          alreadySynced
        });
      }
    }

    if (dryRun) {
      return {
        success: true,
        provider: service.code,
        total: matched.length,
        totalNepurix: nepurixCount,
        totalLocal: localCustomers.length,
        unmatchedCount: Math.max(0, nepurixCount - matched.length),
        ...(includePreview ? { preview: matched } : {})
      };
    }

    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const slice = matched.slice(safeOffset, safeOffset + safeLimit);
    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const item of slice) {
      try {
        const sameUser = normalizeText(item.currentUsername) === normalizeText(item.targetUsername);
        const updatePayload = sameUser
          ? { Name: item.targetName }
          : { Username: item.targetUsername, Name: item.targetName };
        const apiRes = await service.client.customer.update(
          { username: item.currentUsername || item.targetUsername, id: item.accountingCustomerId },
          updatePayload,
          method
        );
        if (apiRes && apiRes.Error) throw new Error(String(apiRes.Error));
        await prisma.customer.update({
          where: { id: item.localCustomerId },
          data: { accountingCustomerId: String(item.accountingCustomerId) }
        }).catch(() => {});
        succeeded++;
        results.push({ ...item, success: true });
      } catch (err) {
        failed++;
        results.push({ ...item, success: false, error: err?.message || 'Update failed' });
      }
    }

    return {
      success: true,
      provider: service.code,
      total: matched.length,
      processed: slice.length,
      succeeded,
      failed,
      results
    };
  }

  // Single customer revalidation
  const targetAccId = String(accountingCustomerId || '').trim();
  if (!targetAccId) {
    throw new Error('accountingCustomerId is required');
  }

  let localCustomer = null;
  if (localCustomerId && /^\d+$/.test(String(localCustomerId).trim())) {
    localCustomer = await prisma.customer.findFirst({
      where: { id: Number(localCustomerId), ispId: Number(ispId), isDeleted: false },
      select: { id: true, customerUniqueId: true, ...localInclude }
    });
  }

  const lookupUsername = String(username || accountingUsername || '').trim();
  if (!localCustomer && lookupUsername) {
    localCustomer = await prisma.customer.findFirst({
      where: {
        ispId: Number(ispId),
        isDeleted: false,
        OR: [
          { customerUniqueId: lookupUsername },
          { connectionUsers: { some: { username: lookupUsername, isDeleted: false } } }
        ]
      },
      select: { id: true, customerUniqueId: true, ...localInclude }
    });
  }

  let remoteName = accountingName;
  let remotePhone = accountingPhone;
  if (!localCustomer && (!remoteName || !remotePhone) && typeof service.client.customer.get === 'function') {
    try {
      const remote = await service.client.customer.get(targetAccId);
      const rObj = remote?.Data ?? remote?.data ?? remote;
      if (rObj && typeof rObj === 'object') {
        remoteName = remoteName || rObj.Name || rObj.name;
        remotePhone = remotePhone || rObj.Phone || rObj.phone;
        const rUname = String(rObj.Username || rObj.UserName || rObj.username || '').trim();
        if (rUname) {
          localCustomer = await prisma.customer.findFirst({
            where: {
              ispId: Number(ispId),
              isDeleted: false,
              OR: [
                { customerUniqueId: rUname },
                { connectionUsers: { some: { username: rUname, isDeleted: false } } }
              ]
            },
            select: { id: true, customerUniqueId: true, ...localInclude }
          });
        }
      }
    } catch (_) {
      // ignore remote lookup error and fallback to name/phone
    }
  }

  if (!localCustomer && (remoteName || remotePhone)) {
    const candidates = await prisma.customer.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { id: true, customerUniqueId: true, ...localInclude }
    });
    const normPhone = normalizePhone(remotePhone);
    const normName = normalizeText(remoteName);
    localCustomer =
      (normPhone && candidates.find((c) => normalizePhone(c.lead?.phoneNumber) === normPhone)) ||
      (normName && candidates.find((c) => {
        const full = normalizeText(buildFullName(c.lead, ''));
        const shortName = normalizeText([c.lead?.firstName, c.lead?.lastName].filter(Boolean).join(' '));
        return full === normName || shortName === normName;
      })) ||
      null;
  }

  if (!localCustomer) {
    throw new Error(`No matching local DB customer found for Accounting ID ${targetAccId}`);
  }

  const targetUsername = buildUsername(localCustomer);
  const targetName = buildFullName(localCustomer.lead, targetUsername);
  const sameUsername = Boolean(accountingUsername && normalizeText(accountingUsername) === normalizeText(targetUsername));
  const payload = sameUsername
    ? { Name: targetName }
    : { Username: targetUsername, Name: targetName };
  const beforePayload = remoteName || accountingUsername
    ? { Username: accountingUsername || '', Name: remoteName || '' }
    : null;
  const apiRes = await service.client.customer.update(
    { username: accountingUsername || targetUsername, id: targetAccId },
    payload,
    method
  );
  if (apiRes && (apiRes.Error || apiRes.Success === false)) {
    throw new Error(String(apiRes.Error || apiRes.Message || 'Nepurix update failed'));
  }

  await prisma.customer.update({
    where: { id: localCustomer.id },
    data: { accountingCustomerId: targetAccId }
  }).catch(() => {});

  const { recordChangeHistory } = require('./changeHistory.service');
  void recordChangeHistory(prisma, {
    ispId: Number(ispId),
    source: 'ACCOUNTING',
    provider: service.code,
    method: String(method || 'POST').toUpperCase(),
    endpoint: `/api/v1/customer?id=${targetAccId}`,
    model: 'AccountingCustomer',
    recordId: targetAccId,
    action: 'UPDATE',
    beforeData: beforePayload,
    afterData: payload,
    requestPayload: payload,
    responsePayload: apiRes,
    statusCode: 200,
    success: true
  });

  return {
    success: true,
    provider: service.code,
    accountingCustomerId: targetAccId,
    localCustomerId: localCustomer.id,
    username: targetUsername,
    name: targetName,
    payload,
    response: apiRes
  };
}

async function getCustomerAccountingProfile(prisma, ispId, customerId) {
  const localCustomer = await prisma.customer.findFirst({
    where: { id: Number(customerId), ispId: Number(ispId), isDeleted: false },
    select: {
      id: true,
      customerUniqueId: true,
      accountingCustomerId: true,
      lead: {
        select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, email: true }
      },
      connectionUsers: {
        where: { isDeleted: false },
        take: 1,
        orderBy: { id: 'asc' },
        select: { username: true }
      }
    }
  });
  if (!localCustomer) {
    throw new Error('Customer not found');
  }

  let service = null;
  try {
    service = await getEnabledAccountingClient(prisma, ispId);
  } catch (_) {
    service = null;
  }

  const combinedFirst = [localCustomer.lead?.firstName, localCustomer.lead?.middleName]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' ');
  const fullName = [combinedFirst, String(localCustomer.lead?.lastName || '').trim()]
    .filter(Boolean)
    .join(' ')
    .trim() || String(localCustomer.customerUniqueId || '');
  const radiusUsername = String(localCustomer.connectionUsers?.[0]?.username || '').trim();
  const uniqueId = String(localCustomer.customerUniqueId || '').trim();

  const localSummary = {
    id: localCustomer.id,
    customerUniqueId: uniqueId,
    username: radiusUsername || uniqueId,
    radiusUsername,
    fullName,
    phone: localCustomer.lead?.phoneNumber || null,
    email: localCustomer.lead?.email || null
  };

  if (!service?.client?.customer) {
    return { success: true, enabled: false, provider: null, matchedBy: null, local: localSummary, accountingCustomer: null };
  }

  const rawList = await service.client.customer.list();
  const list = Array.isArray(rawList) ? rawList : [];

  const norm = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const normPhone = (v) => {
    const d = String(v || '').replace(/\D/g, '');
    return d.length >= 7 ? d.slice(-10) : d;
  };

  const targetRadius = norm(radiusUsername);
  const targetUniqueId = norm(uniqueId);
  const targetPhone = normPhone(localCustomer.lead?.phoneNumber);
  const targetFullName = norm(fullName);
  const targetShortName = norm([localCustomer.lead?.firstName, localCustomer.lead?.lastName].filter(Boolean).join(' '));

  let matched = null;
  let matchedBy = null;

  // 1. Match by stored accountingCustomerId
  if (localCustomer.accountingCustomerId) {
    const linkedId = String(localCustomer.accountingCustomerId).trim();
    matched = list.find((row) => String(row?.Id ?? row?.id ?? '').trim() === linkedId) || null;
    if (matched) matchedBy = 'linked';
  }

  // 2. Strict match by Accounting Username/ReferenceId against RADIUS username OR customerUniqueId (for legacy customers)
  if (!matched && (targetRadius || targetUniqueId)) {
    for (const row of list) {
      const rUname = norm(row?.Username ?? row?.UserName ?? row?.username ?? row?.ReferenceId ?? row?.referenceId);
      if (!rUname) continue;
      if (targetRadius && rUname === targetRadius) {
        matched = row;
        matchedBy = 'username';
        break;
      }
      if (targetUniqueId && rUname === targetUniqueId) {
        matched = row;
        matchedBy = 'customerUniqueId';
        break;
      }
    }
  }

  return {
    success: true,
    enabled: true,
    provider: service.code,
    matchedBy,
    local: localSummary,
    accountingCustomer: matched
  };
}

module.exports = {
  taxName,
  parseAccountingItemTaxFlags,
  resolveCustomerReseller,
  formatPaymentModeLabel,
  getEnabledAccountingClient,
  buildNepurixPayload,
  syncOrderToAccounting,
  revalidateAccountingInvoice,
  revalidateNepurixCustomers,
  getCustomerAccountingProfile,
  fetchAccountingInvoices
};

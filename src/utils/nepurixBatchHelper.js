// src/utils/nepurixBatchHelper.js
const { ServiceFactory } = require('../lib/clients/ServiceFactory');

function parseNepurixBatchAttributes(rawAttr) {
  let attrs = [];
  if (Array.isArray(rawAttr)) {
    attrs = rawAttr;
  } else if (typeof rawAttr === 'string' && rawAttr.trim()) {
    try {
      const parsed = JSON.parse(rawAttr);
      if (Array.isArray(parsed)) attrs = parsed;
    } catch (_) {
      attrs = [];
    }
  }

  let serialNumber = null;
  let ponSerialNumber = null;
  const normalizedAttrs = [];

  for (const entry of attrs) {
    if (!entry || typeof entry !== 'object') continue;
    const key = String(entry.Attribute || entry.attribute || entry.Name || entry.name || '').trim();
    const val = entry.Value !== undefined && entry.Value !== null
      ? String(entry.Value).trim()
      : (entry.value !== undefined && entry.value !== null ? String(entry.value).trim() : '');
    if (key) {
      normalizedAttrs.push({ attribute: key, value: val || null });
    }
    const upperKey = key.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (upperKey === 'SNO' || upperKey === 'SERIALNO' || upperKey === 'SERIALNUMBER') {
      if (val) serialNumber = val;
    } else if (upperKey === 'PONSNO' || upperKey === 'PONSERIAL' || upperKey === 'PONSERIALNO' || upperKey === 'PONSERIALNUMBER') {
      if (val) ponSerialNumber = val;
    }
  }

  return {
    serialNumber,
    ponSerialNumber,
    attributes: normalizedAttrs
  };
}

async function getMasterInventorySettings(prisma, ispId) {
  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: {
        in: [
          'allowLocalInventoryItemCreation',
          'allowLocalOneTimeChargeCreation',
          'inventoryCatalogAccountingOnly'
        ]
      }
    },
    select: { key: true, value: true }
  }).catch(() => []);

  const map = new Map(rows.map((r) => [r.key, String(r.value ?? '').trim().toLowerCase()]));
  return {
    // Strictly disabled by default — pull from Nepurix unless explicitly enabled in Master Settings
    allowLocalInventoryItemCreation: map.get('allowLocalInventoryItemCreation') === 'true',
    allowLocalOneTimeChargeCreation: map.get('allowLocalOneTimeChargeCreation') === 'true',
    inventoryCatalogAccountingOnly: map.get('inventoryCatalogAccountingOnly') !== 'false'
  };
}

/**
 * Determines if the current user is a GLOBAL-scoped Admin / Support / Inventory / Accounts user
 * (NOT branch-scoped) who can see all available devices/batches without needing explicit user assignment.
 */
function isGlobalUnrestrictedProvisionUser(req, branchFilter) {
  if (req.user?.isPlatformSuperAdmin) return true;
  if (branchFilter) return false; // Strictly NOT for branch-scoped users

  const roleLower = String(
    typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || ''
  ).trim().toLowerCase();

  if (
    roleLower === 'administrator' ||
    roleLower === 'admin' ||
    roleLower === 'isp_admin' ||
    roleLower === 'isp admin' ||
    roleLower === 'super admin' ||
    roleLower === 'super_admin' ||
    roleLower === 'superadmin' ||
    roleLower.startsWith('global') ||
    roleLower.includes('support') ||
    roleLower.includes('inventory') ||
    roleLower.includes('account')
  ) {
    return true;
  }

  return false;
}

async function getActiveNepurixClient(prisma, ispId) {
  const billingClients = await ServiceFactory.getActiveBillingClients(Number(ispId), prisma).catch(() => []);
  const nepurix = billingClients.find((c) => String(c.code || '').toUpperCase() === 'NEPURIX') || billingClients[0];
  return nepurix || null;
}

function isBatchUsed(batch) {
  if (!batch) return false;
  if (batch.customerId !== null && batch.customerId !== undefined) return true;
  const st = String(batch.status || '').toUpperCase();
  return st === 'ASSIGNED_TO_CUSTOMER' || st === 'INSTALLED_AT_CUSTOMER' || st === 'USED' || st === 'CONSUMED';
}

function computeBatchQtySummary(batches = []) {
  let totalQty = 0;
  let usedQty = 0;
  let usedCount = 0;
  let availableCount = 0;

  for (const b of batches) {
    const rawStock = b.stockQty !== undefined && b.stockQty !== null && !isNaN(Number(b.stockQty))
      ? Number(b.stockQty)
      : 1;
    if (isBatchUsed(b)) {
      const unitUsed = rawStock > 0 ? rawStock : 1;
      totalQty += unitUsed;
      usedQty += unitUsed;
      usedCount += 1;
    } else {
      const unitAvail = Math.max(0, rawStock);
      totalQty += unitAvail;
      if (unitAvail > 0) availableCount += 1;
    }
  }

  const remainingQty = Math.max(0, totalQty - usedQty);
  return {
    batchCount: batches.length,
    batchAvailableCount: availableCount,
    batchUsedCount: usedCount,
    totalQty: Math.round(totalQty * 100) / 100,
    usedQty: Math.round(usedQty * 100) / 100,
    remainingQty: Math.round(remainingQty * 100) / 100
  };
}

async function recalculateInventoryItemQtyFromBatches(prisma, ispId, inventoryItemId, accountingItemId = null) {
  const orConds = [];
  if (inventoryItemId) orConds.push({ inventoryItemId: Number(inventoryItemId) });
  if (accountingItemId) orConds.push({ accountingItemId: String(accountingItemId) });
  if (!orConds.length) return null;

  const batches = await prisma.inventoryItemBatch.findMany({
    where: { ispId: Number(ispId), OR: orConds },
    select: { id: true, stockQty: true, status: true, customerId: true }
  }).catch(() => []);

  if (!batches.length) return null;
  const summary = computeBatchQtySummary(batches);

  if (inventoryItemId) {
    const intTotal = Math.max(1, Math.round(summary.totalQty));
    const intAvail = Math.max(0, Math.round(summary.remainingQty));
    const masterCleanup = batches.length > 1
      ? {
          status: 'IN_STOCK',
          branchId: null,
          userId: null,
          customerId: null,
          assignedRoleId: null,
          serialNumber: null,
          macAddress: null,
          ponSerialNumber: null
        }
      : {
          ...(intAvail > 0 ? { status: 'IN_STOCK', customerId: null } : {})
        };
    await prisma.inventoryItem.update({
      where: { id: Number(inventoryItemId) },
      data: {
        qty: intTotal,
        availableQty: intAvail,
        ...masterCleanup,
        updatedAt: new Date()
      }
    }).catch(() => {});
  }

  return summary;
}

function normalizeMacCompact(value) {
  if (!value) return '';
  return String(value).replace(/[^a-fA-F0-9]/g, '').toUpperCase();
}

function formatMacDotted(value) {
  const hex = normalizeMacCompact(value).toLowerCase();
  if (hex.length !== 12) return null;
  return hex.match(/.{1,4}/g)?.join('.') || null;
}

function isCustomerPortalUser(user) {
  if (!user) return true;
  if (user.customerId !== null && user.customerId !== undefined) return true;
  const roleName = String(typeof user.role === 'string' ? user.role : user.role?.name || '').trim().toLowerCase();
  return roleName === 'customer';
}

async function validateStaffReceiver(prisma, ispId, receivedByUserId) {
  const numericId = Number(receivedByUserId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    const err = new Error('Please select the staff user who physically received this device.');
    err.statusCode = 400;
    throw err;
  }

  const user = await prisma.user.findFirst({
    where: { id: numericId, ispId: Number(ispId), isDeleted: false },
    select: {
      id: true,
      name: true,
      email: true,
      branchId: true,
      customerId: true,
      role: { select: { name: true } }
    }
  });

  if (!user || isCustomerPortalUser(user)) {
    const err = new Error('Selected receiving user must be an active staff member (not a customer).');
    err.statusCode = 400;
    throw err;
  }

  return {
    id: user.id,
    name: user.name || user.email || `User #${user.id}`,
    email: user.email || null,
    branchId: user.branchId ? Number(user.branchId) : null,
    roleName: user.role?.name || null
  };
}

function canGlobalReturnOrReassignBatch(req) {
  if (req.user?.isPlatformSuperAdmin) return true;
  const roleLower = String(
    typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || ''
  ).trim().toLowerCase();
  const isBranchScoped = Boolean(req.user?.branchId && !req.user?.isPlatformSuperAdmin && !roleLower.includes('global') && !['administrator', 'admin', 'isp_admin', 'isp admin', 'super_admin', 'super admin', 'superadmin'].includes(roleLower));
  if (!isBranchScoped && (
    ['administrator', 'admin', 'isp_admin', 'isp admin', 'super_admin', 'super admin', 'superadmin'].includes(roleLower) ||
    roleLower.startsWith('global') ||
    roleLower.includes('support')
  )) {
    return true;
  }
  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  return perms.includes('inventory_return_to_stock') || perms.includes('inventory_manage');
}

async function getItemBatchCount(prisma, ispId, item) {
  if (!item) return 0;
  const orConds = [{ inventoryItemId: Number(item.id) }];
  if (item.accountingItemId) orConds.push({ accountingItemId: String(item.accountingItemId) });
  return prisma.inventoryItemBatch.count({
    where: { ispId: Number(ispId), OR: orConds }
  }).catch(() => 0);
}

async function findMatchingBatchForDevice(prisma, ispId, device, customerId = null) {
  if (!device) return null;
  const numericIspId = Number(ispId);
  const numericCustomerId = customerId ? Number(customerId) : null;

  // 1. Direct accountingBatchId match
  if (device.accountingBatchId && Number(device.accountingBatchId) > 0) {
    const byAccBatch = await prisma.inventoryItemBatch.findFirst({
      where: {
        ispId: numericIspId,
        accountingBatchId: Number(device.accountingBatchId)
      }
    }).catch(() => null);
    if (byAccBatch) return byAccBatch;
  }

  // 2. Match by serial / PON serial / MAC (both compact & dotted)
  const serialCandidates = [...new Set([device.serialNumber, device.ponSerial].filter(Boolean).map(s => String(s).trim()).filter(Boolean))];
  const compactMac = normalizeMacCompact(device.macAddress);
  const dottedMac = formatMacDotted(device.macAddress);
  const batchNoCandidates = [...new Set([
    device.macAddress ? String(device.macAddress).trim() : null,
    compactMac || null,
    compactMac ? compactMac.toLowerCase() : null,
    dottedMac,
    dottedMac ? dottedMac.toUpperCase() : null
  ].filter(Boolean))];

  const identifierOr = [
    ...batchNoCandidates.map(bn => ({ batchNo: bn })),
    ...serialCandidates.flatMap(sn => [{ serialNumber: sn }, { ponSerialNumber: sn }])
  ];

  if (numericCustomerId && identifierOr.length > 0) {
    const exactForCust = await prisma.inventoryItemBatch.findFirst({
      where: {
        ispId: numericIspId,
        customerId: numericCustomerId,
        OR: identifierOr
      }
    }).catch(() => null);
    if (exactForCust) return exactForCust;
  }

  if (identifierOr.length > 0) {
    const byIdentifier = await prisma.inventoryItemBatch.findFirst({
      where: {
        ispId: numericIspId,
        ...(device.inventoryItemId ? { inventoryItemId: Number(device.inventoryItemId) } : {}),
        OR: identifierOr
      }
    }).catch(() => null);
    if (byIdentifier) return byIdentifier;

    const anyByIdentifier = await prisma.inventoryItemBatch.findFirst({
      where: {
        ispId: numericIspId,
        OR: identifierOr
      }
    }).catch(() => null);
    if (anyByIdentifier) return anyByIdentifier;
  }

  if (numericCustomerId && device.inventoryItemId) {
    const byCustAndItem = await prisma.inventoryItemBatch.findFirst({
      where: {
        ispId: numericIspId,
        customerId: numericCustomerId,
        inventoryItemId: Number(device.inventoryItemId)
      }
    }).catch(() => null);
    if (byCustAndItem) return byCustAndItem;
  }

  return null;
}

function buildCustodyReturnNote({
  actionLabel = 'Device Returned',
  actorName,
  actorId,
  receiverName,
  receiverId,
  customerUniqueId,
  batchNo,
  accountingBatchId,
  serialNumber,
  destinationLabel,
  extraNote
}) {
  const parts = [actionLabel];
  if (customerUniqueId) parts.push(`From Customer: ${customerUniqueId}`);
  if (batchNo || accountingBatchId) {
    parts.push(`Batch: ${batchNo || `#${accountingBatchId}`}${accountingBatchId ? ` (#${accountingBatchId})` : ''}`);
  } else if (serialNumber) {
    parts.push(`S/N: ${serialNumber}`);
  }
  if (actorName || actorId) {
    parts.push(`Return Initiated By: ${actorName || `User #${actorId}`}${actorId ? ` (#${actorId})` : ''}`);
  }
  if (receiverName || receiverId) {
    parts.push(`Device Received By: ${receiverName || `User #${receiverId}`}${receiverId ? ` (#${receiverId})` : ''}`);
  }
  if (destinationLabel) parts.push(`Destination: ${destinationLabel}`);
  if (extraNote && String(extraNote).trim()) parts.push(`Note: ${String(extraNote).trim()}`);
  return parts.join(' | ');
}

async function syncBatchesForAccountingItem(prisma, ispId, { accountingItemId, inventoryItemId = null, itemName = null, client = null, providerCode = 'NEPURIX' }) {
  const accItemIdStr = String(accountingItemId || '').trim();
  if (!accItemIdStr) {
    return { synced: 0, batches: [] };
  }

  let activeClient = client;
  let activeProvider = providerCode;
  if (!activeClient) {
    const found = await getActiveNepurixClient(prisma, ispId);
    if (!found?.client?.itemBatch?.list) {
      return { synced: 0, batches: [], skippedReason: 'Nepurix item-batch client not configured' };
    }
    activeClient = found.client;
    activeProvider = found.code || 'NEPURIX';
  }

  if (!activeClient?.itemBatch?.list) {
    return { synced: 0, batches: [], skippedReason: 'Client does not support item-batch' };
  }

  const rawResp = await activeClient.itemBatch.list(accItemIdStr);
  const rows = Array.isArray(rawResp)
    ? rawResp
    : (Array.isArray(rawResp?.Data) ? rawResp.Data : (Array.isArray(rawResp?.data) ? rawResp.data : []));

  let synced = 0;
  let firstBatchId = null;

  for (const row of rows) {
    const bId = Number(row.BatchId ?? row.batchId ?? row.Id ?? row.id);
    if (!Number.isInteger(bId) || bId <= 0) continue;
    if (firstBatchId === null) firstBatchId = bId;

    const batchNo = row.BatchNo !== undefined && row.BatchNo !== null ? String(row.BatchNo).trim() : null;
    const stockQty = row.StockQty !== undefined && row.StockQty !== null && !isNaN(Number(row.StockQty))
      ? Number(row.StockQty)
      : 1;
    const rawAttrStr = typeof row.BatchAttribute === 'string'
      ? row.BatchAttribute
      : (row.BatchAttribute ? JSON.stringify(row.BatchAttribute) : null);
    const { serialNumber, ponSerialNumber } = parseNepurixBatchAttributes(row.BatchAttribute);
    const resolvedItemName = String(row.Item || row.item || itemName || '').trim() || null;

    const existing = await prisma.inventoryItemBatch.findUnique({
      where: {
        ispId_accountingProvider_accountingBatchId: {
          ispId: Number(ispId),
          accountingProvider: String(activeProvider || 'NEPURIX'),
          accountingBatchId: bId
        }
      }
    }).catch(() => null);

    if (existing) {
      const locallyUsed = isBatchUsed(existing);
      await prisma.inventoryItemBatch.update({
        where: { id: existing.id },
        data: {
          ...(inventoryItemId && !existing.inventoryItemId ? { inventoryItemId: Number(inventoryItemId) } : {}),
          accountingItemId: accItemIdStr,
          itemName: resolvedItemName || existing.itemName,
          batchNo: batchNo || existing.batchNo,
          serialNumber: serialNumber || existing.serialNumber,
          ponSerialNumber: ponSerialNumber || existing.ponSerialNumber,
          ...(locallyUsed ? {} : { stockQty }),
          rawAttributesJson: rawAttrStr || existing.rawAttributesJson,
          lastSyncedAt: new Date()
        }
      });
    } else {
      await prisma.inventoryItemBatch.create({
        data: {
          ispId: Number(ispId),
          inventoryItemId: inventoryItemId ? Number(inventoryItemId) : null,
          accountingItemId: accItemIdStr,
          accountingBatchId: bId,
          accountingProvider: String(activeProvider || 'NEPURIX'),
          itemName: resolvedItemName,
          batchNo,
          serialNumber,
          ponSerialNumber,
          stockQty,
          rawAttributesJson: rawAttrStr,
          status: 'IN_STOCK',
          lastSyncedAt: new Date()
        }
      });
    }
    synced++;
  }

  if (firstBatchId && inventoryItemId) {
    await prisma.inventoryItem.update({
      where: { id: Number(inventoryItemId) },
      data: { accountingBatchId: firstBatchId }
    }).catch(() => {});
  }

  const savedBatches = await prisma.inventoryItemBatch.findMany({
    where: {
      ispId: Number(ispId),
      OR: [
        ...(inventoryItemId ? [{ inventoryItemId: Number(inventoryItemId) }] : []),
        { accountingItemId: accItemIdStr }
      ]
    },
    orderBy: [{ accountingBatchId: 'asc' }]
  });

  const qtySummary = savedBatches.length ? computeBatchQtySummary(savedBatches) : null;
  if (qtySummary && inventoryItemId) {
    await prisma.inventoryItem.update({
      where: { id: Number(inventoryItemId) },
      data: {
        qty: Math.max(1, Math.round(qtySummary.totalQty)),
        availableQty: Math.max(0, Math.round(qtySummary.remainingQty)),
        updatedAt: new Date()
      }
    }).catch(() => {});
  }

  return { synced, firstBatchId, qtySummary, batches: savedBatches };
}

module.exports = {
  parseNepurixBatchAttributes,
  getMasterInventorySettings,
  isGlobalUnrestrictedProvisionUser,
  getActiveNepurixClient,
  isBatchUsed,
  computeBatchQtySummary,
  recalculateInventoryItemQtyFromBatches,
  syncBatchesForAccountingItem,
  normalizeMacCompact,
  formatMacDotted,
  isCustomerPortalUser,
  validateStaffReceiver,
  canGlobalReturnOrReassignBatch,
  getItemBatchCount,
  findMatchingBatchForDevice,
  buildCustodyReturnNote
};

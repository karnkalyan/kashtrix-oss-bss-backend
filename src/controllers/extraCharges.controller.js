
// src/controllers/OneTimeCharge.controller.js
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

async function attachApplicablePackages(prisma, charges) {
  const list = Array.isArray(charges) ? charges : [charges].filter(Boolean);
  if (!list.length) return Array.isArray(charges) ? [] : null;

  const chargeIds = list.map(charge => charge.id);
  const links = await prisma.packageonetimecharges.findMany({
    where: { B: { in: chargeIds } }
  }).catch(() => []);
  const packageIds = [...new Set(links.map(link => link.A).filter(Boolean))];
  const packages = packageIds.length
    ? await prisma.PackagePrice.findMany({
      where: { id: { in: packageIds } },
      select: {
        id: true,
        price: true,
        packagePlanDetails: { select: { planName: true } }
      }
    })
    : [];

  const packageById = new Map(packages.map(pkg => [pkg.id, pkg]));
  const linksByChargeId = new Map();
  links.forEach(link => {
    if (!linksByChargeId.has(link.B)) linksByChargeId.set(link.B, []);
    const pkg = packageById.get(link.A);
    if (pkg) linksByChargeId.get(link.B).push(pkg);
  });

  const enriched = list.map(charge => ({
    ...charge,
    applicablePackages: linksByChargeId.get(charge.id) || []
  }));

  return Array.isArray(charges) ? enriched : enriched[0];
}

async function syncChargePackages(prisma, chargeId, packageIds = []) {
  await prisma.packageonetimecharges.deleteMany({ where: { B: chargeId } });
  if (!Array.isArray(packageIds) || packageIds.length === 0) return;

  await prisma.packageonetimecharges.createMany({
    data: packageIds.map(id => ({ A: Number(id), B: chargeId })),
    skipDuplicates: true
  });
}

async function createOneTimeCharge(req, res, next) {
  try {
    const { getMasterInventorySettings } = require('../utils/nepurixBatchHelper');
    const masterSettings = await getMasterInventorySettings(req.prisma, req.ispId);
    if (!masterSettings.allowLocalOneTimeChargeCreation) {
      return res.status(403).json({
        error: 'Local add-on / one-time charge creation is disabled in System Settings. Items must be pulled from Accounting Service.'
      });
    }

    const {
      name,
      code,
      description,
      amount,
      isTaxable,
      isTscApplicable,
      forPackageCreation,
      isRenewal,
      isDropWireDynamic,
      itemType,
      allowDiscount,
      inventoryItemGroup,
      applicablePackageIds = []
    } = req.body;

    // sanitize inputs
    if (!name || !code) {
      return res.status(400).json({ error: 'name & code are required' });
    }

    const cleanCode = code.replace(/[\s-]/g, '');
    const referenceId = `INT-${cleanCode}`;

    // check collision just in case
    const exists = await req.prisma.OneTimeCharge.findFirst({
      where: { referenceId, ispId: req.ispId, isDeleted: false }
    });
    if (exists) {
      return res.status(400).json({ error: 'Reference ID collision, try again with a different code' });
    }

    // create record
    const record = await req.prisma.OneTimeCharge.create({
      data: {
        name,
        description,
        amount: amount !== undefined && amount !== null && amount !== '' ? parseFloat(amount) : null,
        forPackageCreation: Boolean(forPackageCreation),
        isRenewal: Boolean(isRenewal),
        isDropWireDynamic: Boolean(isDropWireDynamic),
        itemType: itemType ? String(itemType).trim().toUpperCase() : 'OTHER',
        allowDiscount: Boolean(allowDiscount),
        inventoryItemGroup: inventoryItemGroup ? String(inventoryItemGroup).trim() : null,
        code: cleanCode,
        isTaxable: Boolean(isTaxable),
        isTscApplicable: Boolean(isTscApplicable),
        referenceId,
        ispId: req.ispId,
        updatedAt: new Date()
      }
    });
    await syncChargePackages(req.prisma, record.id, applicablePackageIds);
    // build payload for external API
    const itemPayload = {
      Name: record.name,
      Code: cleanCode,
      Unit: 'Psc',
      ReferenceId: referenceId,
      ItemGroupReferenceId: 'TI-001',
      IsTaxable: record.isTaxable,
      IsExcisable: false,
      IsPurchaseItem: false,
      IsSalesItem: true,
      IsServiceItem: true,
      ReorderLevel: 0,
      ReorderQty: 0,
      IsBatchApplied: false,
      IsBatchPerQuantity: false,
      IsExpirable: false,
      PurchaseRate: 0.00,
      SalesMargin: 0.00,
      SalesRate: record.amount || 0,
      IsBOM: false
    };

    const syncResponses = {};
    try {
      const billingClients = await ServiceFactory.getActiveBillingClients(req.ispId, req.prisma);
      for (const { code, client } of billingClients) {
        try {
          const providerPayload = code === SERVICE_CODES.NEPURIX
            ? { ...itemPayload, IsTSCApplied: record.isTscApplicable }
            : itemPayload;
          const itemResponse = await client.item.create(providerPayload);
          syncResponses[code] = itemResponse;
        } catch (syncErr) {
          console.warn(`[WARNING] ${code} sync failed or skipped:`, syncErr.message);
          syncResponses[code] = { Error: syncErr.message };
        }
      }
    } catch (err) {
      console.warn('[WARNING] Failed to fetch active billing clients for one-time charge creation sync:', err.message);
    }
    return res.status(201).json({ dbRecord: await attachApplicablePackages(req.prisma, record), syncResponses });
  } catch (err) {
    next(err);
  }
}

// List charges with linked package data
async function listOneTimeCharges(req, res, next) {
  try {
    const list = await req.prisma.OneTimeCharge.findMany({
      where: {
        isDeleted: false,
        ispId: req.ispId,
        NOT: {
          description: {
            startsWith: 'SYSTEM_OVERRIDE:'
          }
        }
      }
    });
    return res.json(await attachApplicablePackages(req.prisma, list));
  } catch (err) {
    return next(err);
  }
}

// Get charge by ID with packages
async function getOneTimeChargeById(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid ID' });
    const item = await req.prisma.OneTimeCharge.findFirst({
      where: { id, ispId: req.ispId, isDeleted: false }
    });
    if (!item) return res.status(404).json({ error: 'Charge not found' });
    return res.json(await attachApplicablePackages(req.prisma, item));
  } catch (err) {
    return next(err);
  }
}

// Update charge and its package links
async function updateOneTimeCharge(req, res, next) {
  try {
    const id = Number(req.params.id);

    const getReferenceId = await req.prisma.OneTimeCharge.findUnique({
      where: { id },
      select: { referenceId: true }
    });

    const { name, description, amount, ispId, isTaxable, isTscApplicable, forPackageCreation, isRenewal, isDropWireDynamic, itemType, allowDiscount, inventoryItemGroup, applicablePackageIds = [] } = req.body;
    const updated = await req.prisma.OneTimeCharge.update({
      where: { id },
      data: {
        name,
        description,
        isTaxable: Boolean(isTaxable),
        isTscApplicable: isTscApplicable !== undefined ? Boolean(isTscApplicable) : undefined,
        amount: amount !== undefined ? (amount !== null && amount !== '' ? parseFloat(amount) : null) : undefined,
        forPackageCreation: forPackageCreation !== undefined ? Boolean(forPackageCreation) : undefined,
        isRenewal: isRenewal !== undefined ? Boolean(isRenewal) : undefined,
        isDropWireDynamic: isDropWireDynamic !== undefined ? Boolean(isDropWireDynamic) : undefined,
        itemType: itemType !== undefined ? (itemType ? String(itemType).trim().toUpperCase() : 'OTHER') : undefined,
        allowDiscount: allowDiscount !== undefined ? Boolean(allowDiscount) : undefined,
        inventoryItemGroup: inventoryItemGroup !== undefined ? (inventoryItemGroup ? String(inventoryItemGroup).trim() : null) : undefined,
        ispId: ispId !== undefined ? Number(ispId) : undefined,
        updatedAt: new Date()
      }
    });
    await syncChargePackages(req.prisma, id, applicablePackageIds);

    const itemPayload = {
      Name: updated.name,
      Code: updated.code,
      Unit: 'Psc',
      ReferenceId: getReferenceId.referenceId,
      ItemGroupReferenceId: 'TI-001',
      IsTaxable: updated.isTaxable,
      IsExcisable: false,
      IsPurchaseItem: false,
      IsSalesItem: true,
      IsServiceItem: true,
      ReorderLevel: 0,
      ReorderQty: 0,
      IsBatchApplied: false,
      IsBatchPerQuantity: false,
      IsExpirable: false,
      PurchaseRate: 0.00,
      SalesMargin: 0.00,
      SalesRate: updated.amount || 0,
      IsBOM: false
    };

    try {
      const billingClients = await ServiceFactory.getActiveBillingClients(req.ispId, req.prisma);
      for (const { code, client } of billingClients) {
        try {
          const providerPayload = code === SERVICE_CODES.NEPURIX
            ? { ...itemPayload, IsTSCApplied: updated.isTscApplicable }
            : itemPayload;
          const itemResponse = await client.item.update(getReferenceId.referenceId, providerPayload);
          console.log(`[SUCCESS] Item Updated in ${code}:`, itemResponse);
        } catch (syncErr) {
          console.warn(`[WARNING] ${code} sync failed or skipped:`, syncErr.message);
        }
      }
    } catch (err) {
      console.warn('[WARNING] Failed to fetch active billing clients for one-time charge update sync:', err.message);
    }
    return res.json(await attachApplicablePackages(req.prisma, updated));
  } catch (err) {
    return next(err);
  }
}

// Soft-delete a charge
async function deleteOneTimeCharge(req, res, next) {
  try {
    const id = Number(req.params.id);
    const getReferenceId = await req.prisma.OneTimeCharge.findUnique({
      where: { id },
      select: { referenceId: true }
    });

    await req.prisma.OneTimeCharge.update({ where: { id }, data: { isDeleted: true, updatedAt: new Date() } });

    try {
      const billingClients = await ServiceFactory.getActiveBillingClients(req.ispId, req.prisma);
      for (const { code, client } of billingClients) {
        try {
          if (getReferenceId?.referenceId) {
            await client.item.delete(getReferenceId.referenceId);
            console.log(`[SUCCESS] Item deleted in ${code}:`, getReferenceId.referenceId);
          }
        } catch (syncErr) {
          console.warn(`[WARNING] ${code} sync failed or skipped:`, syncErr.message);
        }
      }
    } catch (err) {
      console.warn('[WARNING] Failed to fetch active billing clients for one-time charge delete sync:', err.message);
    }
    return res.json({ message: 'Charge soft-deleted', id });
  } catch (err) {
    return next(err);
  }
}

async function syncOneTimeCharges(req, res, next) {
  try {
    const ispId = Number(req.ispId);
    const { parseAccountingItemTaxFlags } = require('../services/accountingInvoice.service');
    const billingClients = await ServiceFactory.getActiveBillingClients(ispId, req.prisma);
    if (billingClients.length === 0) return res.status(400).json({ error: 'No active billing service available' });

    // Try list items from the first active billing client
    const { code: billingCode, client } = billingClients[0];
    const items = await client.item.list();
    if (!items || !Array.isArray(items)) {
      return res.status(400).json({ error: `Failed to retrieve items from ${billingCode}` });
    }

    console.log(`[SYNC] Retrieved ${items.length} items from accounting service ${billingCode}`);

    let createdCount = 0;
    let updatedCount = 0;

    for (const item of items) {
      // Filter out package prices (Unit === 'Mbps' or containing plan durations like Month/Year)
      const isPackage = item.Unit === 'Mbps' || (item.ReferenceId && item.ReferenceId.toLowerCase().includes('month'));
      if (isPackage) continue;

      // Ensure referenceId and code are present
      let referenceId = item.ReferenceId;
      let itemCode = item.Code;
      
      if (!referenceId) {
        if (itemCode && itemCode.startsWith('INT-')) {
          referenceId = itemCode;
          itemCode = itemCode.replace('INT-', '');
        } else {
          referenceId = `INT-${itemCode || item.Id || item.id || ''}`;
        }
      }

      // Infer itemType & inventoryItemGroup from Accounting item name/group/referenceId
      const itemNameStr = String(item.Name || itemCode || '').trim();
      const itemGroupStr = String(item.ItemGroup || item.itemGroup || '').trim();
      const combinedStr = `${itemNameStr} ${itemGroupStr}`.toLowerCase();
      const refUpper = String(referenceId || '').toUpperCase();

      let inferredType = 'OTHER';
      let inferredDropWireDynamic = false;
      if (refUpper === 'INT-DW' || /drop\s*wire|dropwire/i.test(combinedStr)) {
        inferredType = 'DROP_WIRE';
        inferredDropWireDynamic = true;
      } else if (refUpper === 'INT-DR' || /\b(ont|onu|xpon|gpon|epon)\b/i.test(combinedStr)) {
        inferredType = 'ONT';
      } else if (/\brouter\b/i.test(combinedStr)) {
        inferredType = 'ROUTER';
      } else if (/set\s*top\s*box|\bstb\b|nettv/i.test(combinedStr)) {
        inferredType = 'SET_TOP_BOX';
      } else if (refUpper === 'INT-INT' || /^internet\b/i.test(itemNameStr)) {
        inferredType = 'INTERNET';
      } else if (refUpper === 'INT-SM' || /support\s*(&|and)?\s*maintenance/i.test(itemNameStr)) {
        inferredType = 'SUPPORT';
      }

      const inferredInvGroup = itemGroupStr || (inferredType === 'DROP_WIRE' ? 'Drop Wire' : (['ONT', 'ROUTER'].includes(inferredType) ? 'router' : null));

      const { isTaxable: parsedIsTaxable, isTscApplicable: parsedIsTsc } = parseAccountingItemTaxFlags(item, true, false);
      const extItemId = item.Id ?? item.id ?? null;
      const extItemIdStr = extItemId !== null && extItemId !== undefined ? String(extItemId) : null;

      let resolvedBatchId = null;
      if (extItemIdStr && client?.itemBatch?.list) {
        try {
          const batchResp = await client.itemBatch.list(extItemIdStr);
          const batchList = Array.isArray(batchResp)
            ? batchResp
            : (Array.isArray(batchResp?.Data) ? batchResp.Data : (Array.isArray(batchResp?.data) ? batchResp.data : []));
          if (batchList.length > 0) {
            const firstB = Number(batchList[0]?.BatchId ?? batchList[0]?.batchId ?? batchList[0]?.Id ?? batchList[0]?.id);
            if (Number.isInteger(firstB) && firstB > 0) resolvedBatchId = firstB;
          }
        } catch (_) {
          // Non-fatal: some items may not have batches
        }
      }

      // Check if a non-deleted OneTimeCharge already exists by referenceId, code, or name
      const matchOr = [{ referenceId }];
      if (itemCode) matchOr.push({ code: itemCode });
      if (itemNameStr) matchOr.push({ name: itemNameStr });

      const existing = await req.prisma.OneTimeCharge.findFirst({
        where: {
          ispId,
          isDeleted: false,
          OR: matchOr
        }
      });

      if (existing) {
        const shouldUpgradeType = (!existing.itemType || String(existing.itemType).toUpperCase() === 'OTHER') && inferredType !== 'OTHER';
        await req.prisma.OneTimeCharge.update({
          where: { id: existing.id },
          data: {
            name: item.Name || existing.name,
            code: itemCode || existing.code,
            description: item.Description || existing.description,
            amount: item.SalesRate !== undefined ? parseFloat(item.SalesRate) : existing.amount,
            isTaxable: parsedIsTaxable,
            isTscApplicable: parsedIsTsc,
            ...(extItemIdStr ? { accountingItemId: extItemIdStr } : {}),
            ...(resolvedBatchId ? { accountingBatchId: resolvedBatchId } : {}),
            ...(shouldUpgradeType ? { itemType: inferredType } : {}),
            ...(shouldUpgradeType && inferredDropWireDynamic ? { isDropWireDynamic: true } : {}),
            ...(!existing.inventoryItemGroup && inferredInvGroup ? { inventoryItemGroup: inferredInvGroup } : {}),
            updatedAt: new Date()
          }
        });
        updatedCount++;
      } else {
        await req.prisma.OneTimeCharge.create({
          data: {
            name: item.Name || itemCode,
            code: itemCode,
            referenceId,
            description: item.Description || '',
            amount: item.SalesRate !== undefined ? parseFloat(item.SalesRate) : 0,
            isTaxable: parsedIsTaxable,
            isTscApplicable: parsedIsTsc,
            accountingItemId: extItemIdStr,
            accountingBatchId: resolvedBatchId,
            itemType: inferredType,
            isDropWireDynamic: inferredDropWireDynamic,
            inventoryItemGroup: inferredInvGroup,
            ispId,
            isActive: true,
            isDeleted: false,
            updatedAt: new Date()
          }
        });
        createdCount++;
      }
    }

    // Strictly PULL-ONLY: never push or overwrite items in the external Accounting system during sync.
    return res.json({
      success: true,
      message: `Sync completed (pull-only): ${createdCount} imported, ${updatedCount} updated locally.`,
      created: createdCount,
      updated: updatedCount,
      retrievedFromAccounting: items.length,
      postedToAccounting: 0,
      postErrors: 0
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createOneTimeCharge,
  listOneTimeCharges,
  getOneTimeChargeById,
  updateOneTimeCharge,
  deleteOneTimeCharge,
  syncOneTimeCharges
};

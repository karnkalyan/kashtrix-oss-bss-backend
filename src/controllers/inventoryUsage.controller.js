const path = require('path');
const fs = require('fs');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { getBranchFilter, getAllSubBranchIds } = require('../utils/branchHelper');
const { logAudit } = require('../utils/auditLogger');

/**
 * Optionally re-compresses uploaded image on server if `sharp` is available.
 * Frontend already compresses images via Canvas before upload, so this is a safe enhancement.
 */
async function tryServerCompressImage(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  try {
    const sharp = require('sharp');
    const ext = path.extname(filePath).toLowerCase();
    const tmpPath = `${filePath}.tmp`;
    let pipeline = sharp(filePath).rotate().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true });
    if (ext === '.png') {
      pipeline = pipeline.png({ quality: 80, compressionLevel: 8 });
    } else if (ext === '.webp') {
      pipeline = pipeline.webp({ quality: 75 });
    } else {
      pipeline = pipeline.jpeg({ quality: 75, mozjpeg: true });
    }
    await pipeline.toFile(tmpPath);
    const origSize = fs.statSync(filePath).size;
    const newSize = fs.statSync(tmpPath).size;
    if (newSize > 0 && newSize < origSize) {
      fs.renameSync(tmpPath, filePath);
    } else {
      fs.unlinkSync(tmpPath);
    }
  } catch (_) {
    // sharp not installed or unsupported format — keep frontend-compressed file as-is
  }
}

async function listEligibleUsageItems(req, res, next) {
  try {
    const ispId = Number(req.ispId);
    const branchFilter = await getBranchFilter(req);
    const { search, type } = req.query;

    const where = {
      ispId,
      customerId: null,
      availableQty: { gt: 0 },
      status: { in: ['ASSIGNED_TO_USER', 'ASSIGNED_TO_BRANCH', 'ASSIGNED_TO_ROLE', 'IN_STOCK', 'RETURNED'] },
      ...(type && type !== 'ALL' ? { type: String(type).toUpperCase() } : {})
    };

    if (branchFilter?.branchId?.in) {
      const allowedBranchIds = branchFilter.branchId.in;
      where.OR = [
        { userId: Number(req.user.id) },
        { branchId: { in: allowedBranchIds } }
      ];
    } else if (branchFilter?.branchId === -1) {
      where.userId = Number(req.user.id);
    }

    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: q } },
            { model: { contains: q } },
            { serialNumber: { contains: q } },
            { itemGroup: { contains: q } }
          ]
        }
      ];
    }

    const items = await req.prisma.InventoryItem.findMany({
      where,
      orderBy: [{ userId: 'desc' }, { updatedAt: 'desc' }],
      take: 500,
      select: {
        id: true,
        type: true,
        name: true,
        model: true,
        serialNumber: true,
        macAddress: true,
        itemGroup: true,
        unit: true,
        unitSymbol: true,
        qty: true,
        availableQty: true,
        status: true,
        branchId: true,
        userId: true
      }
    });

    const branchIds = [...new Set(items.map(i => i.branchId).filter(Boolean))];
    const branches = branchIds.length
      ? await req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
      : [];
    const branchMap = new Map(branches.map(b => [b.id, b.name]));

    res.json({
      items: items.map(i => ({
        ...i,
        branchName: i.branchId ? (branchMap.get(i.branchId) || `Branch #${i.branchId}`) : 'Head Office',
        isAssignedToMe: Number(i.userId) === Number(req.user.id)
      }))
    });
  } catch (err) {
    next(err);
  }
}

async function listUsageRecords(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const branchFilter = await getBranchFilter(req);

    const status = String(req.query.status || 'ALL').trim().toUpperCase();
    const branchIdParam = req.query.branchId && req.query.branchId !== 'ALL' ? Number(req.query.branchId) : null;
    const itemIdParam = req.query.inventoryItemId ? Number(req.query.inventoryItemId) : null;
    const search = String(req.query.search || '').trim().toLowerCase();

    const whereClauses = ['ispId = ?'];
    const params = [ispId];

    if (branchFilter?.branchId?.in) {
      const allowedIds = branchFilter.branchId.in;
      const placeholders = allowedIds.map(() => '?').join(',');
      whereClauses.push(`(branchId IN (${placeholders}) OR submittedById = ?)`);
      params.push(...allowedIds, Number(req.user.id));
    } else if (branchFilter?.branchId === -1) {
      whereClauses.push('submittedById = ?');
      params.push(Number(req.user.id));
    }

    if (branchIdParam && !isNaN(branchIdParam)) {
      const subIds = await getAllSubBranchIds(req.prisma, branchIdParam);
      const placeholders = subIds.map(() => '?').join(',');
      whereClauses.push(`branchId IN (${placeholders})`);
      params.push(...subIds);
    }

    if (itemIdParam && !isNaN(itemIdParam)) {
      whereClauses.push('inventoryItemId = ?');
      params.push(itemIdParam);
    }

    const rawRows = await req.prisma.$queryRawUnsafe(
      `SELECT * FROM \`inventory_usage_records\` WHERE ${whereClauses.join(' AND ')} ORDER BY createdAt DESC, id DESC LIMIT 2000`,
      ...params
    );

    const rows = Array.isArray(rawRows) ? rawRows : [];
    const itemIds = [...new Set(rows.map(r => Number(r.inventoryItemId)).filter(Boolean))];
    const branchIds = [...new Set(rows.map(r => Number(r.branchId)).filter(Boolean))];
    const userIds = [...new Set(rows.flatMap(r => [Number(r.submittedById), Number(r.approvedById)]).filter(Boolean))];

    const [items, branches, users] = await Promise.all([
      itemIds.length
        ? req.prisma.InventoryItem.findMany({
            where: { id: { in: itemIds } },
            select: {
              id: true, type: true, name: true, model: true, serialNumber: true,
              macAddress: true, itemGroup: true, unit: true, unitSymbol: true,
              qty: true, availableQty: true, status: true
            }
          })
        : [],
      branchIds.length
        ? req.prisma.Branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } })
        : [],
      userIds.length
        ? req.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } })
        : []
    ]);

    const itemMap = new Map(items.map(i => [i.id, i]));
    const branchMap = new Map(branches.map(b => [b.id, b]));
    const userMap = new Map(users.map(u => [u.id, u]));

    const enriched = rows.map(r => {
      const item = itemMap.get(Number(r.inventoryItemId)) || null;
      const branch = r.branchId ? (branchMap.get(Number(r.branchId)) || null) : null;
      const submittedBy = userMap.get(Number(r.submittedById)) || null;
      const approvedBy = r.approvedById ? (userMap.get(Number(r.approvedById)) || null) : null;
      return {
        id: Number(r.id),
        ispId: Number(r.ispId),
        inventoryItemId: Number(r.inventoryItemId),
        branchId: r.branchId ? Number(r.branchId) : null,
        branchName: branch?.name || (r.branchId ? `Branch #${r.branchId}` : 'Head Office'),
        submittedById: Number(r.submittedById),
        submittedBy,
        quantity: Number(r.quantity || 1),
        title: r.title,
        description: r.description || '',
        latitude: r.latitude !== null && r.latitude !== undefined ? Number(r.latitude) : null,
        longitude: r.longitude !== null && r.longitude !== undefined ? Number(r.longitude) : null,
        locationName: r.locationName || '',
        imageUrl: r.imageUrl || null,
        status: r.status,
        approvedById: r.approvedById ? Number(r.approvedById) : null,
        approvedBy,
        approvedAt: r.approvedAt || null,
        approvalNote: r.approvalNote || '',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        item
      };
    });

    const stats = {
      total: enriched.length,
      pending: enriched.filter(r => r.status === 'PENDING').length,
      approved: enriched.filter(r => r.status === 'APPROVED').length,
      rejected: enriched.filter(r => r.status === 'REJECTED').length,
      approvedQty: enriched.filter(r => r.status === 'APPROVED').reduce((s, r) => s + r.quantity, 0)
    };

    const filtered = enriched.filter(r => {
      if (status !== 'ALL' && r.status !== status) return false;
      if (search) {
        const hay = `${r.title} ${r.description} ${r.locationName} ${r.branchName} ${r.item?.name || ''} ${r.item?.serialNumber || ''} ${r.item?.type || ''} ${r.submittedBy?.name || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    res.json({ records: filtered, stats });
  } catch (err) {
    next(err);
  }
}

async function createUsageRecord(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const itemId = Number(req.body.inventoryItemId);
    const title = String(req.body.title || '').trim();
    const description = req.body.description ? String(req.body.description).trim() : null;
    const locationName = req.body.locationName ? String(req.body.locationName).trim() : null;
    const quantity = Math.max(1, parseInt(req.body.quantity, 10) || 1);

    const rawLat = req.body.latitude !== undefined && req.body.latitude !== '' ? Number(req.body.latitude) : null;
    const rawLon = req.body.longitude !== undefined && req.body.longitude !== '' ? Number(req.body.longitude) : null;
    const latitude = rawLat !== null && !isNaN(rawLat) ? rawLat : null;
    const longitude = rawLon !== null && !isNaN(rawLon) ? rawLon : null;

    if (!itemId || isNaN(itemId)) {
      return res.status(400).json({ error: 'Please select an inventory item.' });
    }
    if (!title) {
      return res.status(400).json({ error: 'Title is required (e.g. Pole #12 Bamboo / POP OLT).' });
    }

    const item = await req.prisma.InventoryItem.findFirst({
      where: { id: itemId, ispId }
    });
    if (!item) {
      return res.status(404).json({ error: 'Inventory item not found.' });
    }
    if (item.customerId) {
      return res.status(400).json({ error: 'This item is already assigned to a customer.' });
    }
    if ((item.availableQty ?? 0) < quantity) {
      return res.status(400).json({ error: `Insufficient available stock. Available: ${item.availableQty ?? 0}, Requested: ${quantity}.` });
    }

    // Check branch access for branch-scoped users
    const branchFilter = await getBranchFilter(req);
    if (branchFilter?.branchId?.in) {
      const allowed = branchFilter.branchId.in;
      const isOwnItem = Number(item.userId) === Number(req.user.id);
      const isInBranch = item.branchId && allowed.includes(Number(item.branchId));
      if (!isOwnItem && !isInBranch) {
        return res.status(403).json({ error: 'Access denied: This item does not belong to your branch.' });
      }
    }

    let imageUrl = null;
    if (req.file) {
      await tryServerCompressImage(req.file.path);
      imageUrl = `/uploads/item-usage/${req.file.filename}`;
    }

    const resolvedBranchId = item.branchId || req.user?.branchId || req.selectedBranchId || null;

    await req.prisma.$executeRawUnsafe(
      `INSERT INTO \`inventory_usage_records\`
        (ispId, inventoryItemId, branchId, submittedById, quantity, title, description, latitude, longitude, locationName, imageUrl, status, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NOW(3), NOW(3))`,
      ispId,
      item.id,
      resolvedBranchId ? Number(resolvedBranchId) : null,
      Number(req.user.id),
      quantity,
      title.slice(0, 200),
      description,
      latitude,
      longitude,
      locationName ? locationName.slice(0, 255) : null,
      imageUrl
    );

    const inserted = await req.prisma.$queryRawUnsafe('SELECT LAST_INSERT_ID() AS id');
    const newId = Number(inserted?.[0]?.id || 0);

    await logAudit(req.prisma, req.user.id, 'INVENTORY_USAGE_SUBMIT', {
      usageRecordId: newId,
      inventoryItemId: item.id,
      quantity,
      title,
      latitude,
      longitude
    }, req).catch(() => {});

    res.status(201).json({
      success: true,
      id: newId,
      message: 'Item usage submitted for branch approval. Stock will be deducted once approved.'
    });
  } catch (err) {
    next(err);
  }
}

async function approveUsageRecord(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const recordId = Number(req.params.id);
    const approvalNote = req.body?.approvalNote ? String(req.body.approvalNote).trim() : null;

    if (!recordId || isNaN(recordId)) {
      return res.status(400).json({ error: 'Invalid usage record ID.' });
    }

    const branchFilter = await getBranchFilter(req);

    const result = await req.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe(
        'SELECT * FROM `inventory_usage_records` WHERE id = ? AND ispId = ? LIMIT 1 FOR UPDATE',
        recordId,
        ispId
      );
      const record = rows?.[0];
      if (!record) {
        throw Object.assign(new Error('Usage record not found.'), { statusCode: 404 });
      }
      if (record.status !== 'PENDING') {
        throw Object.assign(new Error(`Usage record is already ${record.status}.`), { statusCode: 400 });
      }

      if (branchFilter?.branchId?.in) {
        const allowed = branchFilter.branchId.in;
        if (!record.branchId || !allowed.includes(Number(record.branchId))) {
          throw Object.assign(new Error('Access denied: You can only approve usage records in your branch.'), { statusCode: 403 });
        }
      } else if (branchFilter?.branchId === -1) {
        throw Object.assign(new Error('Access denied: No branch scope to approve usage records.'), { statusCode: 403 });
      }

      const item = await tx.InventoryItem.findFirst({
        where: { id: Number(record.inventoryItemId), ispId }
      });
      if (!item) {
        throw Object.assign(new Error('Linked inventory item no longer exists.'), { statusCode: 404 });
      }

      const qtyToDeduct = Number(record.quantity || 1);
      const currentAvailable = Number(item.availableQty ?? 0);
      if (currentAvailable < qtyToDeduct) {
        throw Object.assign(
          new Error(`Cannot approve: available stock (${currentAvailable}) is less than requested used qty (${qtyToDeduct}).`),
          { statusCode: 400 }
        );
      }

      const nextAvailable = Math.max(0, currentAvailable - qtyToDeduct);

      await tx.InventoryItem.update({
        where: { id: item.id },
        data: {
          availableQty: nextAvailable,
          updatedAt: new Date()
        }
      });

      const locParts = [];
      if (record.locationName) locParts.push(record.locationName);
      if (record.latitude !== null && record.longitude !== null) {
        locParts.push(`GPS: ${record.latitude}, ${record.longitude}`);
      }
      const logNote = `Field Usage Approved (${qtyToDeduct} unit): ${record.title}${locParts.length ? ` [${locParts.join(' | ')}]` : ''}${approvalNote ? ` — ${approvalNote}` : ''}`;

      await tx.InventoryLog.create({
        data: {
          inventoryItemId: item.id,
          fromStatus: item.status,
          toStatus: item.status,
          fromEntityId: item.branchId || null,
          toEntityId: record.branchId ? Number(record.branchId) : (item.branchId || null),
          entityType: 'FIELD_USAGE',
          actionByUserId: Number(req.user.id),
          note: logNote.slice(0, 250)
        }
      });

      await tx.$executeRawUnsafe(
        `UPDATE \`inventory_usage_records\`
         SET status = 'APPROVED', approvedById = ?, approvedAt = NOW(3), approvalNote = ?, updatedAt = NOW(3)
         WHERE id = ?`,
        Number(req.user.id),
        approvalNote,
        recordId
      );

      return { recordId, inventoryItemId: item.id, deducted: qtyToDeduct, remainingAvailable: nextAvailable };
    });

    await logAudit(req.prisma, req.user.id, 'INVENTORY_USAGE_APPROVE', result, req).catch(() => {});

    res.json({
      success: true,
      message: 'Usage record approved and stock deducted.',
      ...result
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
}

async function rejectUsageRecord(req, res, next) {
  try {
    await ensureFinanceSchemaOnce(req.prisma);
    const ispId = Number(req.ispId);
    const recordId = Number(req.params.id);
    const approvalNote = String(req.body?.approvalNote || req.body?.reason || '').trim() || 'Rejected by branch/admin';

    if (!recordId || isNaN(recordId)) {
      return res.status(400).json({ error: 'Invalid usage record ID.' });
    }

    const rows = await req.prisma.$queryRawUnsafe(
      'SELECT * FROM `inventory_usage_records` WHERE id = ? AND ispId = ? LIMIT 1',
      recordId,
      ispId
    );
    const record = rows?.[0];
    if (!record) {
      return res.status(404).json({ error: 'Usage record not found.' });
    }
    if (record.status !== 'PENDING') {
      return res.status(400).json({ error: `Usage record is already ${record.status}.` });
    }

    const branchFilter = await getBranchFilter(req);
    if (branchFilter?.branchId?.in) {
      const allowed = branchFilter.branchId.in;
      if (!record.branchId || !allowed.includes(Number(record.branchId))) {
        return res.status(403).json({ error: 'Access denied: You can only reject usage records in your branch.' });
      }
    } else if (branchFilter?.branchId === -1) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    await req.prisma.$executeRawUnsafe(
      `UPDATE \`inventory_usage_records\`
       SET status = 'REJECTED', approvedById = ?, approvedAt = NOW(3), approvalNote = ?, updatedAt = NOW(3)
       WHERE id = ?`,
      Number(req.user.id),
      approvalNote,
      recordId
    );

    await logAudit(req.prisma, req.user.id, 'INVENTORY_USAGE_REJECT', { usageRecordId: recordId, reason: approvalNote }, req).catch(() => {});

    res.json({ success: true, message: 'Usage record rejected. Stock was not modified.' });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listEligibleUsageItems,
  listUsageRecords,
  createUsageRecord,
  approveUsageRecord,
  rejectUsageRecord
};

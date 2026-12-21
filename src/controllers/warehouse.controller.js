const { getBranchFilter } = require('../utils/branchHelper');

async function listWarehouses(req, res, next) {
  try {
    const ispId = req.ispId;
    const { type, isActive, search, branchId } = req.query;

    const where = {
      ispId,
      ...(type && { type }),
      ...(isActive !== undefined && { isActive: isActive === 'true' }),
      ...(branchId && branchId !== 'all' && { branchId: Number(branchId) })
    };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { address: { contains: search, mode: 'insensitive' } },
        { contactPerson: { contains: search, mode: 'insensitive' } }
      ];
    }

    const warehouses = await req.prisma.warehouse.findMany({
      where,
      orderBy: [{ isPrimary: 'desc' }, { name: 'asc' }],
      include: {
        _count: {
          select: {
            items: true,
            requisitions: true,
            dispatchedChallans: true
          }
        }
      }
    });

    // Gather live stock item breakdown for each warehouse
    const warehouseIds = warehouses.map(w => w.id);
    const stockStats = await req.prisma.inventoryItem.groupBy({
      by: ['warehouseId', 'status'],
      where: {
        warehouseId: { in: warehouseIds },
        ispId
      },
      _count: { id: true }
    });

    const enriched = warehouses.map(wh => {
      const stats = stockStats.filter(s => s.warehouseId === wh.id);
      const inStock = stats.find(s => s.status === 'IN_STOCK')?._count?.id || 0;
      const assigned = stats.filter(s => s.status.startsWith('ASSIGNED_')).reduce((acc, curr) => acc + curr._count.id, 0);
      const faulty = stats.find(s => s.status === 'FAULTY')?._count?.id || 0;
      const total = stats.reduce((acc, curr) => acc + curr._count.id, 0);

      return {
        ...wh,
        stockSummary: {
          total,
          inStock,
          assigned,
          faulty
        }
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

async function getWarehouse(req, res, next) {
  try {
    const ispId = req.ispId;
    const id = Number(req.params.id);

    const warehouse = await req.prisma.warehouse.findFirst({
      where: { id, ispId }
    });

    if (!warehouse) {
      return res.status(404).json({ success: false, error: 'Warehouse not found' });
    }

    // Breakdown by type
    const typeBreakdown = await req.prisma.inventoryItem.groupBy({
      by: ['type', 'status'],
      where: { warehouseId: id, ispId },
      _count: { id: true }
    });

    res.json({
      success: true,
      data: {
        ...warehouse,
        typeBreakdown
      }
    });
  } catch (err) {
    next(err);
  }
}

async function getWarehouseStock(req, res, next) {
  try {
    const ispId = req.ispId;
    const id = Number(req.params.id);
    const { status, type, search, page = 1, limit = 50 } = req.query;

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(200, Math.max(1, Number(limit)));

    const where = {
      warehouseId: id,
      ispId,
      ...(status && { status }),
      ...(type && { type })
    };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { model: { contains: search, mode: 'insensitive' } },
        { serialNumber: { contains: search, mode: 'insensitive' } },
        { macAddress: { contains: search, mode: 'insensitive' } },
        { zone: { contains: search, mode: 'insensitive' } }
      ];
    }

    const [total, items] = await Promise.all([
      req.prisma.inventoryItem.count({ where }),
      req.prisma.inventoryItem.findMany({
        where,
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
        orderBy: { updatedAt: 'desc' }
      })
    ]);

    res.json({
      success: true,
      data: {
        items,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          pages: Math.ceil(total / limitNum)
        }
      }
    });
  } catch (err) {
    next(err);
  }
}

async function createWarehouse(req, res, next) {
  try {
    const ispId = req.ispId;
    const { name, code, type = 'CENTRAL', address, contactPerson, contactPhone, isPrimary = false, branchId, managerId } = req.body;

    if (!name?.trim()) {
      return res.status(400).json({ success: false, error: 'Warehouse name is required' });
    }

    // Auto-generate code if not provided
    const whCode = code?.trim() || `WH-${Date.now().toString().slice(-6)}`;

    // Check code uniqueness within ISP
    const existingCode = await req.prisma.warehouse.findFirst({
      where: { code: whCode, ispId }
    });
    if (existingCode) {
      return res.status(409).json({ success: false, error: 'A warehouse with this code already exists.' });
    }

    if (isPrimary) {
      // Unset previous primary for this ISP
      await req.prisma.warehouse.updateMany({
        where: { ispId, isPrimary: true },
        data: { isPrimary: false }
      });
    }

    const warehouse = await req.prisma.warehouse.create({
      data: {
        ispId,
        branchId: branchId ? Number(branchId) : null,
        managerId: managerId ? Number(managerId) : null,
        name: name.trim(),
        code: whCode,
        type,
        address,
        contactPerson,
        contactPhone,
        isPrimary: Boolean(isPrimary),
        isActive: true
      }
    });

    res.status(201).json({ success: true, data: warehouse });
  } catch (err) {
    next(err);
  }
}

async function updateWarehouse(req, res, next) {
  try {
    const ispId = req.ispId;
    const id = Number(req.params.id);
    const { name, code, type, address, contactPerson, contactPhone, isPrimary, isActive, branchId, managerId } = req.body;

    const existing = await req.prisma.warehouse.findFirst({
      where: { id, ispId }
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Warehouse not found' });
    }

    if (isPrimary && !existing.isPrimary) {
      await req.prisma.warehouse.updateMany({
        where: { ispId, isPrimary: true },
        data: { isPrimary: false }
      });
    }

    const updated = await req.prisma.warehouse.update({
      where: { id },
      data: {
        ...(name && { name: name.trim() }),
        ...(code && { code: code.trim() }),
        ...(type && { type }),
        ...(address !== undefined && { address }),
        ...(contactPerson !== undefined && { contactPerson }),
        ...(contactPhone !== undefined && { contactPhone }),
        ...(isPrimary !== undefined && { isPrimary: Boolean(isPrimary) }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
        ...(branchId !== undefined && { branchId: branchId ? Number(branchId) : null }),
        ...(managerId !== undefined && { managerId: managerId ? Number(managerId) : null })
      }
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

async function deleteWarehouse(req, res, next) {
  try {
    const ispId = req.ispId;
    const id = Number(req.params.id);

    const warehouse = await req.prisma.warehouse.findFirst({
      where: { id, ispId },
      include: {
        _count: { select: { items: true } }
      }
    });

    if (!warehouse) {
      return res.status(404).json({ success: false, error: 'Warehouse not found' });
    }

    if (warehouse._count.items > 0) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete warehouse with ${warehouse._count.items} stock items. Please transfer items to another warehouse first.`
      });
    }

    await req.prisma.warehouse.delete({ where: { id } });
    res.json({ success: true, message: 'Warehouse deleted successfully' });
  } catch (err) {
    next(err);
  }
}

async function getWarehouseStats(req, res, next) {
  try {
    const ispId = req.ispId;

    const [totalWarehouses, centralWh, regionalWh, zoneStockers, totalStockItems, inStockItems, pendingRequisitions, activeChallans] = await Promise.all([
      req.prisma.warehouse.count({ where: { ispId, isActive: true } }),
      req.prisma.warehouse.count({ where: { ispId, type: 'CENTRAL', isActive: true } }),
      req.prisma.warehouse.count({ where: { ispId, type: 'REGIONAL', isActive: true } }),
      req.prisma.warehouse.count({ where: { ispId, type: { in: ['ZONE_STOCKER', 'FIELD_VAN'] }, isActive: true } }),
      req.prisma.inventoryItem.count({ where: { ispId, warehouseId: { not: null } } }),
      req.prisma.inventoryItem.count({ where: { ispId, status: 'IN_STOCK' } }),
      req.prisma.stockRequisition.count({ where: { ispId, status: 'PENDING' } }),
      req.prisma.deliveryChallan.count({ where: { ispId, status: { in: ['ISSUED', 'IN_TRANSIT'] } } })
    ]);

    res.json({
      success: true,
      data: {
        totalWarehouses,
        centralWh,
        regionalWh,
        zoneStockers,
        totalStockItems,
        inStockItems,
        pendingRequisitions,
        activeChallans
      }
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listWarehouses,
  getWarehouse,
  getWarehouseStock,
  createWarehouse,
  updateWarehouse,
  deleteWarehouse,
  getWarehouseStats
};

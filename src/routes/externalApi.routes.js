const express = require('express');
const createRateLimit = require('../middlewares/rateLimit');
const { authenticateApiToken, requireApiScope } = require('../controllers/apiToken.controller');
const { EXTERNAL_API_ROUTES } = require('../lib/externalApiCatalog');

module.exports = prisma => {
  const router = express.Router();
  router.use(createRateLimit({ windowMs: 60_000, max: 120 }));
  router.use(authenticateApiToken(prisma));

  router.get('/routes', (req, res) => {
    const scopes = new Set(req.apiScopes || []);
    const routes = EXTERNAL_API_ROUTES.filter(route => !route.scope || scopes.has('*') || scopes.has(route.scope));
    res.json({ success: true, data: { version: 'v1', routes } });
  });

  router.get('/me', requireApiScope('profile:read'), (req, res) => res.json({ success: true, data: {
    tokenId: req.apiToken.id,
    name: req.apiToken.name,
    scopes: req.apiScopes,
    ispId: req.ispId,
    branchId: req.branchId,
    resellerId: req.resellerId,
    expiresAt: req.apiToken.expiresAt,
  } }));

  router.get('/customers', requireApiScope('customers:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const where = {
        ispId: req.ispId,
        isDeleted: false,
        ...(req.branchId ? { branchId: req.branchId } : {}),
        ...(req.resellerId ? { resellerId: req.resellerId } : {}),
        ...(req.query.search ? { OR: [
          { customerUniqueId: { contains: String(req.query.search) } },
          { lead: { firstName: { contains: String(req.query.search) } } },
          { lead: { phoneNumber: { contains: String(req.query.search) } } },
        ] } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.customer.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' },
          select: { id: true, customerUniqueId: true, status: true, branchId: true, resellerId: true, createdAt: true,
            lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, email: true } } } }),
        prisma.customer.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/customers/:id', requireApiScope('customers:read'), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Customer ID must be a positive integer' });
      const item = await prisma.customer.findFirst({
        where: {
          id, ispId: req.ispId, isDeleted: false,
          ...(req.branchId ? { branchId: req.branchId } : {}),
          ...(req.resellerId ? { resellerId: req.resellerId } : {}),
        },
        select: {
          id: true, customerUniqueId: true, status: true, branchId: true, resellerId: true, createdAt: true,
          lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, email: true, address: true } },
          subscribedPkg: { select: { id: true, price: true } },
        },
      });
      if (!item) return res.status(404).json({ success: false, error: 'Customer not found' });
      res.json({ success: true, data: item });
    } catch (error) { next(error); }
  });

  router.get('/devices', requireApiScope('devices:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const where = { ispId: req.ispId, isDeleted: false, ...(req.branchId ? { branchId: req.branchId } : {}), ...(req.resellerId ? { resellerId: req.resellerId } : {}) };
      const [items, total] = await Promise.all([
        prisma.managedDevice.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' },
          select: { id: true, uuid: true, name: true, deviceType: true, vendor: true, model: true, status: true, site: true, branchId: true, resellerId: true, lastSeenAt: true } }),
        prisma.managedDevice.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/devices/:id', requireApiScope('devices:read'), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Device ID must be a positive integer' });
      const item = await prisma.managedDevice.findFirst({
        where: {
          id, ispId: req.ispId, isDeleted: false,
          ...(req.branchId ? { branchId: req.branchId } : {}),
          ...(req.resellerId ? { resellerId: req.resellerId } : {}),
        },
        select: {
          id: true, uuid: true, name: true, deviceType: true, vendor: true, model: true, status: true,
          statusMessage: true, site: true, branchId: true, resellerId: true, lastSeenAt: true, createdAt: true,
        },
      });
      if (!item) return res.status(404).json({ success: false, error: 'Managed device not found' });
      res.json({ success: true, data: item });
    } catch (error) { next(error); }
  });

  router.get('/packages', requireApiScope('packages:read'), async (req, res, next) => {
    try {
      const plans = await prisma.packagePlan.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        orderBy: { id: 'desc' },
        select: {
          id: true, planName: true, planCode: true, downSpeed: true, upSpeed: true, isActive: true,
          packagePrices: {
            where: { isDeleted: false },
            select: { id: true, packageName: true, price: true, renewAmountWithTax: true, packageDuration: true, isActive: true }
          }
        }
      });
      res.json({ success: true, data: plans });
    } catch (error) { next(error); }
  });

  router.get('/subscriptions', requireApiScope('billing:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const customerId = req.query.customerId ? Number(req.query.customerId) : null;
      const where = {
        customer: { ispId: req.ispId, isDeleted: false, ...(req.branchId ? { branchId: req.branchId } : {}), ...(req.resellerId ? { resellerId: req.resellerId } : {}) },
        ...(customerId ? { customerId } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.customerSubscription.findMany({
          where, skip: (page - 1) * limit, take: limit, orderBy: { id: 'desc' },
          select: {
            id: true, customerId: true, isActive: true, isTrial: true, isPaused: true, planStart: true, planEnd: true,
            packagePrice: { select: { id: true, packageName: true, price: true, packageDuration: true } }
          }
        }),
        prisma.customerSubscription.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/invoices', requireApiScope('billing:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const customerId = req.query.customerId ? Number(req.query.customerId) : null;
      const where = { ispId: req.ispId, isDeleted: false, ...(customerId ? { customerId } : {}) };
      const [items, total] = await Promise.all([
        prisma.invoice.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' } }),
        prisma.invoice.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/payments', requireApiScope('billing:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const where = { ispId: req.ispId, isDeleted: false };
      const [items, total] = await Promise.all([
        prisma.payment.findMany({ where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' } }),
        prisma.payment.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/tickets', requireApiScope('tickets:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const where = {
        ispId: req.ispId, isDeleted: false,
        ...(req.branchId ? { branchId: req.branchId } : {}),
        ...(req.query.status ? { status: String(req.query.status).toUpperCase() } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.ticket.findMany({
          where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' },
          select: { id: true, ticketNumber: true, title: true, status: true, priority: true, category: true, customerId: true, branchId: true, createdAt: true, updatedAt: true }
        }),
        prisma.ticket.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.get('/tickets/:id', requireApiScope('tickets:read'), async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Ticket ID must be a positive integer' });
      const item = await prisma.ticket.findFirst({
        where: { id, ispId: req.ispId, isDeleted: false, ...(req.branchId ? { branchId: req.branchId } : {}) },
      });
      if (!item) return res.status(404).json({ success: false, error: 'Ticket not found' });
      res.json({ success: true, data: item });
    } catch (error) { next(error); }
  });

  router.post('/tickets', requireApiScope('tickets:write'), async (req, res, next) => {
    try {
      const { title, description, priority, category, customerId } = req.body || {};
      if (!title || !String(title).trim()) return res.status(400).json({ success: false, error: 'title is required' });
      const ticketNumber = `TKT-${Date.now().toString().slice(-6)}`;
      const created = await prisma.ticket.create({
        data: {
          ticketNumber,
          title: String(title).trim(),
          description: description ? String(description) : null,
          priority: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(String(priority || '').toUpperCase()) ? String(priority).toUpperCase() : 'MEDIUM',
          category: category ? String(category) : 'GENERAL',
          customerId: customerId ? Number(customerId) : null,
          ispId: req.ispId,
          branchId: req.branchId || null,
        }
      });
      res.status(201).json({ success: true, data: created });
    } catch (error) { next(error); }
  });

  router.get('/leads', requireApiScope('leads:read'), async (req, res, next) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
      const search = req.query.search ? String(req.query.search).trim() : '';
      const where = {
        ispId: req.ispId, isDeleted: false,
        ...(req.branchId ? { branchId: req.branchId } : {}),
        ...(search ? { OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { phoneNumber: { contains: search } },
          { email: { contains: search, mode: 'insensitive' } },
        ] } : {}),
      };
      const [items, total] = await Promise.all([
        prisma.lead.findMany({
          where, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: 'desc' },
          select: { id: true, firstName: true, middleName: true, lastName: true, phoneNumber: true, email: true, address: true, status: true, convertedToCustomer: true, createdAt: true }
        }),
        prisma.lead.count({ where }),
      ]);
      res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    } catch (error) { next(error); }
  });

  router.post('/leads', requireApiScope('leads:write'), async (req, res, next) => {
    try {
      const { firstName, lastName, phoneNumber, email, address } = req.body || {};
      if (!firstName || !phoneNumber) return res.status(400).json({ success: false, error: 'firstName and phoneNumber are required' });
      const created = await prisma.lead.create({
        data: {
          firstName: String(firstName).trim(),
          lastName: lastName ? String(lastName).trim() : null,
          phoneNumber: String(phoneNumber).trim(),
          email: email ? String(email).trim().toLowerCase() : null,
          address: address ? String(address).trim() : null,
          ispId: req.ispId,
          branchId: req.branchId || null,
        }
      });
      res.status(201).json({ success: true, data: created });
    } catch (error) { next(error); }
  });

  router.get('/branches', requireApiScope('branches:read'), async (req, res, next) => {
    try {
      const items = await prisma.branch.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true, address: true, city: true, phoneNumber: true, email: true, isActive: true, isPrimary: true }
      });
      res.json({ success: true, data: items });
    } catch (error) { next(error); }
  });

  router.get('/resellers', requireApiScope('branches:read'), async (req, res, next) => {
    try {
      const items = await prisma.reseller.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true, email: true, phoneNumber: true, address: true, city: true, isActive: true }
      });
      res.json({ success: true, data: items });
    } catch (error) { next(error); }
  });

  router.get('/olts', requireApiScope('devices:read'), async (req, res, next) => {
    try {
      const items = await prisma.oLT.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, ipAddress: true, vendor: true, model: true, status: true, totalPorts: true, usedPorts: true, availablePorts: true, totalSubscribers: true, activeSubscribers: true, lastSeen: true }
      });
      res.json({ success: true, data: items });
    } catch (error) { next(error); }
  });

  router.post('/sms/send', requireApiScope('sms:send'), async (req, res, next) => {
    try {
      const { to, message, provider } = req.body || {};
      if (!to || !message) return res.status(400).json({ success: false, error: 'to and message are required' });
      const { ServiceFactory } = require('../lib/clients/ServiceFactory');
      const { ServiceController } = require('../controllers/services.controller');
      const resolvedProvider = await ServiceController.resolveSmsProvider(req.ispId, provider);
      const client = await ServiceFactory.getClient(resolvedProvider, req.ispId);
      const result = await client.sendSms(String(to).trim(), String(message));
      res.json({ success: true, provider: resolvedProvider, data: result });
    } catch (error) { next(error); }
  });

  return router;
};

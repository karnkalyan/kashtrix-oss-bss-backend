const prisma = require('../../prisma/client');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');

async function resolveEnabledAccountingClient(req) {
  const ispId = Number(req.ispId || req.user?.ispId || 0);
  if (!ispId) return null;
  const activeClients = await ServiceFactory.getActiveBillingClients(ispId, req.prisma || prisma).catch(() => []);
  return activeClients[0] || null;
}

async function getTshulCustomers(req, res) {
  try {
    const active = await resolveEnabledAccountingClient(req);
    if (!active || !active.client?.customer?.list) {
      return res.json({ success: false, enabled: false, message: 'Accounting service (Tshul/Nepurix) is not enabled.', data: [] });
    }
    const customers = await active.client.customer.list();
    res.json({ success: true, provider: active.code, data: customers });
  } catch (err) {
    console.error('Error fetching customers:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch customers', error: err.message });
  }
}


async function getTshulBranches(req, res) {
  try {
    const active = await resolveEnabledAccountingClient(req);
    if (!active || !active.client?.branch?.list) {
      return res.json({ success: false, enabled: false, message: 'Accounting service (Tshul/Nepurix) is not enabled.', data: [] });
    }
    const branch = await active.client.branch.list();
    res.json({ success: true, provider: active.code, data: branch });
  } catch (err) {
    console.error('Error fetching Branches:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch Branches', error: err.message });
  }
}


module.exports = {
  getTshulCustomers,
  getTshulBranches
};

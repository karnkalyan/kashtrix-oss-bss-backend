const service = require('../services/network-operations.service');

async function dashboard(req, res, next) {
  try { res.json({ success: true, data: await service.getDashboardSnapshot(req) }); } catch (error) { next(error); }
}

async function onts(req, res, next) {
  try { res.json({ success: true, ...(await service.listOnts(req)) }); } catch (error) { next(error); }
}

async function topology(req, res, next) {
  try { res.json({ success: true, data: await service.getTopologyData(req) }); } catch (error) { next(error); }
}

async function addTopologyLink(req, res, next) {
  try { res.status(201).json({ success: true, data: await service.createTopologyLink(req) }); } catch (error) { next(error); }
}

async function removeTopologyLink(req, res, next) {
  try { res.json({ success: true, data: await service.deleteTopologyLink(req) }); } catch (error) { next(error); }
}

async function updateTopologyPositions(req, res, next) {
  try { res.json({ success: true, data: await service.saveTopologyPositions(req) }); } catch (error) { next(error); }
}

module.exports = {
  dashboard,
  onts,
  topology,
  addTopologyLink,
  removeTopologyLink,
  updateTopologyPositions
};

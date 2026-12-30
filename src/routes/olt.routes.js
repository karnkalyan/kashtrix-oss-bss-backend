const express = require('express');
const {
  listOlts,
  getOltById,
  createOlt,
  updateOlt,
  deleteOlt,
  getOltStats,
  getOltPortsStatus,
  updateOltStatus,
  getVendors,
  getModelsByVendor,
  getOntsForOlt,
  getActiveSessions,
  syncOntsFromOlt,           // Keep old one for backward compatibility
  syncOntsBasicFromOlt,      // New: Sync basic ONT info
  syncOntDetailsFromOlt,     // New: Sync specific ONT details
  syncAllOntDetailsFromOlt,  // New: Sync all ONT details (bulk)
  testSshConnection,
  testSnmpConnection,
  getOltSnmpInfo,
  syncOntsViaSnmp,
  getOltSystemInfo,
  getGponPortInfo,
  executeBatchCommands,
  rebootOlt,
  getOltVlans,
  createOltVlan,
  updateOltVlan,
  deleteOltVlan,
  syncVlansFromOlt,
  getOltProfiles,
  createOltProfile,
  updateOltProfile,
  deleteOltProfile,
  syncProfilesFromOlt,
  getAvailablePorts,
  getOltLoadFiles,
  createOltLoadFile,
  deleteOltLoadFile,
  findFSPByMac,
  linkCustomerDeviceToOLT
} = require('../controllers/olt.controller');

const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const checkAnyPermission = require('../middlewares/checkAnyPermission');

module.exports = (prisma) => {
  const router = express.Router();

  // Middleware to inject prisma into request
  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  // Apply authentication middleware
  router.use(isAuthenticated(prisma));
  router.put('/:id/status', checkPermission('olt_update'), updateOltStatus);
  router.patch('/:id/status', checkPermission('olt_update'), updateOltStatus);

  // OLT Management Routes
  router.get('/', listOlts);
  router.get('/stats', getOltStats);
  router.get('/vendors', getVendors);
  router.get('/vendors/:vendor/models', getModelsByVendor);
  router.get('/active-sessions', getActiveSessions);

  router.post('/', checkPermission('olt_update'), createOlt);
  router.get('/:id', getOltById);
  router.get('/:id/onts', getOntsForOlt);
  router.put('/:id', checkPermission('olt_update'), updateOlt);
  router.delete('/:id', checkPermission('olt_update'), deleteOlt);
  router.post('/:id/onts/sync', checkPermission('olt_update'), syncOntsFromOlt); // Legacy endpoint
  router.post('/:id/onts/sync-basic', checkPermission('olt_update'), syncOntsBasicFromOlt); // New: Sync basic ONT info
  router.post('/:id/onts/:ontId/sync-details', checkPermission('olt_update'), syncOntDetailsFromOlt); // New: Sync specific ONT details
  router.post('/:id/onts/sync-all-details', checkPermission('olt_update'), syncAllOntDetailsFromOlt); // New: Sync all ONT details (bulk)

  // OLT SSH/SNMP Connection Testing & Sync
  router.post('/:id/test-ssh', checkPermission('olt_read'), testSshConnection);
  router.post('/:id/test-snmp', checkPermission('olt_read'), testSnmpConnection);
  router.get('/:id/snmp-info', checkPermission('olt_read'), getOltSnmpInfo);
  router.post('/:id/onts/sync-snmp', checkPermission('olt_update'), syncOntsViaSnmp);

  // OLT System Info and Sessions
  router.get('/:id/system-info', checkPermission('olt_read'), getOltSystemInfo);
  router.get('/:id/gpon-port/:port', checkPermission('olt_read'), getGponPortInfo);
  router.post('/:id/execute-batch', checkPermission('olt_update'), executeBatchCommands);
  router.post('/:id/reboot', checkPermission('olt_update'), rebootOlt);


  router.get('/:id/vlans', checkPermission('olt_read'), getOltVlans);
  router.post('/:id/vlans/sync', checkPermission('olt_update'), syncVlansFromOlt);
  router.post('/:id/vlans', checkPermission('olt_update'), createOltVlan);
  router.put('/:id/vlans/:vlanId', checkPermission('olt_update'), updateOltVlan);
  router.delete('/:id/vlans/:vlanId', checkPermission('olt_update'), deleteOltVlan);

  // Profile Management Routes
  router.get('/:id/profiles', checkPermission('olt_read'), getOltProfiles);
  router.post('/:id/profiles/sync', checkPermission('olt_update'), syncProfilesFromOlt);
  router.post('/:id/profiles', checkPermission('olt_update'), createOltProfile);
  router.put('/:id/profiles/:profileId', checkPermission('olt_update'), updateOltProfile);
  router.delete('/:id/profiles/:profileId', checkPermission('olt_update'), deleteOltProfile);

  router.get('/:id/load-files', checkPermission('olt_read'), getOltLoadFiles);
  router.post('/:id/load-files', checkPermission('olt_update'), createOltLoadFile);
  router.delete('/:id/load-files/:fileId', checkPermission('olt_update'), deleteOltLoadFile);

  // Get available ports for VLAN/Profile assignment
  router.get('/:id/available-ports', checkPermission('olt_read'), getAvailablePorts);
  router.get('/:id/ports', checkPermission('olt_read'), getOltPortsStatus);

  // Find OLT / F/S/P by ONT MAC address or Serial Number & link customer device
  router.post('/:id/find-fsp-by-mac', checkAnyPermission(['olt_mac_lookup', 'olt_read', 'customer_read']), findFSPByMac);
  router.post('/:id/link-customer-device', checkAnyPermission(['olt_customer_link', 'olt_update', 'customer_update']), linkCustomerDeviceToOLT);

  return router;
};

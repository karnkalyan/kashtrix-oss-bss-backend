const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const HuaweiOLTDriver = require('../drivers/huawei/HuaweiOLTDriver');
const {
  MIGRATION_FIELD_SCHEMAS,
  detectOltTech,
  resolveCrossTechIdentifiers,
  validateAndPlanMigration,
  executeCliOnTargetOlt
} = require('../services/device-migration.service');

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canRead = checkAnyPermission(['olt_read', 'devices_view', 'services_read']);
  const canManage = checkAnyPermission(['olt_manage', 'services_manage', 'settings_update']);

  router.get('/schemas', auth, canRead, (req, res) => {
    res.json({ success: true, data: MIGRATION_FIELD_SCHEMAS });
  });

  router.get('/olts', auth, canRead, async (req, res, next) => {
    try {
      const olts = await prisma.oLT.findMany({
        where: { ispId: req.ispId, isDeleted: false },
        include: {
          serviceBoards: { orderBy: { slot: 'asc' } },
          oltProfiles: { select: { id: true, profileId: true, name: true, type: true } },
          oltVlans: { select: { id: true, vlanId: true, name: true, gemIndex: true, vlanType: true } },
          _count: { select: { onts: true } }
        },
        orderBy: { name: 'asc' }
      });

      res.json({
        success: true,
        data: olts.map((o) => ({
          id: o.id,
          name: o.name,
          vendor: o.vendor,
          model: o.model,
          ipAddress: o.ipAddress,
          status: o.status,
          detectedTech: detectOltTech(o),
          ontCount: o._count?.onts || 0,
          serviceBoards: o.serviceBoards,
          profiles: o.oltProfiles,
          vlans: o.oltVlans
        }))
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/source/:oltId/onts', auth, canRead, async (req, res, next) => {
    try {
      const oltId = Number(req.params.oltId);
      const olt = await prisma.oLT.findFirst({
        where: { id: oltId, ispId: req.ispId, isDeleted: false },
        include: { serviceBoards: true }
      });
      if (!olt) return res.status(404).json({ success: false, error: 'Source OLT not found.' });

      const onts = await prisma.oNT.findMany({
        where: { oltId, ispId: req.ispId, isDeleted: false },
        include: { ontDetails: true },
        orderBy: [{ servicePort: 'asc' }, { id: 'asc' }]
      });

      res.json({
        success: true,
        olt: { id: olt.id, name: olt.name, vendor: olt.vendor, model: olt.model, detectedTech: detectOltTech(olt) },
        data: onts
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/source/:oltId/sync-service-ports', auth, canRead, async (req, res, next) => {
    try {
      const oltId = Number(req.params.oltId);
      const olt = await prisma.oLT.findFirst({
        where: { id: oltId, ispId: req.ispId, isDeleted: false },
        include: { serviceBoards: true }
      });
      if (!olt) return res.status(404).json({ success: false, error: 'Source OLT not found.' });

      if (!/huawei/i.test(String(olt.vendor || ''))) {
        return res.status(400).json({
          success: false,
          error: `Live SSH service-port discovery is currently supported for Huawei OLTs (selected: ${olt.vendor}). You can still configure multiple VLAN / GEM ports manually below.`
        });
      }

      const driver = new HuaweiOLTDriver({
        ...olt,
        sshHost: olt.sshHost || olt.ipAddress
      });
      const livePorts = await driver.getServicePorts();

      // Group live service-ports by fsp + ont_id
      const grouped = new Map();
      for (const sp of Array.isArray(livePorts) ? livePorts : []) {
        const key = `${String(sp.fsp || '').replace(/\s+/g, '')}#${String(sp.ont_id ?? '')}`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push({
          index: sp.index,
          vlan: String(sp.vlan || ''),
          userVlan: String(sp.flow_para || sp.vlan || ''),
          gemPort: String(sp.gemport ?? ''),
          flow_type: sp.flow_type || 'vlan',
          flow_para: sp.flow_para || String(sp.vlan || ''),
          tagTransform: 'translate',
          rx: sp.rx,
          tx: sp.tx,
          state: sp.state
        });
      }

      const onts = await prisma.oNT.findMany({
        where: { oltId, ispId: req.ispId, isDeleted: false },
        include: { ontDetails: true }
      });

      let updatedOnts = 0;
      for (const ont of onts) {
        const fsp = String(ont.ontDetails?.fsp || ont.servicePort || '').replace(/\s+/g, '');
        const oid = String(ont.ontDetails?.ontId ?? ont.ontId ?? '').trim();
        const ports = grouped.get(`${fsp}#${oid}`);
        if (ports && ports.length > 0 && ont.ontDetails?.id) {
          await prisma.oNTDetails.update({
            where: { id: ont.ontDetails.id },
            data: { servicePorts: ports, lastSync: new Date() }
          });
          updatedOnts += 1;
        }
      }

      res.json({
        success: true,
        message: `Synced ${livePorts.length} live service-port(s) across ${updatedOnts} ONT(s) from ${olt.name}.`,
        data: { totalServicePorts: livePorts.length, updatedOnts }
      });
    } catch (err) {
      res.status(502).json({
        success: false,
        error: `Failed to fetch live service-ports from OLT via SSH: ${err.message}`
      });
    }
  });

  router.post('/validate', auth, canRead, async (req, res, next) => {
    try {
      const { sourceOltId, targetOltId, targetTech, selectedOntIds, defaults, customOverrides, useLiveAcs = false } = req.body || {};
      const [sourceOlt, targetOlt] = await Promise.all([
        prisma.oLT.findFirst({
          where: { id: Number(sourceOltId), ispId: req.ispId, isDeleted: false },
          include: { serviceBoards: true, oltProfiles: true, oltVlans: true }
        }),
        prisma.oLT.findFirst({
          where: { id: Number(targetOltId), ispId: req.ispId, isDeleted: false },
          include: { serviceBoards: true, oltProfiles: true, oltVlans: true }
        })
      ]);

      if (!sourceOlt || !targetOlt) {
        return res.status(404).json({ success: false, error: 'Both Source OLT and Target OLT are required.' });
      }

      const ontWhere = { oltId: sourceOlt.id, ispId: req.ispId, isDeleted: false };
      if (Array.isArray(selectedOntIds) && selectedOntIds.length > 0) {
        ontWhere.id = { in: selectedOntIds.map(Number).filter(Number.isInteger) };
      }

      const sourceOnts = await prisma.oNT.findMany({
        where: ontWhere,
        include: { ontDetails: true },
        orderBy: [{ servicePort: 'asc' }, { id: 'asc' }]
      });

      const { resolvedMap, summary } = await resolveCrossTechIdentifiers({
        prisma,
        ispId: req.ispId,
        sourceOlt,
        targetOlt,
        sourceOnts,
        targetTechOverride: targetTech,
        customOverrides: customOverrides || {},
        useLiveAcs: Boolean(useLiveAcs)
      });

      const plan = validateAndPlanMigration({
        sourceOlt,
        targetOlt,
        sourceOnts,
        targetTechOverride: targetTech,
        defaults: defaults || {},
        customOverrides: customOverrides || {},
        resolvedIdentifiers: resolvedMap,
        resolutionSummary: summary
      });

      res.json({ success: true, data: plan });
    } catch (err) {
      next(err);
    }
  });

  router.post('/execute', auth, canManage, async (req, res, next) => {
    try {
      const { sourceOltId, targetOltId, targetTech, selectedOntIds, defaults, customOverrides, mode = 'DRY_RUN' } = req.body || {};
      const [sourceOlt, targetOlt] = await Promise.all([
        prisma.oLT.findFirst({
          where: { id: Number(sourceOltId), ispId: req.ispId, isDeleted: false },
          include: { serviceBoards: true, oltProfiles: true, oltVlans: true }
        }),
        prisma.oLT.findFirst({
          where: { id: Number(targetOltId), ispId: req.ispId, isDeleted: false },
          include: { serviceBoards: true, oltProfiles: true, oltVlans: true }
        })
      ]);

      if (!sourceOlt || !targetOlt) {
        return res.status(404).json({ success: false, error: 'Source or Target OLT not found.' });
      }

      const ontWhere = { oltId: sourceOlt.id, ispId: req.ispId, isDeleted: false };
      if (Array.isArray(selectedOntIds) && selectedOntIds.length > 0) {
        ontWhere.id = { in: selectedOntIds.map(Number).filter(Number.isInteger) };
      }

      const sourceOnts = await prisma.oNT.findMany({
        where: ontWhere,
        include: { ontDetails: true },
        orderBy: [{ servicePort: 'asc' }, { id: 'asc' }]
      });

      const { resolvedMap, summary } = await resolveCrossTechIdentifiers({
        prisma,
        ispId: req.ispId,
        sourceOlt,
        targetOlt,
        sourceOnts,
        targetTechOverride: targetTech,
        customOverrides: customOverrides || {},
        useLiveAcs: false
      });

      const plan = validateAndPlanMigration({
        sourceOlt,
        targetOlt,
        sourceOnts,
        targetTechOverride: targetTech,
        defaults: defaults || {},
        customOverrides: customOverrides || {},
        resolvedIdentifiers: resolvedMap,
        resolutionSummary: summary
      });

      if (!plan.allValid) {
        return res.status(400).json({
          success: false,
          error: `${plan.incompleteCount} ONT(s) still have missing required fields or board validation errors. Fill defaults or per-ONT custom values first.`,
          data: plan
        });
      }

      const execMode = String(mode).toUpperCase() === 'EXECUTE' ? 'EXECUTE' : 'DRY_RUN';
      let status = 'VALIDATED';
      let migratedCount = plan.readyCount;
      let failedCount = 0;
      let executionLog = { mode: execMode, message: 'Dry-run CLI generated and validated.' };

      if (execMode === 'EXECUTE') {
        try {
          const sshRes = await executeCliOnTargetOlt(targetOlt, plan.generatedCli);
          status = 'EXECUTED';
          executionLog = { mode: execMode, transcript: sshRes.transcript };
        } catch (err) {
          status = 'FAILED';
          migratedCount = 0;
          failedCount = plan.readyCount;
          executionLog = { mode: execMode, error: err.message };
        }
      }

      const job = await prisma.deviceMigrationJob.create({
        data: {
          ispId: req.ispId,
          sourceOltId: sourceOlt.id,
          targetOltId: targetOlt.id,
          sourceVendor: sourceOlt.vendor,
          targetVendor: targetOlt.vendor,
          sourceTech: plan.sourceTech,
          targetTech: plan.targetTech,
          mode: execMode,
          defaultsJson: defaults || {},
          ontMappingsJson: plan.plannedOnts,
          generatedCli: plan.generatedCli,
          executionLog,
          totalOnts: plan.totalOnts,
          migratedCount,
          failedCount,
          status,
          createdById: req.user?.id || null,
          completedAt: new Date()
        }
      });

      res.status(status === 'FAILED' ? 502 : 201).json({
        success: status !== 'FAILED',
        message: status === 'EXECUTED'
          ? `Migrated ${migratedCount} ONT(s) to ${targetOlt.name}.`
          : status === 'VALIDATED'
            ? `Validated ${plan.readyCount} ONT(s) and generated CLI migration script.`
            : executionLog.error || 'Migration execution failed.',
        data: { job, plan }
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/jobs', auth, canRead, async (req, res, next) => {
    try {
      const jobs = await prisma.deviceMigrationJob.findMany({
        where: { ispId: req.ispId },
        orderBy: { createdAt: 'desc' },
        take: 30
      });
      res.json({ success: true, data: jobs });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

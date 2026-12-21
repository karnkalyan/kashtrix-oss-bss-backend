// src/prisma/client.js
const { PrismaClient } = require('@prisma/client');
const rawPrisma = new PrismaClient();

const SKIP_CHANGE_LOG_MODELS = new Set([
  'ChangeHistoryLog',
  'SystemLog',
  'AuditLog',
  'AccountingApiLog',
  'ServiceLog',
  'CustomerNotificationLog',
  'SmsCampaignLog',
  'YeastarCallLog',
  'AsteriskCallLog',
  'TaskActivityLog',
  'InventoryLog',
  'UserSession',
  'RefreshToken',
]);

const prisma = rawPrisma.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const { getRequestContext, runWithoutChangeLog } = require('../src/utils/requestContext');
        const ctx = getRequestContext();
        if (!ctx || ctx.skipChangeLog || !model || SKIP_CHANGE_LOG_MODELS.has(model)) {
          return query(args);
        }
        if (operation !== 'create' && operation !== 'update' && operation !== 'delete') {
          return query(args);
        }

        let beforeData = null;
        if ((operation === 'update' || operation === 'delete') && args?.where) {
          try {
            const delegateName = model.charAt(0).toLowerCase() + model.slice(1);
            const delegate = rawPrisma[delegateName];
            if (delegate?.findUnique) {
              beforeData = await runWithoutChangeLog(() =>
                delegate.findUnique({ where: args.where })
              );
            }
          } catch (_) {
            beforeData = null;
          }
        }

        const result = await query(args);

        try {
          const { recordChangeHistory } = require('../src/services/changeHistory.service');
          ctx.hasDbChange = true;
          const recId = result?.id ?? beforeData?.id ?? args?.where?.id ?? null;
          void recordChangeHistory(rawPrisma, {
            ispId: ctx.ispId,
            userId: ctx.userId,
            source: 'DB',
            provider: 'INTERNAL',
            method: ctx.method,
            endpoint: ctx.path,
            model,
            recordId: recId,
            action: operation.toUpperCase(),
            beforeData,
            afterData: operation === 'delete' ? null : result,
            requestPayload: ctx.body,
            statusCode: 200,
            success: true,
          });
        } catch (_) {
          // non-blocking
        }

        return result;
      },
    },
  },
});

const aliases = {
  Branch: 'branch',
  BranchSetting: 'branchSetting',
  ConnectionType: 'connectionType',
  ConnectionUser: 'connectionUser',
  CustomerDevice: 'customerDevice',
  customerDevice: 'customerDevice',
  CustomerDocument: 'customerDocument',
  customerDocument: 'customerDocument',
  CustomerOrderManagement: 'customerOrderManagement',
  customerOrderManagement: 'customerOrderManagement',
  CustomerServiceConnection: 'customerServiceConnection',
  customerServiceConnection: 'customerServiceConnection',
  CustomerSubscribedService: 'customerSubscribedService',
  customerSubscribedService: 'customerSubscribedService',
  CustomerSubscription: 'customerSubscription',
  customerSubscription: 'customerSubscription',
  Department: 'department',
  ISPSettings: 'iSPSettings',
  InventoryItem: 'inventoryItem',
  InventoryLog: 'inventoryLog',
  Lead: 'lead',
  MapFile: 'mapFile',
  MapFolder: 'mapFolder',
  OLT: 'oLT',
  ONT: 'oNT',
  ONTDetails: 'oNTDetails',
  OLTProfile: 'oLTProfile',
  OLTVLAN: 'oLTVLAN',
  PackagePlan: 'packagePlan',
  PackagePrice: 'packagePrice',
  PackagePlanBranch: 'packagePlanBranch',
  PackageOneTimeCharges: 'packageOneTimeCharge',
  packageOneTimeCharges: 'packageOneTimeCharge',
  packageonetimecharges: 'packageOneTimeCharge',
  OneTimeCharge: 'oneTimeCharge',
  ServiceBoard: 'serviceBoard',
  ServiceBoardPort: 'serviceBoardPort',
  ServiceCredential: 'serviceCredential',
  Splitter: 'splitter',
  splitter: 'splitter',
  TR069Device: 'tr069Device',
  Ticket: 'ticket',
  Vendor: 'vendor',
  vendor: 'vendor'
};

for (const [alias, delegate] of Object.entries(aliases)) {
  if (!prisma[alias] && prisma[delegate]) {
    prisma[alias] = prisma[delegate];
  }
}

module.exports = prisma;

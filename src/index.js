const express = require('express');
const http = require('http');
const prisma = require('../prisma/client.js'); // Adjust the path as necessary
const cors = require('cors');
const path = require('path');
const cookieParser = require('cookie-parser');
const WebSocketManager = require('./lib/websocket.js'); // Your WebSocketManager class
const YeastarService = require('./services/yeaster.service');
const AsteriskService = require('./services/asterisk.service');
const { licenseGuard } = require('./services/license.service');

require('dotenv').config();
// Trigger nodemon reload



const app = express();
app.set('trust proxy', true);

const usersRouter = require('./routes/users');
const authRouter = require('./routes/auth.routes');
const tshulRouter = require('./routes/tshul.routes');
const departmentRouter = require('./routes/department.routes');
const rolesRouter = require('./routes/roles.routes');
const connection = require('./routes/connection.routes');
const pkgplanRouter = require('./routes/packagePlan.routes');
const packagePrice = require('./routes/packagePrice.routes');
const extraCharges = require('./routes/extraCharges.routes');
const customerRouter = require('./routes/customer.routes');
const existingISPRouter = require('./routes/existingisp.routes');
const leadRouter = require('./routes/lead.routes');
const membershipRouter = require('./routes/membership.routes');
const ispRouter = require('./routes/isp.routes');
const followupRouter = require('./routes/followup.routes');
const esewaRouter = require('./routes/esewa.routes');
const khaltiRouter = require('./routes/khalti.routes');
const secureSettingsRouter = require('./routes/secureSettings.routes');
const externalPaymentRouter = require('./routes/externalPayment.routes');
const paymentGatewayRouter = require('./routes/paymentGateway.routes');
const oltRouter = require('./routes/olt.routes');
const splitterRouter = require('./routes/splitter.routes');
const yeasterRouter = require('./routes/yeaster.routes');
const asteriskRouter = require('./routes/asterisk.routes');
const voipRouter = require('./routes/voip.routes');
const accountingRouter = require('./routes/accounting.routes');
const sshServiceRouter = require('./routes/ssh.services.routes.js');
const deviceRouter = require('./routes/device.routes');
const branchRouter = require('./routes/branch.routes');
const serviceRouter = require('./routes/service.routes');
const nasRouter = require('./routes/nas.routes');
const tr069DeviceRouter = require('./routes/tr069device.routes');
const inventoryRouter = require('./routes/inventory.routes');
const vendorRouter = require('./routes/vendor.routes');
const settingsRouter = require('./routes/settings.routes');
const licenseRouter = require('./routes/license.routes');
const fiberMapRouter = require('./routes/fiberMap.routes');
const billingRouter = require('./routes/billing.routes');
const walletRouter = require('./routes/wallet.routes');
const ticketRouter = require('./routes/ticket.routes');
const notificationRouter = require('./routes/notification.routes');
const messageRouter = require('./routes/message.routes');
const mailRouter = require('./routes/mail.routes');
const templateRouter = require('./routes/template.routes');
const taskRouter = require('./routes/task.routes');
const importRouter = require('./routes/import.routes');
const nepalpayRouter = require('./routes/nepalpay.routes');
const mcpRouter = require('./routes/mcp.routes');
const aiAgentRouter = require('./routes/ai-agent.routes');
const aiAgentApprovalRouter = require('./routes/ai-agent-approval.routes');
const aiAgentConversationRouter = require('./routes/ai-agent-conversation.routes');
const apiTokenRouter = require('./routes/apiToken.routes');
const externalApiRouter = require('./routes/externalApi.routes');
const oauthRouter = require('./routes/oauth.routes');
const globalPaymentRouter = require('./routes/globalPayment.routes');
const gpsRouter = require('./routes/gps.routes');
const managedDeviceRouter = require('./routes/managed-device.routes');
const networkOperationsRouter = require('./routes/network-operations.routes');
const omnichannelRouter = require('./routes/omnichannel.routes');
const prepaidWalletRouter = require('./routes/prepaidWallet.routes');
const resellerRouter = require('./routes/reseller.routes');
const themeRouter = require('./routes/theme.routes');
const twilioRouter = require('./routes/twilio.routes');
const warehouseRouter = require('./routes/warehouse.routes');
const smsGatewayRoutes = require('./routes/smsGateway.routes');
const ontProxyRoutes = require('./routes/ontProxy.routes');
const hardwareBackupRouter = require('./routes/hardwareBackup.routes');
const deviceMigrationRouter = require('./routes/deviceMigration.routes');
const networkAnalyticsRouter = require('./routes/networkAnalytics.routes');
const taskLogger = require('./middlewares/taskLogger');
const createRateLimit = require('./middlewares/rateLimit');
const systemLogger = require('./middlewares/systemLogger');
const ispResolver = require('./middlewares/ispResolver');
const { installConsoleSystemLogger } = require('./utils/systemLogger');

installConsoleSystemLogger(prisma);
require('./utils/initExternalPaymentDb')(prisma).catch(err => console.warn('[initExternalPaymentDb] Warning:', err.message));

// Dynamic ONT Web UI Reverse Proxy MUST be mounted BEFORE JSON/urlencoded body parsers
// so router login POST requests stream raw bytes without hanging.
app.use(ontProxyRoutes.subdomainProxyMiddleware(prisma));
app.use('/router-proxy', ontProxyRoutes.proxyRouter(prisma));

app.use(systemLogger(prisma));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cookieParser());
app.use(taskLogger());
app.use('/uploads', express.static(path.join(__dirname, '../../uploads')));
app.use(createRateLimit({
    windowMs: Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60000),
    max: Number(process.env.API_RATE_LIMIT_MAX || 300)
}));

const allowedOrigins = [
    'https://radius.kisan.net.np',
    'https://radius.namaste.net.np',
    'https://cms.arrownet.com.np',
    'https://api.cms.arrownet.com.np',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:4001',
];

const allowedOriginSuffixes = [
    '.kisan.net.np',
    '.kisannet.com',
    '.namaste.net.np',
    '.arrownet.com.np',
];

app.use(cors((req, callback) => {
    const origin = req.get('origin');
    const host = req.get('host')?.split(':')[0];

    let isAllowed = !origin;
    if (origin) {
        try {
            const originUrl = new URL(origin);
            const originHost = originUrl.hostname;
            isAllowed =
                originHost === host ||
                allowedOrigins.includes(origin) ||
                allowedOriginSuffixes.some((suffix) => originHost === suffix.slice(1) || originHost.endsWith(suffix));
        } catch (error) {
            isAllowed = false;
        }
    }

    callback(null, {
        origin: isAllowed,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
        credentials: true,
        allowedHeaders: ['Content-Type', 'Authorization', 'x-selected-branch-id'],
        exposedHeaders: ['Content-Range', 'Content-Length', 'Content-Disposition'],
    });
}));

app.use('/uploads', express.static(path.resolve(__dirname, '../uploads')));
app.use('/api/uploads', express.static(path.resolve(__dirname, '../uploads')));


app.use('/mcp', mcpRouter(prisma));
app.use('/api/mcp', mcpRouter(prisma));


app.use('/license', licenseRouter(prisma));
app.use('/api/license', licenseRouter(prisma));
app.use(ispResolver(prisma));
app.use(licenseGuard(prisma));

app.use('/users', usersRouter(prisma));
app.use('/auth', authRouter(prisma));
app.use('/tshul', tshulRouter);
app.use('/department', departmentRouter(prisma));
app.use('/roles', rolesRouter(prisma));
app.use('/connection', connection(prisma));
app.use('/pkgplan', pkgplanRouter(prisma));
app.use('/package-price', packagePrice(prisma));
app.use('/package-prices', packagePrice(prisma));
app.use('/extra-charges', extraCharges(prisma));
app.use('/one-time-charges', extraCharges(prisma));
app.use('/customer', customerRouter(prisma));
app.use('/existingisp', existingISPRouter(prisma));
app.use('/lead', leadRouter(prisma));
app.use('/leads', leadRouter(prisma));
app.use('/membership', membershipRouter(prisma));
app.use('/isp', ispRouter(prisma));
app.use('/followup', followupRouter(prisma));
app.use('/follow-ups', followupRouter(prisma));
app.use('/esewa', esewaRouter(prisma));
app.use('/khalti', khaltiRouter(prisma));
app.use('/nepalpay', nepalpayRouter(prisma));
app.use('/nchl', nepalpayRouter(prisma));
app.use('/secure-settings', secureSettingsRouter(prisma));
app.use('/externalpayment', externalPaymentRouter(prisma));
app.use('/paymentgateway', paymentGatewayRouter(prisma));
app.use('/olt', oltRouter(prisma));
app.use('/splitters', splitterRouter(prisma));
app.use('/splitter', splitterRouter(prisma));
app.use('/accounting', accountingRouter(prisma));
app.use('/voip', voipRouter(prisma));
app.use('/services/voip', voipRouter(prisma));
app.use('/yeaster', yeasterRouter(prisma));
app.use('/asterisk', asteriskRouter(prisma));
app.use('/ssh-service', sshServiceRouter(prisma));
app.use('/device', smsGatewayRoutes.deviceRouter(prisma));
app.use('/device', deviceRouter(prisma));
app.use('/sms-gateway/device', smsGatewayRoutes.deviceRouter(prisma));
app.use('/sms-gateway/v1', smsGatewayRoutes.publicApiRouter(prisma));
app.use('/sms-gateway', smsGatewayRoutes.adminRouter(prisma));
app.use('/branches', branchRouter(prisma));
app.use('/branch', branchRouter(prisma));
app.use('/services', serviceRouter(prisma));
app.use('/service', serviceRouter(prisma));
app.use('/nas', nasRouter(prisma));
app.use('/tr069-devices', tr069DeviceRouter(prisma));
app.use('/inventory', inventoryRouter(prisma));
app.use('/vendors', vendorRouter(prisma));
app.use('/settings', settingsRouter(prisma));
app.use('/fiber-map', fiberMapRouter(prisma));
app.use('/billing', billingRouter(prisma));
app.use('/wallet', walletRouter(prisma));
app.use('/wallets', walletRouter(prisma));
app.use('/billing/requests', require('./routes/branchRequest.routes')(prisma));
app.use('/tickets', ticketRouter(prisma));
app.use('/notifications', notificationRouter(prisma));
app.use('/messages', messageRouter(prisma));
app.use('/mail', mailRouter(prisma));
app.use('/templates', templateRouter(prisma));
app.use('/tasks', taskRouter(prisma));
app.use('/dashboard', require('./routes/dashboard.routes')(prisma));
app.use('/customer-types', require('./routes/customertype.routes')(prisma));
app.use('/bulk-inventory', require('./routes/bulkinventory.routes')(prisma));
app.use('/drums', require('./routes/drum.routes')(prisma));
app.use('/audit-logs', require('./routes/audit.routes')(prisma));
app.use('/system-logs', require('./routes/systemLog.routes')(prisma));
app.use('/system_logs', require('./routes/systemLog.routes')(prisma));
app.use('/reports', require('./routes/report.routes')(prisma));
app.use('/import', importRouter(prisma));
app.use('/software-support', require('./routes/softwareSupport.routes')(prisma));
app.use('/platform-customization', require('./routes/platformCustomization.routes')(prisma));
app.use('/custom-reports', require('./routes/dynamicReports.routes')(prisma));
app.use('/ai-agents', aiAgentRouter(prisma));
app.use('/ai-agent-approvals', aiAgentApprovalRouter(prisma));
app.use('/ai-agent-conversations', aiAgentConversationRouter(prisma));
app.use('/api-tokens', apiTokenRouter(prisma));
app.use('/external-api', externalApiRouter(prisma));
app.use('/external/v1', externalApiRouter(prisma));
app.use('/api/v1', externalApiRouter(prisma));
app.use('/external-payment', externalPaymentRouter(prisma));
app.use('/oauth', oauthRouter(prisma));
app.get('/.well-known/openid-configuration', (req, res) => res.json(oauthRouter.buildDiscoveryDoc(req)));
app.use('/global-payment', globalPaymentRouter(prisma));
app.use('/global-payments', globalPaymentRouter(prisma));
app.use('/payment', globalPaymentRouter(prisma));
app.use('/gps', gpsRouter(prisma));
app.use('/devices', managedDeviceRouter(prisma));
app.use('/managed-devices', managedDeviceRouter(prisma));
app.use('/network-operations', networkOperationsRouter(prisma));
app.use('/omnichannel', omnichannelRouter(prisma));
app.use('/prepaid-wallet', prepaidWalletRouter(prisma));
app.use('/prepaid-wallets', prepaidWalletRouter(prisma));
app.use('/resellers', resellerRouter(prisma));
app.use('/themes', themeRouter(prisma));
app.use('/twilio', twilioRouter(prisma));
app.use('/warehouses', warehouseRouter(prisma));
app.use('/ont-proxy', ontProxyRoutes.apiRouter(prisma));
app.use('/hardware-backups', hardwareBackupRouter(prisma));
app.use('/device-migrations', deviceMigrationRouter(prisma));
app.use('/network-analytics', networkAnalyticsRouter(prisma));

app.use('/api/users', usersRouter(prisma));
app.use('/api/auth', authRouter(prisma));
app.use('/api/tshul', tshulRouter);
app.use('/api/department', departmentRouter(prisma));
app.use('/api/roles', rolesRouter(prisma));
app.use('/api/connection', connection(prisma));
app.use('/api/pkgplan', pkgplanRouter(prisma));
app.use('/api/package-price', packagePrice(prisma));
app.use('/api/package-prices', packagePrice(prisma));
app.use('/api/extra-charges', extraCharges(prisma));
app.use('/api/one-time-charges', extraCharges(prisma));
app.use('/api/customer', customerRouter(prisma));

app.use('/api/existingisp', existingISPRouter(prisma));
app.use('/api/lead', leadRouter(prisma));
app.use('/api/leads', leadRouter(prisma));
app.use('/api/membership', membershipRouter(prisma));
app.use('/api/isp', ispRouter(prisma));
app.use('/api/followup', followupRouter(prisma));
app.use('/api/follow-ups', followupRouter(prisma));
app.use('/api/esewa', esewaRouter(prisma));
app.use('/api/khalti', khaltiRouter(prisma));
app.use('/api/nepalpay', nepalpayRouter(prisma));
app.use('/api/nchl', nepalpayRouter(prisma));
app.use('/api/secure-settings', secureSettingsRouter(prisma));
app.use('/api/externalpayment', externalPaymentRouter(prisma));
app.use('/api/external-payment', externalPaymentRouter(prisma));
app.use('/api/paymentgateway', paymentGatewayRouter(prisma));
app.use('/api/olt', oltRouter(prisma));
app.use('/api/splitters', splitterRouter(prisma));
app.use('/api/splitter', splitterRouter(prisma));
app.use('/api/accounting', accountingRouter(prisma));
app.use('/api/voip', voipRouter(prisma));
app.use('/api/services/voip', voipRouter(prisma));
app.use('/api/yeaster', yeasterRouter(prisma));
app.use('/api/asterisk', asteriskRouter(prisma));
app.use('/api/ssh-service', sshServiceRouter(prisma));
app.use('/api/device', smsGatewayRoutes.deviceRouter(prisma));
app.use('/api/device', deviceRouter(prisma));
app.use('/api/sms-gateway/device', smsGatewayRoutes.deviceRouter(prisma));
app.use('/api/sms-gateway/v1', smsGatewayRoutes.publicApiRouter(prisma));
app.use('/api/sms-gateway', smsGatewayRoutes.adminRouter(prisma));
app.use('/api/branches', branchRouter(prisma));
app.use('/api/branch', branchRouter(prisma));
app.use('/api/services', serviceRouter(prisma));
app.use('/api/service', serviceRouter(prisma));
app.use('/api/nas', nasRouter(prisma));
app.use('/api/tr069-devices', tr069DeviceRouter(prisma));
app.use('/api/inventory', inventoryRouter(prisma));
app.use('/api/vendors', vendorRouter(prisma));
app.use('/api/settings', settingsRouter(prisma));
app.use('/api/fiber-map', fiberMapRouter(prisma));
app.use('/api/billing', billingRouter(prisma));
app.use('/api/wallet', walletRouter(prisma));
app.use('/api/wallets', walletRouter(prisma));
app.use('/api/billing/requests', require('./routes/branchRequest.routes')(prisma));
app.use('/api/tickets', ticketRouter(prisma));
app.use('/api/notifications', notificationRouter(prisma));
app.use('/api/messages', messageRouter(prisma));
app.use('/api/mail', mailRouter(prisma));
app.use('/api/templates', templateRouter(prisma));
app.use('/api/tasks', taskRouter(prisma));
app.use('/api/dashboard', require('./routes/dashboard.routes')(prisma));
app.use('/api/customer-types', require('./routes/customertype.routes')(prisma));
app.use('/api/bulk-inventory', require('./routes/bulkinventory.routes')(prisma));
app.use('/api/drums', require('./routes/drum.routes')(prisma));
app.use('/api/audit-logs', require('./routes/audit.routes')(prisma));
app.use('/api/system-logs', require('./routes/systemLog.routes')(prisma));
app.use('/api/system_logs', require('./routes/systemLog.routes')(prisma));
app.use('/api/reports', require('./routes/report.routes')(prisma));
app.use('/api/import', importRouter(prisma));
app.use('/api/software-support', require('./routes/softwareSupport.routes')(prisma));
app.use('/api/platform-customization', require('./routes/platformCustomization.routes')(prisma));
app.use('/api/custom-reports', require('./routes/dynamicReports.routes')(prisma));
app.use('/api/ai-agents', aiAgentRouter(prisma));
app.use('/api/ai-agent-approvals', aiAgentApprovalRouter(prisma));
app.use('/api/ai-agent-conversations', aiAgentConversationRouter(prisma));
app.use('/api/api-tokens', apiTokenRouter(prisma));
app.use('/api/external-api', externalApiRouter(prisma));
app.use('/api/external/v1', externalApiRouter(prisma));
app.use('/api/oauth', oauthRouter(prisma));
app.use('/api/global-payment', globalPaymentRouter(prisma));
app.use('/api/global-payments', globalPaymentRouter(prisma));
app.use('/api/payment', globalPaymentRouter(prisma));
app.use('/api/gps', gpsRouter(prisma));
app.use('/api/devices', managedDeviceRouter(prisma));
app.use('/api/managed-devices', managedDeviceRouter(prisma));
app.use('/api/network-operations', networkOperationsRouter(prisma));
app.use('/api/omnichannel', omnichannelRouter(prisma));
app.use('/api/prepaid-wallet', prepaidWalletRouter(prisma));
app.use('/api/prepaid-wallets', prepaidWalletRouter(prisma));
app.use('/api/resellers', resellerRouter(prisma));
app.use('/api/themes', themeRouter(prisma));
app.use('/api/twilio', twilioRouter(prisma));
app.use('/api/warehouses', warehouseRouter(prisma));
app.use('/api/ont-proxy', ontProxyRoutes.apiRouter(prisma));
app.use('/api/hardware-backups', hardwareBackupRouter(prisma));
app.use('/api/device-migrations', deviceMigrationRouter(prisma));
app.use('/api/network-analytics', networkAnalyticsRouter(prisma));


// JSON 404 handler for unmatched API routes
app.use((req, res) => {
    res.status(404).json({
        error: `Endpoint not found: ${req.method} ${req.originalUrl}`,
    });
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    if (err?.code === 'P2002') {
        const target = Array.isArray(err?.meta?.target) ? err.meta.target.join(', ') : String(err?.meta?.target || '');
        let friendly = 'An item with this identifier already exists.';
        if (/macAddress/i.test(target)) {
            friendly = 'This MAC address is already assigned to an existing device. Please select a different device or batch.';
        } else if (/serialNumber/i.test(target)) {
            friendly = 'This Serial Number is already assigned to an existing device. Please select a different device or batch.';
        } else if (/ponSerial/i.test(target)) {
            friendly = 'This PON Serial Number is already assigned to an existing device.';
        } else if (/email/i.test(target)) {
            friendly = 'This email address is already registered.';
        } else if (/username/i.test(target)) {
            friendly = 'This username is already taken.';
        } else if (target) {
            friendly = `Duplicate entry already exists (${target.replace(/_key$/i, '').replace(/_/g, ' ')}).`;
        }
        return res.status(409).json({ success: false, error: friendly });
    }
    const status = err.status || err.statusCode || 500;
    const rawMsg = String(err.message || '');
    const safeMsg = rawMsg.includes('Invalid `prisma.')
        ? 'Could not save record due to a duplicate or invalid value. Please check your input and try again.'
        : (rawMsg || (status >= 500 ? 'Internal Server Error' : 'Request failed'));
    res.status(status).json({
        success: false,
        error: safeMsg,
        details: process.env.NODE_ENV === 'development' ? err : {},
    });
});

// Create HTTP server
const PORT = process.env.PORT || 3200;
const server = http.createServer(app);

// Create WebSocket server
const webSocketManager = new WebSocketManager(server);
global.wsManager = webSocketManager;

// Store WebSocket manager in app for route access if needed
app.set('webSocketManager', webSocketManager);

// Start server
server.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Server listening on http://localhost:${PORT}`);
    console.log(`🌐 WebSocket available at ws://localhost:${PORT}/ws`);
    console.log(`CORS Client Origin: ${process.env.CLIENT_ORIGIN}`);

    // Seed default message templates for all ISPs
    // Ensure MySQL inventory status ENUM columns include DAMAGED and REFURBISHED (skip on PostgreSQL)
    const dbUrl = String(process.env.DATABASE_URL || '').toLowerCase();
    if (dbUrl.startsWith('mysql')) {
        (async () => {
            try {
                const enumVals = "'IN_STOCK','ASSIGNED_TO_BRANCH','ASSIGNED_TO_USER','ASSIGNED_TO_CUSTOMER','ASSIGNED_TO_ROLE','RETURNED','FAULTY','DAMAGED','REFURBISHED','SCRAPPED'";
                await prisma.$executeRawUnsafe(`ALTER TABLE inventoryitem MODIFY COLUMN status ENUM(${enumVals}) NOT NULL DEFAULT 'IN_STOCK'`);
                await prisma.$executeRawUnsafe(`ALTER TABLE inventorylog MODIFY COLUMN fromStatus ENUM(${enumVals}) NULL`);
                await prisma.$executeRawUnsafe(`ALTER TABLE inventorylog MODIFY COLUMN toStatus ENUM(${enumVals}) NOT NULL`);
            } catch (e) {
                console.warn('[STARTUP] Inventory status ENUM sync skipped/warning:', e.message);
            }
        })();
    }

    prisma.iSP.findMany({ select: { id: true } })
        .then(async (isps) => {
            const { seedDefaultTemplates } = require('./utils/templateHelper');
            for (const isp of isps) {
                try {
                    await seedDefaultTemplates(isp.id, prisma);
                } catch (e) {
                    console.error(`Failed to seed templates for ISP ${isp.id}:`, e.message);
                }
            }
        })
        .catch((err) => {
            console.error('Failed to retrieve ISPs for template seeding:', err.message);
        });

    YeastarService.initializeAllListeners(prisma).catch((error) => {
        console.error('[YEASTAR] Failed to auto-start listeners:', error.message);
    });

    AsteriskService.initializeAllListeners(prisma).catch((error) => {
        console.error('[ASTERISK] Failed to auto-start listeners:', error.message);
    });

    const { runCustomerLifecycle } = require('./services/customerLifecycle.service');
    const { runScheduledNotificationEvents } = require('./services/notificationEvents.service');
    // Do NOT trigger notification events (auto SMS/Email) immediately on server restart
    runCustomerLifecycle(prisma, { skipNotifications: true }).catch(error => console.error('[CUSTOMER LIFECYCLE]', error.message));
    const lifecycleTimer = setInterval(() => runCustomerLifecycle(prisma).catch(error => console.error('[CUSTOMER LIFECYCLE]', error.message)), 6 * 60 * 60 * 1000);
    lifecycleTimer.unref();

    // Run scheduled SMS/Email events every 30 minutes (dedupKey prevents duplicate sends, and 120s startup cooldown protects restarts)
    const notifTimer = setInterval(async () => {
        try {
            const isps = await prisma.iSP.findMany({ select: { id: true } });
            for (const isp of isps) {
                await runScheduledNotificationEvents(prisma, isp.id).catch(err =>
                    console.error(`[NOTIFICATION EVENTS] ISP ${isp.id}:`, err.message)
                );
            }
        } catch (err) {
            console.error('[NOTIFICATION EVENTS] Timer error:', err.message);
        }
    }, 30 * 60 * 1000);
    notifTimer.unref();

    const { runOltSnmpAutoSync } = require('./services/oltSnmpAutoSync.service');
    const oltSnmpTimer = setInterval(() => {
        runOltSnmpAutoSync(prisma).catch(err => console.error('[OLT SNMP AUTO-SYNC] Timer error:', err.message));
    }, 5 * 60 * 1000);
    oltSnmpTimer.unref();

    const { runGlobalBootstrapDaemonTick } = require('./services/tr069Bootstrap.service');
    const tr069BootstrapTimer = setInterval(() => {
        runGlobalBootstrapDaemonTick(prisma).catch(err => console.error('[TR-069 BOOTSTRAP] Timer error:', err.message));
    }, 60 * 1000);
    tr069BootstrapTimer.unref();

    const { startAutoRadiusPasswordPoller } = require('./services/radiusAutoPassword.service');
    startAutoRadiusPasswordPoller(prisma, 15000);

    const { startContinuousWorkforce } = require('./services/ai-workforce-daemon.service');
    startContinuousWorkforce(prisma);
    console.log('🤖 [AI Workforce Daemon] Continuous autonomous AI agents & support email monitor started');
});

// Graceful shutdown
process.on('SIGTERM', async () => {
    console.log('Shutting down server...');
    if (webSocketManager.shutdown) {
        webSocketManager.shutdown();
    }
    process.exit(0);
});

process.on('beforeExit', async () => {
    await prisma.$disconnect();
});

/**
 * Get all ISP settings
 */
function isSystemAdmin(req) {
    if (req.user?.isPlatformSuperAdmin) return true;
    const role = String(req.user?.role || '').toLowerCase();
    return role === 'administrator' || role === 'admin' || role === 'isp_admin' || role === 'isp admin' || role === 'super admin' || role.startsWith('global');
}

const SENSITIVE_SETTING_KEYS = new Set([
    'appLicenseToken',
    'appHardwareFingerprint',
    'smtpPass',
    'imapPass',
    'freeCustomerSecretKey'
]);

const REDACTED_SETTING_VALUE = '********';

function sanitizeSettingsForResponse(settingsObj) {
    return Object.entries(settingsObj).reduce((acc, [key, value]) => {
        if (SENSITIVE_SETTING_KEYS.has(key)) {
            if (value) acc[`${key}Configured`] = 'true';
            return acc;
        }
        acc[key] = value;
        return acc;
    }, {});
}

function shouldSkipSensitiveWrite(key, value) {
    return SENSITIVE_SETTING_KEYS.has(key) && (!String(value || '').trim() || String(value) === REDACTED_SETTING_VALUE);
}

function normalizeSettingsInput(settings = []) {
    const normalized = [];
    const push = (key, value, description) => {
        if (shouldSkipSensitiveWrite(key, value)) return;
        normalized.push({ key, value: String(value), description });
    };

    settings.forEach((setting) => {
        push(setting.key, setting.value, setting.description);
        if (setting.key === 'emailNotifications') {
            push('enableMailNotifications', setting.value, 'Synced email notification setting');
        }
        if (setting.key === 'enableMailNotifications') {
            push('emailNotifications', setting.value, 'Synced email notification setting');
        }
        if (setting.key === 'smsNotifications') {
            push('enableSmsService', setting.value, 'Synced SMS notification setting');
        }
        if (setting.key === 'enableSmsService') {
            push('smsNotifications', setting.value, 'Synced SMS notification setting');
        }
    });

    const deduped = new Map();
    normalized.forEach((setting) => deduped.set(setting.key, setting));
    return Array.from(deduped.values());
}

async function getSettings(req, res, next) {
    try {
        const ispId = req.ispId;
        const settings = await req.prisma.ISPSettings.findMany({
            where: { ispId }
        });

        const ispSuffix = `_isp${ispId}`;
        const settingsObj = {};
        // First map suffixed ISP-scoped keys (e.g. timezone_isp2 -> timezone)
        for (const s of settings) {
            if (ispId && s.key.endsWith(ispSuffix)) {
                const baseKey = s.key.slice(0, -ispSuffix.length);
                if (baseKey && settingsObj[baseKey] === undefined) {
                    settingsObj[baseKey] = s.value;
                }
            }
        }
        // Exact keys take precedence
        for (const s of settings) {
            settingsObj[s.key] = s.value;
        }

        res.json(sanitizeSettingsForResponse(settingsObj));
    } catch (err) {
        next(err);
    }
}

async function upsertIspScopedSetting(prisma, ispId, key, value, description) {
    const ispSuffix = `_isp${ispId}`;
    const scopedKey = `${key}${ispSuffix}`;
    const existingOwn = await prisma.ISPSettings.findFirst({
        where: { ispId, key: { in: [key, scopedKey] } },
        orderBy: { id: 'asc' }
    });
    if (existingOwn) {
        return prisma.ISPSettings.update({
            where: { id: existingOwn.id },
            data: { value: String(value), ...(description !== undefined ? { description } : {}), updatedAt: new Date() }
        });
    }
    const takenByOther = await prisma.ISPSettings.findUnique({ where: { key }, select: { id: true, ispId: true } });
    const targetKey = takenByOther && Number(takenByOther.ispId) !== Number(ispId) ? scopedKey : key;
    return prisma.ISPSettings.upsert({
        where: { key: targetKey },
        update: { value: String(value), ...(description !== undefined ? { description } : {}), ispId, updatedAt: new Date() },
        create: { key: targetKey, value: String(value), description: description || null, ispId, updatedAt: new Date() }
    });
}

/**
 * Update or create a setting
 */
async function updateSetting(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can update master settings.' });
        }
        const { key, value, description } = req.body;
        const ispId = req.ispId;
        const normalizedSettings = normalizeSettingsInput([{ key, value, description }]);

        if (normalizedSettings.length === 0) {
            return res.json({ key, skipped: true, message: 'Sensitive setting was left unchanged.' });
        }

        const results = [];
        for (const setting of normalizedSettings) {
            results.push(await upsertIspScopedSetting(req.prisma, ispId, setting.key, setting.value, setting.description));
        }
        const [updated] = results;

        if (normalizedSettings.some(s => s.key === 'defaultReadPermissions')) {
            const isAuthenticated = require('../middlewares/isAuthenticated');
            isAuthenticated.invalidateDefaultReadPermissionsCache?.(ispId);
        }

        res.json(updated);
    } catch (err) {
        next(err);
    }
}

/**
 * Batch update settings
 */
async function batchUpdateSettings(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can update master settings.' });
        }
        const { settings } = req.body; // Expecting [{key, value, description}]
        const ispId = req.ispId;
        const normalizedSettings = normalizeSettingsInput(Array.isArray(settings) ? settings : []);

        for (const s of normalizedSettings) {
            await upsertIspScopedSetting(req.prisma, ispId, s.key, String(s.value), s.description);
        }
        if (normalizedSettings.some(s => s.key === 'defaultReadPermissions')) {
            const isAuthenticated = require('../middlewares/isAuthenticated');
            isAuthenticated.invalidateDefaultReadPermissionsCache?.(ispId);
        }
        res.json({ message: 'Settings updated successfully' });
    } catch (err) {
        next(err);
    }
}

/**
 * Encode the plaintext credentials required by eSewa's access-token request.
 * Values are intentionally not persisted or logged.
 */
async function generateEsewaBase64(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can generate eSewa credentials.' });
        }

        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        const clientSecret = typeof req.body?.clientSecret === 'string' ? req.body.clientSecret : '';

        if (!password || !clientSecret) {
            return res.status(400).json({ error: 'password and clientSecret are required' });
        }
        if (Buffer.byteLength(password, 'utf8') < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 bytes long' });
        }
        const secretLength = Buffer.byteLength(clientSecret, 'utf8');
        if (secretLength < 32 || secretLength > 64) {
            return res.status(400).json({ error: 'Client secret must be between 32 and 64 bytes long' });
        }

        return res.json({
            passwordBase64: Buffer.from(password, 'utf8').toString('base64'),
            clientSecretBase64: Buffer.from(clientSecret, 'utf8').toString('base64')
        });
    } catch (err) {
        next(err);
    }
}

async function getEsewaConfiguration(req, res, next) {
    try {
        const [tokenConfig, service] = await Promise.all([
            req.prisma.eSewaConfiguration.findUnique({ where: { ispId: req.ispId } }),
            req.prisma.iSPService.findFirst({
                where: { ispId: req.ispId, service: { code: 'ESEWA' }, isDeleted: false },
                select: { config: true, isActive: true, isEnabled: true }
            })
        ]);
        const serviceConfig = service?.config && typeof service.config === 'object' ? service.config : {};
        res.json({
            tokenEnabled: Boolean(tokenConfig?.isActive),
            epayEnabled: serviceConfig.epayEnabled !== false,
            username: tokenConfig?.username || 'esewa-client',
            passwordConfigured: Boolean(tokenConfig?.passwordHash),
            clientSecretConfigured: Boolean(tokenConfig?.clientSecret),
            serviceEnabled: Boolean(service?.isActive && service?.isEnabled)
        });
    } catch (err) { next(err); }
}

async function saveEsewaConfiguration(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can configure eSewa.' });
        }
        const { tokenEnabled, epayEnabled, username, password, clientSecret } = req.body || {};
        const cleanUsername = String(username || 'esewa-client').trim();
        const existing = await req.prisma.eSewaConfiguration.findUnique({ where: { ispId: req.ispId } });
        if (tokenEnabled && !existing && (!password || !clientSecret)) {
            return res.status(400).json({ error: 'Password and client secret are required when enabling token payment for the first time' });
        }
        if (clientSecret) {
            const length = Buffer.byteLength(String(clientSecret), 'utf8');
            if (length < 32 || length > 64) return res.status(400).json({ error: 'Client secret must be between 32 and 64 bytes long' });
        }
        if (password && Buffer.byteLength(String(password), 'utf8') < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 bytes long' });
        }

        const service = await req.prisma.iSPService.findFirst({
            where: { ispId: req.ispId, service: { code: 'ESEWA' }, isDeleted: false }
        });
        if (!service) return res.status(400).json({ error: 'Enable eSewa in the service catalog first' });
        const currentServiceConfig = service.config && typeof service.config === 'object' ? service.config : {};

        await req.prisma.$transaction(async tx => {
            await tx.iSPService.update({
                where: { id: service.id },
                data: { config: { ...currentServiceConfig, integrationMode: 'TOKEN_BASED', tokenEnabled: Boolean(tokenEnabled), epayEnabled: Boolean(epayEnabled) } }
            });
            const data = {
                username: cleanUsername,
                isActive: Boolean(tokenEnabled),
                authMethod: 'BEARER',
                ...(password ? { passwordHash: await bcrypt.hash(String(password), 10) } : {}),
                ...(clientSecret ? { clientSecret: String(clientSecret) } : {})
            };
            if (existing) {
                await tx.eSewaConfiguration.update({ where: { ispId: req.ispId }, data });
            } else if (password && clientSecret) {
                await tx.eSewaConfiguration.create({ data: { ispId: req.ispId, ...data } });
            }
        });
        res.json({ success: true, tokenEnabled: Boolean(tokenEnabled), epayEnabled: Boolean(epayEnabled), username: cleanUsername });
    } catch (err) { next(err); }
}

async function getExternalPaymentConfiguration(req, res, next) {
    try {
        const [tokenConfig, service] = await Promise.all([
            req.prisma.externalPaymentConfiguration.findUnique({ where: { ispId: req.ispId } }),
            req.prisma.iSPService.findFirst({
                where: { ispId: req.ispId, service: { code: 'EXTERNAL_PAYMENT' }, isDeleted: false },
                select: { config: true, isActive: true, isEnabled: true }
            })
        ]);
        const crypto = require('crypto');
        res.json({
            ispId: req.ispId,
            enabled: Boolean(tokenConfig?.isActive),
            username: tokenConfig?.username || `ext_isp${req.ispId}_${crypto.randomBytes(3).toString('hex')}`,
            passwordConfigured: Boolean(tokenConfig?.passwordHash),
            apiKeyConfigured: Boolean(tokenConfig?.apiKey),
            apiKey: tokenConfig?.apiKey || null,
            authMethod: tokenConfig?.authMethod || 'BEARER',
            defaultPaymentMode: tokenConfig?.defaultPaymentMode || 'EXTERNAL',
            serviceEnabled: Boolean(service?.isActive && service?.isEnabled)
        });
    } catch (err) { next(err); }
}

async function saveExternalPaymentConfiguration(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can configure External Payment.' });
        }
        const crypto = require('crypto');
        const { enabled = true, username, password, apiKey, authMethod = 'BEARER', defaultPaymentMode = 'EXTERNAL' } = req.body || {};
        const cleanUsername = String(username || `ext_isp${req.ispId}_${crypto.randomBytes(3).toString('hex')}`).trim();
        const existing = await req.prisma.externalPaymentConfiguration.findUnique({ where: { ispId: req.ispId } });

        const data = {
            username: cleanUsername,
            isActive: Boolean(enabled),
            authMethod: String(authMethod || 'BEARER').toUpperCase(),
            defaultPaymentMode: String(defaultPaymentMode || 'EXTERNAL').toUpperCase(),
            ...(password ? { passwordHash: await bcrypt.hash(String(password), 10) } : {}),
            ...(apiKey !== undefined ? { apiKey: String(apiKey || '') } : {})
        };

        if (existing) {
            await req.prisma.externalPaymentConfiguration.update({ where: { ispId: req.ispId }, data });
        } else {
            if (!password) {
                data.passwordHash = await bcrypt.hash(`Ext#ISP${req.ispId}!${crypto.randomBytes(4).toString('hex')}`, 10);
            }
            await req.prisma.externalPaymentConfiguration.create({ data: { ispId: req.ispId, ...data } });
        }

        res.json({
            success: true,
            ispId: req.ispId,
            enabled: Boolean(enabled),
            username: cleanUsername,
            authMethod: data.authMethod,
            defaultPaymentMode: data.defaultPaymentMode
        });
    } catch (err) { next(err); }
}

const RADIUS_POOLS_KEY = (ispId) => `isp:${ispId}:radiusPools`;

function normalizePool(input) {
    const value = String(input?.value || input?.name || '').trim();
    if (!value) return null;
    return {
        id: value,
        name: String(input?.name || value).trim(),
        value,
        description: String(input?.description || '').trim(),
        type: String(input?.type || 'ipv4').trim().toLowerCase(),
        isActive: input?.isActive === undefined ? true : Boolean(input.isActive),
    };
}

async function readRadiusPools(prisma, ispId) {
    const setting = await prisma.ISPSettings.findUnique({ where: { key: RADIUS_POOLS_KEY(ispId) } });
    if (!setting?.value) return [];
    try {
        const parsed = JSON.parse(setting.value);
        return Array.isArray(parsed) ? parsed.map(normalizePool).filter(Boolean) : [];
    } catch {
        return [];
    }
}

async function writeRadiusPools(prisma, ispId, pools) {
    const value = JSON.stringify(pools.map(normalizePool).filter(Boolean));
    return prisma.ISPSettings.upsert({
        where: { key: RADIUS_POOLS_KEY(ispId) },
        update: { value, description: 'RADIUS framed pool values', updatedAt: new Date() },
        create: { key: RADIUS_POOLS_KEY(ispId), value, description: 'RADIUS framed pool values', ispId, updatedAt: new Date() }
    });
}

async function listRadiusPools(req, res, next) {
    try {
        res.json({ success: true, data: await readRadiusPools(req.prisma, req.ispId) });
    } catch (err) {
        next(err);
    }
}

async function upsertRadiusPool(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can update RADIUS pools.' });
        }
        const pool = normalizePool(req.body);
        if (!pool) return res.status(400).json({ error: 'Pool value is required' });

        const pools = await readRadiusPools(req.prisma, req.ispId);
        const nextPools = pools.filter((item) => item.value !== pool.value);
        nextPools.push(pool);
        nextPools.sort((a, b) => a.name.localeCompare(b.name));
        await writeRadiusPools(req.prisma, req.ispId, nextPools);
        res.json({ success: true, data: pool, pools: nextPools });
    } catch (err) {
        next(err);
    }
}

async function deleteRadiusPool(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can update RADIUS pools.' });
        }
        const value = String(req.params.value || '').trim();
        const pools = await readRadiusPools(req.prisma, req.ispId);
        const nextPools = pools.filter((pool) => pool.value !== value);
        await writeRadiusPools(req.prisma, req.ispId, nextPools);
        res.json({ success: true, pools: nextPools });
    } catch (err) {
        next(err);
    }
}

async function getKhaltiConfiguration(req, res, next) {
    try {
        const service = await req.prisma.iSPService.findFirst({
            where: { ispId: req.ispId, service: { code: 'KHALTI' }, isDeleted: false },
            include: { credentials: true }
        });
        const cfg = service?.config && typeof service.config === 'object' ? service.config : {};
        const creds = Array.isArray(service?.credentials) ? service.credentials : [];
        const hasSecret = Boolean(creds.find(c => String(c.key || '').toLowerCase().includes('secret') && c.value));
        const envCred = creds.find(c => ['env', 'environment', 'mode'].includes(String(c.key || '').toLowerCase()))?.value;
        const websiteCred = creds.find(c => String(c.key || '').toLowerCase().includes('website'))?.value;
        res.json({
            epayEnabled: cfg.epayEnabled !== false && Boolean(service?.isEnabled),
            env: cfg.env || envCred || 'production',
            websiteUrl: cfg.websiteUrl || websiteCred || '',
            returnUrl: cfg.returnUrl || '',
            secretKeyConfigured: hasSecret,
            serviceEnabled: Boolean(service?.isActive && service?.isEnabled)
        });
    } catch (err) { next(err); }
}

async function saveKhaltiConfiguration(req, res, next) {
    try {
        if (!isSystemAdmin(req)) {
            return res.status(403).json({ error: 'Only system administrators can configure Khalti.' });
        }
        const { epayEnabled, env, websiteUrl, returnUrl, secretKey } = req.body || {};
        const origin = String(req.headers.origin || `${req.protocol}://${req.get('host')}` || process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
        const resolvedWebsiteUrl = String(websiteUrl || '').trim() || origin;
        const resolvedReturnUrl = String(returnUrl || '').trim() || `${resolvedWebsiteUrl}/payment/khalti/callback`;

        let catalog = await req.prisma.service.findFirst({ where: { code: 'KHALTI' } });
        if (!catalog) {
            catalog = await req.prisma.service.create({
                data: {
                    name: 'Khalti',
                    code: 'KHALTI',
                    description: 'Khalti ePayment v2 digital payment gateway',
                    category: 'PAYMENT',
                    iconUrl: '/icons/khalti.svg',
                    isActive: true
                }
            });
        }
        let service = await req.prisma.iSPService.findFirst({
            where: { ispId: req.ispId, serviceId: catalog.id, isDeleted: false }
        });
        const currentConfig = service?.config && typeof service.config === 'object' ? service.config : {};
        const nextConfig = {
            ...currentConfig,
            epayEnabled: Boolean(epayEnabled),
            env: env === 'sandbox' ? 'sandbox' : 'production',
            websiteUrl: resolvedWebsiteUrl,
            returnUrl: resolvedReturnUrl
        };

        if (!service) {
            service = await req.prisma.iSPService.create({
                data: {
                    ispId: req.ispId,
                    serviceId: catalog.id,
                    isActive: true,
                    isEnabled: Boolean(epayEnabled),
                    config: nextConfig
                }
            });
        } else {
            service = await req.prisma.iSPService.update({
                where: { id: service.id },
                data: {
                    isActive: true,
                    isEnabled: Boolean(epayEnabled),
                    config: nextConfig
                }
            });
        }

        const upsertCred = async (key, value) => {
            if (value === undefined || value === null || value === '') return;
            const existing = await req.prisma.serviceCredential.findFirst({
                where: { ispServiceId: service.id, key }
            });
            if (existing) {
                await req.prisma.serviceCredential.update({
                    where: { id: existing.id },
                    data: { value: String(value) }
                });
            } else {
                await req.prisma.serviceCredential.create({
                    data: { ispServiceId: service.id, key, value: String(value) }
                });
            }
        };

        if (secretKey) await upsertCred('secret_key', String(secretKey).trim());
        await upsertCred('env', nextConfig.env);
        if (nextConfig.websiteUrl) await upsertCred('website_url', nextConfig.websiteUrl);

        res.json({ success: true, message: 'Khalti configuration saved' });
    } catch (err) { next(err); }
}

async function getCalendarSystem(req, res, next) {
    try {
        const rows = await req.prisma.ISPSettings.findMany({
            where: { ispId: req.ispId, key: { in: ['defaultCalendarSystem', 'timezone'] } }
        });
        const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        const system = String(map.defaultCalendarSystem || 'AD').toUpperCase() === 'BS' ? 'BS' : 'AD';
        const timezone = String(map.timezone || 'Asia/Kathmandu').trim() || 'Asia/Kathmandu';
        res.json({ system, timezone });
    } catch (err) { next(err); }
}

const whatsappService = require('../services/whatsapp.service');
const databaseBackupService = require('../services/database-backup.service');

async function getWhatsAppSettings(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.getSettings(req.ispId) }); } catch (err) { next(err); }
}
async function getWhatsAppStatus(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.getStatus(req.ispId) }); } catch (err) { next(err); }
}
async function sendCustomWhatsAppMessage(req, res, next) {
    try {
        const roleName = String(req.user?.role || '').toLowerCase();
        const isAdmin = ['administrator', 'admin', 'super admin', 'superadmin', 'isp_admin', 'isp admin'].includes(roleName);
        const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
        const canSend = isAdmin || ['customer_send_sms', 'communication_messaging', 'settings_update'].some(p => perms.includes(p));
        if (!canSend) {
            return res.status(403).json({ success: false, message: 'You do not have permission to send custom WhatsApp messages.' });
        }
        const { customerId = null, phone, message } = req.body || {};
        const result = await whatsappService.sendCustomCustomerMessage(req.prisma, req.ispId, {
            customerId,
            phone,
            message,
            userId: req.user?.id || null
        });
        res.json({ success: true, data: result });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message || 'Failed to send WhatsApp message' });
    }
}
async function updateWhatsAppSettings(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.updateSettings(req.ispId, req.body || {}) }); } catch (err) { next(err); }
}
async function generateWhatsAppQr(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.generateQrSession(req.ispId) }); } catch (err) { next(err); }
}
async function disconnectWhatsAppQr(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.disconnectQrSession(req.ispId) }); } catch (err) { next(err); }
}
async function simulateWhatsAppQrScan(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.simulateQrScan(req.ispId, req.body?.phoneNumber) }); } catch (err) { next(err); }
}
async function listWhatsAppChats(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.listConversations(req.ispId) }); } catch (err) { next(err); }
}
async function getWhatsAppChatMessages(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.getConversationMessages(req.ispId, req.params.phone) }); } catch (err) { next(err); }
}
async function sendWhatsAppChatMessage(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.sendChatMessage(req.ispId, req.params.phone, req.body?.message || req.body?.body || '') }); } catch (err) { next(err); }
}
async function listWhatsAppAutomationRules(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.listAutomationRules(req.ispId) }); } catch (err) { next(err); }
}
async function saveWhatsAppAutomationRule(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.saveAutomationRule(req.ispId, req.body || {}) }); } catch (err) { next(err); }
}
async function deleteWhatsAppAutomationRule(req, res, next) {
    try { res.json({ success: true, data: await whatsappService.deleteAutomationRule(req.ispId, req.params.id) }); } catch (err) { next(err); }
}

async function getDatabaseBackupSettings(req, res, next) {
    try { res.json({ success: true, data: await databaseBackupService.getConfig() }); } catch (err) { next(err); }
}
async function updateDatabaseBackupSettings(req, res, next) {
    try { res.json({ success: true, data: await databaseBackupService.saveConfig(req.body || {}, req.user?.id) }); } catch (err) { next(err); }
}
async function runDatabaseBackupNow(req, res, next) {
    try { res.json({ success: true, data: await databaseBackupService.runBackup({ trigger: 'MANUAL', userId: req.user?.id }) }); } catch (err) { next(err); }
}

module.exports = {
    getSettings,
    updateSetting,
    batchUpdateSettings,
    generateEsewaBase64,
    getEsewaConfiguration,
    saveEsewaConfiguration,
    getKhaltiConfiguration,
    saveKhaltiConfiguration,
    getExternalPaymentConfiguration,
    saveExternalPaymentConfiguration,
    listRadiusPools,
    upsertRadiusPool,
    deleteRadiusPool,
    getCalendarSystem,
    getWhatsAppSettings,
    getWhatsAppStatus,
    sendCustomWhatsAppMessage,
    updateWhatsAppSettings,
    generateWhatsAppQr,
    disconnectWhatsAppQr,
    simulateWhatsAppQrScan,
    listWhatsAppChats,
    getWhatsAppChatMessages,
    sendWhatsAppChatMessage,
    listWhatsAppAutomationRules,
    saveWhatsAppAutomationRule,
    deleteWhatsAppAutomationRule,
    getDatabaseBackupSettings,
    updateDatabaseBackupSettings,
    runDatabaseBackupNow
};
const bcrypt = require('bcrypt');

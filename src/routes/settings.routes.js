const express = require('express');
const router = express.Router();
const settingsController = require('../controllers/settings.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const {
    ensureNotificationEventSchema,
    seedDefaultRulesIfEmpty,
    runScheduledNotificationEvents
} = require('../services/notificationEvents.service');

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);

    router.get('/calendar-system', auth, settingsController.getCalendarSystem);
    router.get('/', auth, checkPermission('settings_read'), settingsController.getSettings);
    router.get('/notification-events', auth, checkPermission('settings_read'), async (req, res) => {
        try {
            await seedDefaultRulesIfEmpty(req.prisma, req.ispId);
            const rows = await req.prisma.notificationEventRule.findMany({
                where: { ispId: Number(req.ispId) },
                orderBy: { id: 'asc' }
            });
            res.json({ success: true, data: rows || [] });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.post('/notification-events', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            const { name, eventKey, daysOffset = 0, sendSms = true, sendEmail = false, sendWhatsApp = false, smsTemplate = '', emailSubject = '', emailTemplate = '', whatsappTemplate = '', isActive = true } = req.body || {};
            if (!name || !eventKey) return res.status(400).json({ success: false, error: 'name and eventKey are required' });
            await req.prisma.notificationEventRule.create({
                data: {
                    ispId: Number(req.ispId),
                    name: String(name).trim(),
                    eventKey: String(eventKey).trim(),
                    daysOffset: Number(daysOffset) || 0,
                    sendSms: Boolean(sendSms),
                    sendEmail: Boolean(sendEmail),
                    sendWhatsApp: Boolean(sendWhatsApp),
                    smsTemplate,
                    emailSubject,
                    emailTemplate,
                    whatsappTemplate,
                    isActive: Boolean(isActive)
                }
            });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.put('/notification-events/:id', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            const id = Number(req.params.id);
            const { name, eventKey, daysOffset = 0, sendSms = true, sendEmail = false, sendWhatsApp = false, smsTemplate = '', emailSubject = '', emailTemplate = '', whatsappTemplate = '', isActive = true } = req.body || {};
            await req.prisma.notificationEventRule.updateMany({
                where: { id, ispId: Number(req.ispId) },
                data: {
                    name: String(name).trim(),
                    eventKey: String(eventKey).trim(),
                    daysOffset: Number(daysOffset) || 0,
                    sendSms: Boolean(sendSms),
                    sendEmail: Boolean(sendEmail),
                    sendWhatsApp: Boolean(sendWhatsApp),
                    smsTemplate,
                    emailSubject,
                    emailTemplate,
                    whatsappTemplate,
                    isActive: Boolean(isActive)
                }
            });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.delete('/notification-events/:id', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            await req.prisma.notificationEventRule.deleteMany({
                where: { id: Number(req.params.id), ispId: Number(req.ispId) }
            });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.post('/notification-events/run', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            const summary = await runScheduledNotificationEvents(req.prisma, req.ispId, { manual: true });
            res.json({ success: true, data: summary });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.get('/notification-events/logs', auth, checkPermission('settings_read'), async (req, res) => {
        try {
            const customerId = req.query.customerId ? Number(req.query.customerId) : undefined;
            const channel = req.query.channel ? String(req.query.channel).toUpperCase() : undefined;
            const logs = await req.prisma.customerNotificationLog.findMany({
                where: {
                    ispId: Number(req.ispId),
                    ...(customerId ? { customerId } : {}),
                    ...(channel ? { channel } : {})
                },
                orderBy: { id: 'desc' },
                take: 200
            });
            const custIds = [...new Set(logs.map((l) => l.customerId).filter(Boolean))];
            const customers = custIds.length
                ? await req.prisma.customer.findMany({
                      where: { id: { in: custIds } },
                      select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
                  })
                : [];
            const custMap = new Map(customers.map((c) => [c.id, c]));
            const data = logs.map((l) => {
                const c = custMap.get(l.customerId);
                return {
                    ...l,
                    customerUniqueId: c?.customerUniqueId || null,
                    firstName: c?.lead?.firstName || null,
                    lastName: c?.lead?.lastName || null
                };
            });
            res.json({ success: true, data });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.get('/radius-pools', auth, checkPermission('settings_read'), settingsController.listRadiusPools);
    router.post('/radius-pools', auth, checkPermission('settings_update'), settingsController.upsertRadiusPool);
    router.delete('/radius-pools/:value', auth, checkPermission('settings_update'), settingsController.deleteRadiusPool);
    router.post('/esewa/base64', auth, checkPermission('settings_update'), settingsController.generateEsewaBase64);
    router.get('/esewa/config', auth, checkPermission('settings_read'), settingsController.getEsewaConfiguration);
    router.put('/esewa/config', auth, checkPermission('settings_update'), settingsController.saveEsewaConfiguration);
    router.get('/khalti/config', auth, checkPermission('settings_read'), settingsController.getKhaltiConfiguration);
    router.put('/khalti/config', auth, checkPermission('settings_update'), settingsController.saveKhaltiConfiguration);
    router.get('/externalpayment/config', auth, checkPermission('settings_read'), settingsController.getExternalPaymentConfiguration);
    router.put('/externalpayment/config', auth, checkPermission('settings_update'), settingsController.saveExternalPaymentConfiguration);
    router.get('/whatsapp/status', auth, settingsController.getWhatsAppStatus);
    router.post('/whatsapp/send-custom', auth, settingsController.sendCustomWhatsAppMessage);
    router.get('/whatsapp', auth, checkPermission('settings_read'), settingsController.getWhatsAppSettings);
    router.post('/whatsapp', auth, checkPermission('settings_update'), settingsController.updateWhatsAppSettings);
    router.post('/whatsapp/qr/generate', auth, checkPermission('settings_update'), settingsController.generateWhatsAppQr);
    router.post('/whatsapp/qr/disconnect', auth, checkPermission('settings_update'), settingsController.disconnectWhatsAppQr);
    router.post('/whatsapp/qr/scan-simulate', auth, checkPermission('settings_update'), settingsController.simulateWhatsAppQrScan);
    router.get('/whatsapp/chats', auth, checkPermission('settings_read'), settingsController.listWhatsAppChats);
    router.get('/whatsapp/chats/:phone/messages', auth, checkPermission('settings_read'), settingsController.getWhatsAppChatMessages);
    router.post('/whatsapp/chats/:phone/messages', auth, checkPermission('settings_update'), settingsController.sendWhatsAppChatMessage);
    router.get('/whatsapp/automation', auth, checkPermission('settings_read'), settingsController.listWhatsAppAutomationRules);
    router.post('/whatsapp/automation', auth, checkPermission('settings_update'), settingsController.saveWhatsAppAutomationRule);
    router.delete('/whatsapp/automation/:id', auth, checkPermission('settings_update'), settingsController.deleteWhatsAppAutomationRule);
    router.get('/database-backup', auth, checkPermission('settings_read'), settingsController.getDatabaseBackupSettings);
    router.put('/database-backup', auth, checkPermission('settings_update'), settingsController.updateDatabaseBackupSettings);
    router.post('/database-backup/run', auth, checkPermission('settings_update'), settingsController.runDatabaseBackupNow);
    router.post('/', auth, checkPermission('settings_update'), settingsController.updateSetting);
    router.post('/batch', auth, checkPermission('settings_update'), settingsController.batchUpdateSettings);

    return router;
};

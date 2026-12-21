const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

function normalizeSmsResult(provider, result) {
    const text = [
        result?.response,
        result?.message,
        result?.status,
        result?.detail,
        result?.error,
        typeof result === 'string' ? result : ''
    ].filter(Boolean).join(' ').toLowerCase();

    const explicitFailure =
        result?.success === false ||
        result?.error ||
        result?.response_code === 400 ||
        result?.response_code === 401 ||
        result?.response_code === 403 ||
        result?.response_code === 422 ||
        result?.responseCode === 400 ||
        result?.responseCode === 401 ||
        result?.responseCode === 403 ||
        result?.responseCode === 422 ||
        /\b(fail|failed|invalid|error|unauthorized|insufficient|rejected|blocked)\b/i.test(text);

    const explicitSuccess =
        result?.success === true ||
        result?.status === true ||
        result?.status === 'success' ||
        result?.response_code === 200 ||
        result?.responseCode === 200 ||
        Number(result?.count || result?.sent || result?.total_sent || 0) > 0 ||
        /\b(sent|success|submitted|queued|accepted)\b/i.test(text);

    return {
        provider,
        success: Boolean(explicitSuccess && !explicitFailure),
        raw: result,
        response: result?.response || result?.message || result?.status || null,
        responseCode: result?.response_code || result?.responseCode || null,
        count: result?.count || result?.sent || result?.total_sent || null
    };
}

/**
 * SMS Helper for event-driven notifications
 */
const smsHelper = {
    /**
     * Send an automated SMS for a specific event
     */
    async sendEventSms(ispId, eventType, data) {
        try {
            console.log('[smsHelper] Preparing event SMS', {
                ispId,
                eventType,
                phone: data?.phoneNumber || data?.phone || data?.mobile || null
            });
            const prisma = require('../../prisma/client');
            if (eventType === 'ticket_creation') {
                const ticketRule = await prisma.notificationEventRule.findFirst({
                    where: { ispId: Number(ispId), eventKey: 'ticket_creation' },
                    select: { isActive: true, sendSms: true }
                }).catch(() => null);
                if (!ticketRule || !ticketRule.isActive || !ticketRule.sendSms) {
                    console.log('[smsHelper] ticket_creation SMS skipped (disabled in NotificationEventRule)', { ispId });
                    return;
                }
            }
            const { renderTemplate } = require('./templateHelper');
            const {
                resolveRecipientBranchId,
                resolveBranchSmsPolicyAndClient,
                renderSmsPlaceholders
            } = require('./branchSmsHelper');

            const recipientPhone = data?.phoneNumber || data?.phone || data?.mobile || null;
            const targetBranchId = await resolveRecipientBranchId(prisma, {
                ispId,
                branchId: data?.branchId || null,
                subBranchId: data?.subBranchId || null,
                customerId: data?.customerId || null,
                leadId: data?.leadId || null,
                customerUniqueId: data?.customerUniqueId || null,
                phone: recipientPhone
            });

            const branchSms = await resolveBranchSmsPolicyAndClient(prisma, {
                ispId,
                branchId: targetBranchId,
                eventKey: eventType
            });

            if (!branchSms.allowed) {
                console.log('[smsHelper] SMS skipped by branch SMS policy', {
                    ispId,
                    eventType,
                    targetBranchId,
                    reason: branchSms.reason
                });
                return;
            }

            // If branch uses ISP's SMS gateway, verify ISP SMS settings & service credentials
            let client = branchSms.client;
            let providerCode = branchSms.providerCode;
            let defaultService = null;

            if (!branchSms.useOwnGateway) {
                const serviceSettings = await prisma.iSPSettings.findMany({
                    where: { ispId, key: { in: ['enableSmsService', 'smsNotifications'] } }
                });
                const settingsObj = serviceSettings.reduce((acc, setting) => {
                    acc[setting.key] = setting.value;
                    return acc;
                }, {});
                if (settingsObj.enableSmsService !== 'true' || settingsObj.smsNotifications !== 'true') {
                    console.log('[smsHelper] SMS skipped because SMS service or SMS notifications are not explicitly enabled', {
                        ispId,
                        eventType,
                        enableSmsService: settingsObj.enableSmsService,
                        smsNotifications: settingsObj.smsNotifications
                    });
                    return;
                }

                const services = await prisma.iSPService.findMany({
                    where: {
                        ispId,
                        service: { code: { in: [SERVICE_CODES.AAKASHSMS, SERVICE_CODES.SPARROWSMS] } },
                        isActive: true,
                        isEnabled: true,
                        isDeleted: false
                    },
                    include: {
                        service: true,
                        credentials: { where: { isActive: true, isDeleted: false } }
                    }
                });

                if (!services || services.length === 0) {
                    console.log('[smsHelper] SMS skipped because no active SMS service is configured', { ispId, eventType });
                    return;
                }

                const configuredServices = services.filter(s => {
                    return s.credentials.some(c => c.key === 'auth_token' && c.value);
                });

                if (configuredServices.length === 0) {
                    console.log('[smsHelper] SMS skipped because no active SMS credentials were found', { ispId, eventType });
                    return;
                }

                if (branchSms.providerCode) {
                    defaultService = configuredServices.find(s => s.service.code === String(branchSms.providerCode).toUpperCase()) || null;
                }
                if (!defaultService) {
                    defaultService = configuredServices.find(s => {
                        const cfg = s.config && typeof s.config === 'object' ? s.config : {};
                        return cfg.isDefault === true;
                    });
                }
                if (!defaultService) {
                    defaultService = configuredServices.find(s => s.service.code === SERVICE_CODES.AAKASHSMS) || configuredServices[0];
                }
                providerCode = defaultService.service.code;
                client = await ServiceFactory.getClient(providerCode, ispId);
            } else {
                // Load ISP default service metadata only as fallback template source if branch didn't set a custom template
                defaultService = await prisma.iSPService.findFirst({
                    where: {
                        ispId,
                        service: { code: { in: [SERVICE_CODES.AAKASHSMS, SERVICE_CODES.SPARROWSMS] } },
                        isDeleted: false
                    }
                }).catch(() => null);
            }

            // 2. Resolve event template (Branch custom template -> ISP event config -> DB template)
            const config = defaultService?.config || {};
            const eventConfig = config.events?.[eventType];

            let templateText = '';
            if (branchSms.eventOverride?.template) {
                templateText = branchSms.eventOverride.template;
            } else {
                templateText = eventConfig?.template || '';
                const dbTemplate = await renderTemplate(ispId, 'SMS', eventType, data, { body: templateText }, prisma);
                templateText = dbTemplate.body || templateText;
                if (eventConfig && eventConfig.enabled === false && !branchSms.eventOverride) {
                    console.log('[smsHelper] SMS skipped because ISP event is disabled', { ispId, eventType });
                    return;
                }
            }

            if (!templateText) {
                console.log('[smsHelper] SMS skipped because event/template is empty', {
                    ispId,
                    eventType,
                    hasTemplate: false
                });
                return;
            }

            // 3. Prepare the message
            const message = renderSmsPlaceholders(templateText, data || {});

            // 4. Get recipient phone
            const phone = recipientPhone;
            if (!phone) {
                console.log('[smsHelper] SMS skipped because recipient phone is missing', { ispId, eventType });
                return;
            }

            // 5. Send
            console.log('[smsHelper] Sending SMS', {
                ispId,
                eventType,
                provider: providerCode,
                useOwnBranchGateway: Boolean(branchSms.useOwnGateway),
                phone,
                messageLength: message.length
            });
            const result = await client.sendSms(phone, message);
            const normalizedResult = normalizeSmsResult(providerCode, result);
            console.log('[smsHelper] SMS send result', {
                ispId,
                eventType,
                provider: providerCode,
                phone,
                success: normalizedResult.success,
                response: normalizedResult.response,
                responseCode: normalizedResult.responseCode,
                count: normalizedResult.count,
                raw: normalizedResult.raw
            });
            return normalizedResult;
        } catch (error) {
            console.error(`[smsHelper] Failed to send ${eventType} SMS:`, error.message);
        }
    }
};

module.exports = smsHelper;

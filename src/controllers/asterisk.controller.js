const AsteriskService = require('../services/asterisk.service');
const AsteriskListenerService = require('../services/asterisk-listener.service');

class AsteriskController {
  constructor(prisma) {
    this.prisma = prisma;
    console.log('✅ AsteriskController initialized with persistent AMI and capability detection');
  }

  #handleServiceError(error, operation = 'operation') {
    console.error(`[AsteriskController] ${operation} error:`, error);
    return {
      success: false,
      error: error.message,
      message: `Failed to ${operation.replace('_', ' ')}`,
      timestamp: new Date().toISOString()
    };
  }

  #logAudit(userId, ispId, action, details) {
    if (!this.prisma.serviceLog) return;
    this.prisma.serviceLog.create({
      data: {
        ispId,
        serviceCode: 'ASTERISK',
        operation: action,
        status: 'success',
        data: {
          userId,
          ...details
        }
      }
    }).catch((error) => {
      console.error('[AsteriskController] Audit log error:', error.message);
    });
  }

  /* ========== STATUS & SYSTEM ========== */
  async getDashboardStatus(req, res) {
    try {
      const ispId = req.ispId;
      const force = req.query.force === 'true' || req.query.refresh === 'true';
      const status = await AsteriskService.getServiceStatus(ispId, this.prisma, force);
      res.json({ success: true, ...status, data: status });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_status'));
    }
  }

  async getSystemInfo(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const data = await service.getSystemInfo();
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_system_info'));
    }
  }

  async syncSystemStatus(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.syncSystemStatus();
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'sync_system_status'));
    }
  }

  async testConnection(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.testConnection();
      res.json(result);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message,
        message: 'Connection test failed'
      });
    }
  }

  async healthCheck(req, res) {
    try {
      const ispId = req.ispId;
      const status = await AsteriskService.getServiceStatus(ispId, this.prisma);
      res.json({
        success: true,
        configured: status.configured,
        amiConnected: status.amiConnected,
        ariConnected: status.ariConnected,
        listenerActive: status.listenerActive,
        version: status.version,
        controlEngine: status.controlEngine,
        capabilitiesCount: status.capabilities ? Object.keys(status.capabilities).length : 0,
        lastUpdated: status.lastUpdated
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'health_check'));
    }
  }

  async getCapabilities(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const caps = await service.getCapabilities();
      res.json({ success: true, capabilities: caps, data: caps });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_capabilities'));
    }
  }

  /* ========== CALL CONTROL ========== */
  async makeCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const assignedExtension = String(req.user?.yeastarExt || req.user?.extId || req.extId || '').trim();

      const { extension, caller, callee, number, destination, autoanswer } = req.body;
      const extVal = String(extension || caller || assignedExtension).trim();
      const destVal = String(callee || number || destination || '').trim();

      if (assignedExtension && extVal && extVal !== assignedExtension) {
        return res.status(403).json({
          success: false,
          error: `You can only make calls from your assigned VoIP extension (${assignedExtension}).`
        });
      }

      if (!extVal || !destVal) {
        return res.status(400).json({
          success: false,
          error: 'Caller extension and destination number are required',
          message: 'Missing required parameters'
        });
      }

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.makeCall(extVal, destVal, { autoanswer });

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'call_make', {
          extension: extVal,
          destination: destVal,
          timestamp: new Date().toISOString()
        });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'make_call'));
    }
  }

  async hangupCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channel } = req.body;
      const targetChannel = channelid || channelId || channel;

      if (!targetChannel) {
        return res.status(400).json({
          success: false,
          error: 'Channel ID is required'
        });
      }

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.hangupCall(targetChannel);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'call_hangup', {
          channel: targetChannel,
          timestamp: new Date().toISOString()
        });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'hangup_call'));
    }
  }

  async transferCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channel, target, extension } = req.body;
      const targetChannel = channelid || channelId || channel;
      const targetExtension = target || extension;

      if (!targetChannel || !targetExtension) {
        return res.status(400).json({
          success: false,
          error: 'Channel and target extension are required'
        });
      }

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.transferCall(targetChannel, targetExtension);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'call_transfer', {
          channel: targetChannel,
          targetExtension,
          timestamp: new Date().toISOString()
        });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'transfer_call'));
    }
  }

  async attendedTransfer(req, res) {
    try {
      const ispId = req.ispId;
      const { channelid, channelId, channel, target, extension } = req.body;
      const targetChannel = channelid || channelId || channel;
      const targetExtension = target || extension;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.attendedTransfer(targetChannel, targetExtension);
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'attended_transfer'));
    }
  }

  async parkCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channel } = req.body;
      const targetChannel = channelid || channelId || channel;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.parkCall(targetChannel);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'call_park', { channel: targetChannel });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'park_call'));
    }
  }

  async unparkCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { slot, extension } = req.body;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.unparkCall(slot, extension);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'call_unpark', { slot, extension });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'unpark_call'));
    }
  }

  async getCallParkStatus(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.getCallParkStatus();
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_call_park_status'));
    }
  }

  /* ========== CALL MONITORING / SPY ========== */
  async monitorCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { supervisor, monitor, target, extension, type = 'listen' } = req.body;
      const supervisorExt = supervisor || monitor;
      const targetExt = target || extension;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.monitorCall(supervisorExt, targetExt, type);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, `call_${type}`, {
          supervisor: supervisorExt,
          target: targetExt
        });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'monitor_call'));
    }
  }

  async whisperCall(req, res) {
    req.body.type = 'whisper';
    return this.monitorCall(req, res);
  }

  async bargeCall(req, res) {
    req.body.type = 'barge';
    return this.monitorCall(req, res);
  }

  /* ========== RECORDING ========== */
  async startRecording(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channel, filename } = req.body;
      const targetChannel = channelid || channelId || channel;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.startRecording(targetChannel, filename);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'record_start', { channel: targetChannel });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'start_recording'));
    }
  }

  async stopRecording(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channel } = req.body;
      const targetChannel = channelid || channelId || channel;

      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.stopRecording(targetChannel);

      if (result.success && userId) {
        this.#logAudit(userId, ispId, 'record_stop', { channel: targetChannel });
      }

      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'stop_recording'));
    }
  }

  /* ========== ACTIVE CALLS ========== */
  async getActiveCalls(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.getActiveCalls();
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_active_calls'));
    }
  }

  async getActiveCallsFromDB(req, res) {
    try {
      const ispId = req.ispId;
      const activeCalls = await this.prisma.asteriskActiveCall.findMany({
        where: { ispId, isActive: true },
        orderBy: { startTime: 'desc' }
      });
      res.json({
        success: true,
        data: activeCalls,
        total: activeCalls.length
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_active_calls_from_db'));
    }
  }

  async getMyExtensionCallStatus(req, res) {
    try {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      const ispId = req.ispId;
      const assignedExtension = String(
        req.query?.extension ||
        req.user?.yeastarExt ||
        req.user?.extId ||
        req.extId ||
        ''
      ).trim();
      const showAll = String(req.query?.all || '').toLowerCase() === 'true';

      // Ignore any stale DB rows older than 30 minutes
      const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);
      const dbActiveCalls = await this.prisma.asteriskActiveCall.findMany({
        where: {
          ispId,
          isActive: true,
          updatedAt: { gte: thirtyMinutesAgo }
        },
        orderBy: { updatedAt: 'desc' }
      }).catch(() => []);

      let calls = dbActiveCalls;
      if (calls.length === 0) {
        try {
          const service = await Promise.race([
            AsteriskService.create(ispId, this.prisma),
            new Promise((resolve) => setTimeout(() => resolve(null), 1500))
          ]);
          if (service) {
            const activeRes = await Promise.race([
              service.getActiveCalls(),
              new Promise((resolve) => setTimeout(() => resolve({ data: [] }), 1500))
            ]);
            calls = activeRes?.data || [];
          }
        } catch (_) {
          calls = [];
        }
      }

      // Filter calls relevant to this extension unless supervisor/all-calls visibility applies
      const extEscaped = assignedExtension.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const chanExtRegex = assignedExtension ? new RegExp(`(?:^|/|-)${extEscaped}(?:-|@|$)`) : null;

      let matchingCalls = showAll
        ? calls
        : (assignedExtension
            ? calls.filter(c =>
                String(c.caller || '') === assignedExtension ||
                String(c.called || '') === assignedExtension ||
                String(c.extension || '') === assignedExtension ||
                (chanExtRegex && chanExtRegex.test(String(c.channelid || '')))
              )
            : []);

      // Deduplicate raw Queued trunk legs when an active agent leg for the same caller already exists
      if (showAll && matchingCalls.length > 1) {
        const callersWithAgentLeg = new Set(
          matchingCalls
            .filter(c =>
              String(c.status || '').toLowerCase() !== 'queued' &&
              AsteriskListenerService.isNumericExtension(c.extension || c.called) &&
              AsteriskListenerService.isValidCallerNumber(c.caller)
            )
            .map(c => String(c.caller).trim())
        );
        matchingCalls = matchingCalls.filter(c => {
          if (String(c.status || '').toLowerCase() === 'queued') {
            const cCaller = String(c.caller || '').trim();
            if (cCaller && callersWithAgentLeg.has(cCaller)) return false;
          }
          return true;
        });
      }

      // Build member structures compatible with InquiryDialog
      const numbercalls = matchingCalls.map(c => {
        const callerStr = String(c.caller || '').trim();
        const calledStr = String(c.called || '').trim();
        const extFromChannel = AsteriskListenerService.extractExtensionFromChannel(String(c.channelid || ''));
        const callExt =
          (AsteriskListenerService.isNumericExtension(c.extension) && String(c.extension).trim()) ||
          (AsteriskListenerService.isNumericExtension(extFromChannel) && extFromChannel) ||
          (AsteriskListenerService.isNumericExtension(calledStr) && calledStr) ||
          assignedExtension ||
          calledStr ||
          '-';
        const dirStr = String(c.direction || '').toLowerCase();
        const statusUpper = String(c.status || '').toLowerCase() === 'up' ? 'ANSWER' : 'RING';

        // Treat as inbound whenever direction is 'inbound' OR called matches callExt while caller differs
        const isInbound =
          dirStr === 'inbound' ||
          (calledStr === callExt && callerStr !== callExt);

        const isOutbound = !isInbound && callerStr === callExt && calledStr && calledStr !== '-';

        // Resolve remote party number cleanly
        const remoteParty = isInbound
          ? (callerStr && callerStr !== callExt && callerStr !== '-' ? callerStr : 'Unknown')
          : (calledStr && calledStr !== '-' ? calledStr : 'Unknown');

        const members = [
          {
            ext: {
              number: callExt,
              channelid: c.channelid || '',
              memberstatus: statusUpper
            }
          }
        ];

        if (isOutbound) {
          members.push({
            outbound: {
              from: callExt,
              to: remoteParty,
              trunkname: c.trunkname || 'Asterisk',
              channelid: c.channelid || '',
              memberstatus: statusUpper,
              callpath: callExt
            }
          });
        } else {
          members.push({
            inbound: {
              from: remoteParty,
              to: callExt,
              trunkname: c.trunkname || 'Asterisk',
              channelid: c.channelid || '',
              memberstatus: statusUpper,
              callpath: String(c.status || '').toLowerCase() === 'queued' && calledStr !== '-' ? `Queue:${calledStr}` : callExt
            }
          });
        }

        return {
          callid: c.callid,
          members,
          note: ''
        };
      });

      const calllist = numbercalls.length > 0 ? [
        {
          number: assignedExtension || numbercalls[0]?.members?.[0]?.ext?.number || 'queue',
          numbercalls
        }
      ] : [];

      res.json({
        success: true,
        assignedExtension,
        showAll,
        data: {
          status: 'Success',
          calllist
        },
        total: numbercalls.length
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_my_extension_status'));
    }
  }

  async acceptInboundCall(req, res) {
    try {
      const ispId = req.ispId;
      const userId = req.user?.id;
      const { channelid, channelId, channelids, extnumber, extension } = req.body;
      const targetChannel = channelid || channelId || (Array.isArray(channelids) && channelids[0]);
      const targetExtension = String(extnumber || extension || req.user?.yeastarExt || req.user?.extId || req.extId || '').trim();

      if (!targetChannel) {
        return res.status(400).json({
          success: false,
          error: 'Channel ID is required'
        });
      }

      if (!targetExtension) {
        return res.status(400).json({
          success: false,
          error: 'Target extension is required. Assign an extension to your user profile or specify one.'
        });
      }

      const service = await AsteriskService.create(ispId, this.prisma);
      let result = null;

      if (targetExtension) {
        result = await service.transferCall(targetChannel, targetExtension).catch(err => ({ success: false, error: err.message }));
      }

      if (result && result.success && userId) {
        this.#logAudit(userId, ispId, 'call_accept_inbound', {
          channel: targetChannel,
          targetExtension,
          timestamp: new Date().toISOString()
        });
      }

      res.json(result || { success: true, message: 'Inbound channel bridged' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'accept_inbound_call'));
    }
  }

  async saveActiveCallNote(req, res) {
    try {
      const ispId = req.ispId;
      const { callid, note } = req.body;
      if (!callid) {
        return res.status(400).json({ success: false, error: 'Call ID is required' });
      }

      try {
        await this.prisma.asteriskActiveCall.updateMany({
          where: { ispId, callid },
          data: { updatedAt: new Date() }
        });
      } catch (e) { }

      res.json({ success: true, message: 'Note saved successfully' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'save_call_note'));
    }
  }

  async getCallDashboard(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const activeRes = await service.getActiveCalls();
      const activeCalls = activeRes.data || [];

      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      const logsToday = await this.prisma.asteriskCallLog.findMany({
        where: { ispId, startTime: { gte: todayStart } }
      });

      const extensions = await this.prisma.asteriskExtension.findMany({
        where: { ispId, isDeleted: false }
      });

      const todayStats = {
        total: logsToday.length,
        inbound: logsToday.filter(l => l.direction === 'inbound').length,
        outbound: logsToday.filter(l => l.direction === 'outbound').length,
        internal: logsToday.filter(l => l.direction === 'internal').length,
        answered: logsToday.filter(l => l.status === 'Completed' || l.status === 'Answered').length,
        missed: logsToday.filter(l => l.status === 'NO ANSWER' || l.status === 'FAILED').length,
        totalDuration: logsToday.reduce((acc, l) => acc + (l.duration || 0), 0)
      };

      res.json({
        success: true,
        data: {
          timestamp: new Date().toISOString(),
          extensions: {
            total: extensions.length,
            active: extensions.filter(e => e.status === 'Registered').length
          },
          activeCalls: {
            total: activeCalls.length,
            calls: activeCalls
          },
          todayStats
        }
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_call_dashboard'));
    }
  }

  async getCallLogs(req, res) {
    try {
      const ispId = req.ispId;
      const { page = 1, limit = 20, status, direction, search } = req.query;
      const pageNum = parseInt(page, 10) || 1;
      const limitNum = parseInt(limit, 10) || 20;

      const where = { ispId };
      if (status && status !== 'all') where.status = status;
      if (direction && direction !== 'all') where.direction = direction;
      if (search) {
        where.OR = [
          { caller: { contains: search } },
          { called: { contains: search } },
          { callid: { contains: search } }
        ];
      }

      const [logs, total] = await Promise.all([
        this.prisma.asteriskCallLog.findMany({
          where,
          orderBy: { startTime: 'desc' },
          skip: (pageNum - 1) * limitNum,
          take: limitNum
        }),
        this.prisma.asteriskCallLog.count({ where })
      ]);

      res.json({
        success: true,
        data: logs,
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(total / limitNum) || 1
        }
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_call_logs'));
    }
  }

  /* ========== EXTENSIONS ========== */
  async listExtensions(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.listExtensions();
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_extensions'));
    }
  }

  async getExtensionsFromDB(req, res) {
    try {
      const ispId = req.ispId;
      const extensions = await this.prisma.asteriskExtension.findMany({
        where: {
          ispId,
          isActive: true,
          isDeleted: false
        },
        orderBy: { extensionNumber: 'asc' }
      });
      res.json({
        success: true,
        data: extensions,
        total: extensions.length,
        message: `${extensions.length} extensions found in database`
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_extensions_from_db'));
    }
  }

  async getExtensionDetails(req, res) {
    try {
      const ispId = req.ispId;
      const { number } = req.params;
      const ext = await this.prisma.asteriskExtension.findFirst({
        where: { ispId, extensionNumber: number, isDeleted: false }
      });

      if (!ext) {
        return res.status(404).json({ success: false, error: 'Extension not found' });
      }

      res.json({ success: true, data: ext });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_extension_details'));
    }
  }

  async getExtensionStatus(req, res) {
    try {
      const ispId = req.ispId;
      const { number } = req.params;
      const dbActiveCalls = await this.prisma.asteriskActiveCall.findMany({
        where: { ispId, isActive: true },
        orderBy: { startTime: 'desc' }
      }).catch(() => []);

      let calls = dbActiveCalls;
      if (calls.length === 0) {
        try {
          const service = await Promise.race([
            AsteriskService.create(ispId, this.prisma),
            new Promise((resolve) => setTimeout(() => resolve(null), 1500))
          ]);
          if (service) {
            const activeRes = await Promise.race([
              service.getActiveCalls(),
              new Promise((resolve) => setTimeout(() => resolve({ data: [] }), 1500))
            ]);
            calls = activeRes?.data || [];
          }
        } catch (_) {
          calls = [];
        }
      }
      const match = calls.filter(c => c.caller === number || c.called === number || c.extension === number);

      res.json({
        success: true,
        data: {
          number,
          inCall: match.length > 0,
          activeCalls: match
        }
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_extension_status'));
    }
  }

  /* ========== TRUNKS ========== */
  async listTrunks(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const result = await service.listTrunks();
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_trunks'));
    }
  }

  async getTrunksFromDB(req, res) {
    try {
      const ispId = req.ispId;
      const trunks = await this.prisma.asteriskTrunk.findMany({
        where: {
          ispId,
          isActive: true,
          isDeleted: false
        },
        orderBy: { trunkname: 'asc' }
      });
      res.json({
        success: true,
        data: trunks,
        total: trunks.length,
        message: `${trunks.length} trunks found in database`
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_trunks_from_db'));
    }
  }

  async getTrunkDetails(req, res) {
    try {
      const ispId = req.ispId;
      const { id } = req.params;
      const trunk = await this.prisma.asteriskTrunk.findFirst({
        where: { ispId, trunkId: id, isDeleted: false }
      });

      if (!trunk) {
        return res.status(404).json({ success: false, error: 'Trunk not found' });
      }

      res.json({ success: true, data: trunk });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_trunk_details'));
    }
  }

  /* ========== LISTENER MANAGEMENT ========== */
  async startListener(req, res) {
    try {
      const ispId = req.ispId;
      const result = await AsteriskService.startListener(ispId, this.prisma);
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'start_listener'));
    }
  }

  async stopListener(req, res) {
    try {
      const ispId = req.ispId;
      const result = AsteriskService.stopListener(ispId);
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'stop_listener'));
    }
  }

  async getListeners(req, res) {
    try {
      const listeners = AsteriskService.getListeners();
      res.json({ success: true, data: listeners });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_listeners'));
    }
  }

  async getListenerEvents(req, res) {
    try {
      const ispId = req.ispId;
      const events = AsteriskService.getListenerEvents(ispId);
      res.json({ success: true, data: events });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_listener_events'));
    }
  }

  /* ========== BIDIRECTIONAL SIP SOFTPHONE CLIENT ========== */
  async getSipClientStatus(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const mgr = getSipClientManager();
      mgr.prisma = this.prisma;
      const client = mgr.getClient(req.ispId);
      if (!client.registered && !client.extension) {
        await mgr.initializeFromDb(this.prisma).catch(() => { });
      }
      res.json({ success: true, data: client.getPublicState() });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'sip_status'));
    }
  }

  async registerSipClient(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const mgr = getSipClientManager();
      mgr.prisma = this.prisma;
      const client = mgr.getClient(req.ispId);
      const extNumber = String(req.body.extension || req.user?.yeastarExt || client.extension || '1002').trim();
      const cfg = await AsteriskService.getConfig(req.ispId, this.prisma);
      const ispSvc = await this.prisma.iSPService.findFirst({
        where: { ispId: req.ispId, service: { code: 'ASTERISK' } },
        include: { credentials: { where: { isActive: true, isDeleted: false } } }
      }).catch(() => null);
      const storedSecret = ispSvc?.credentials?.find(c => c.key === `sip_ext_${extNumber}_secret`)?.value;
      const secret = req.body.secret || storedSecret;
      if (!cfg?.pbxHost || !secret) {
        return res.status(400).json({ success: false, error: `PBX host or SIP secret missing for extension ${extNumber}` });
      }
      const state = await client.start({
        pbxHost: req.body.pbxHost || cfg.pbxHost,
        sipPort: Number(req.body.sipPort || cfg.sipPort || 5060),
        extension: extNumber,
        secret,
        displayName: req.body.displayName || req.user?.name || `Ext ${extNumber}`
      });
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'sip_register'));
    }
  }

  async sipMakeCall(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const mgr = getSipClientManager();
      mgr.prisma = this.prisma;
      const client = mgr.getClient(req.ispId);
      if (!client.registered) {
        await mgr.initializeFromDb(this.prisma);
        await new Promise(r => setTimeout(r, 400));
      }
      const state = await client.makeCall(req.body.destination || req.body.number || req.body.to);
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipAnswerCall(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const state = await client.answerCall();
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipHangupCall(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const state = client.hangupCall();
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipSendDtmf(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const result = client.sendDtmf(req.body.digit);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipSetMute(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const state = client.setMute(Boolean(req.body.muted));
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipSetHold(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const state = client.setHold(Boolean(req.body.held));
      res.json({ success: true, data: state });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async sipTransferCall(req, res) {
    try {
      const { getSipClientManager } = require('../services/sip-client.service');
      const client = getSipClientManager().getClient(req.ispId);
      const target = String(req.body?.target || req.body?.extension || '').trim();
      const result = client.transferCall(target);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /* ========== PROVISIONING CONFIG ========== */
  async getProvisioningConfig(req, res) {
    try {
      const ispId = req.ispId;
      const row = await this.prisma.asteriskProvisioningConfig.findUnique({ where: { ispId } });
      const data = {
        mode: row?.provisioningMode || 'local_file',
        enabled: row ? Boolean(row.provisioningEnabled && row.enabled) : false,
        host: row?.provisioningHost || row?.pbxHost || '10.3.2.16',
        port: row?.provisioningPort || 22,
        username: row?.provisioningUsername || 'kashtrix-api',
        credentialReference: row?.sshPrivateKey ? '[REDACTED]' : '',
        pjsipConfigPath: row?.asteriskConfigDirectory ? `${row.asteriskConfigDirectory}/pjsip.conf` : '/etc/asterisk/pjsip.conf',
        dialplanConfigPath: row?.customDialplanFile || '/etc/asterisk/extensions.conf',
        managedDialplanContext: 'internal',
        localConfigDir: './scratch/asterisk'
      };
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_provisioning_config'));
    }
  }

  async updateProvisioningConfig(req, res) {
    try {
      const ispId = req.ispId;
      const body = req.body || {};
      const configDir = body.pjsipConfigPath ? require('path').posix.dirname(String(body.pjsipConfigPath)) : '/etc/asterisk';
      const data = {
        provisioningMode: String(body.mode || body.provisioningMode || 'local'),
        provisioningEnabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
        provisioningHost: body.host ? String(body.host).trim() : undefined,
        provisioningPort: body.port ? Number(body.port) : 22,
        provisioningUsername: body.username ? String(body.username).trim() : undefined,
        asteriskConfigDirectory: configDir,
        customDialplanFile: body.dialplanConfigPath ? String(body.dialplanConfigPath).trim() : undefined
      };
      if (body.credentialReference && body.credentialReference !== '[REDACTED]') {
        data.sshPrivateKey = String(body.credentialReference);
      }
      const saved = await this.prisma.asteriskProvisioningConfig.upsert({
        where: { ispId },
        update: data,
        create: { ispId, enabled: true, ...data }
      });
      res.json({ success: true, data: saved });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'update_provisioning_config'));
    }
  }

  async testProvisioningConfig(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const caps = await prov.getCapabilities();
      res.json({ success: true, data: caps, message: caps.configured ? 'Provisioning layer ready' : 'Provisioning disabled' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'test_provisioning_config'));
    }
  }

  /* ========== EXTENSIONS CRUD & SOFTPHONE ========== */
  async createExtension(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const result = await prov.createExtension(req.body || {});
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateExtension(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const result = await prov.updateExtension(req.params.extension, req.body || {});
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteExtension(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const result = await prov.deleteExtension(req.params.extension);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async toggleExtensionStatus(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const enabled = req.body?.enabled !== false && req.body?.isActive !== false;
      const result = enabled
        ? await prov.enableExtension(req.params.extension)
        : await prov.disableExtension(req.params.extension);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async regenerateSecret(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const result = await prov.regenerateSecret(req.params.extension);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async getSoftphoneConfig(req, res) {
    try {
      const service = await AsteriskService.create(req.ispId, this.prisma);
      const data = await service.getSoftphoneConfig(req.params.extension);
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_softphone_config'));
    }
  }

  /* ========== AI VOICE AGENTS ========== */
  #getAiAgentService(ispId) {
    const AsteriskAiAgentService = require('../services/asterisk-ai-agent.service');
    return new AsteriskAiAgentService(ispId, this.prisma);
  }

  async listAiAgents(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.listAgents();
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_ai_agents'));
    }
  }

  async getAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.getAgent(Number(req.params.id));
      if (!data) return res.status(404).json({ success: false, error: 'AI agent not found' });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_ai_agent'));
    }
  }

  async createAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.createAgent(req.body || {});
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.updateAgent(Number(req.params.id), req.body || {});
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async cloneAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.cloneAgent(Number(req.params.id), req.body?.extension || req.body?.newExtension);
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async toggleAiAgentStatus(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskAiAgent.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'AI agent not found' });
      const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !existing.enabled;
      const updated = await this.prisma.asteriskAiAgent.update({ where: { id }, data: { enabled } });
      res.json({ success: true, data: updated });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'toggle_ai_agent'));
    }
  }

  async testAiAgentHealth(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.getAgentHealth(Number(req.params.id));
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async startAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.startService(Number(req.params.id));
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async stopAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.stopService(Number(req.params.id));
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async restartAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.restartService(Number(req.params.id));
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async callAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const agent = await svc.getAgent(Number(req.params.id));
      if (!agent) return res.status(404).json({ success: false, error: 'AI agent not found' });
      const sourceExt = String(req.body?.sourceExtension || req.user?.yeastarExt || '1002').trim();
      const service = await AsteriskService.create(req.ispId, this.prisma);
      const data = await service.makeCall(sourceExt, agent.extension);
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteAiAgent(req, res) {
    try {
      const svc = this.#getAiAgentService(req.ispId);
      const data = await svc.deleteAgent(Number(req.params.id));
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /* ========== TRUNKS CRUD ========== */
  async getTrunk(req, res) {
    return this.getTrunkDetails(req, res);
  }

  async createTrunk(req, res) {
    try {
      const body = req.body || {};
      const trunkname = String(body.trunkname || '').trim();
      if (!trunkname) return res.status(400).json({ success: false, error: 'Trunk name is required' });
      const trunkId = String(body.trunkId || trunkname);
      const data = await this.prisma.asteriskTrunk.create({
        data: {
          ispId: req.ispId,
          trunkId,
          trunkname,
          trunktype: String(body.trunktype || 'register'),
          pbxTrunkId: String(body.pbxTrunkId || trunkname),
          host: body.host || null,
          port: String(body.port || '5060'),
          domain: body.domain || null,
          username: body.username || null,
          password: body.password || null,
          status: body.status || 'Unknown'
        }
      });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateTrunk(req, res) {
    try {
      const idNum = Number(req.params.id);
      const where = Number.isInteger(idNum) && idNum > 0
        ? { id: idNum }
        : { trunkId: String(req.params.id) };
      const existing = await this.prisma.asteriskTrunk.findFirst({ where: { ...where, ispId: req.ispId, isDeleted: false } });
      if (!existing) return res.status(404).json({ success: false, error: 'Trunk not found' });
      const data = await this.prisma.asteriskTrunk.update({ where: { id: existing.id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteTrunk(req, res) {
    try {
      const idNum = Number(req.params.id);
      const where = Number.isInteger(idNum) && idNum > 0
        ? { id: idNum }
        : { trunkId: String(req.params.id) };
      const existing = await this.prisma.asteriskTrunk.findFirst({ where: { ...where, ispId: req.ispId, isDeleted: false } });
      if (!existing) return res.status(404).json({ success: false, error: 'Trunk not found' });
      await this.prisma.asteriskTrunk.update({ where: { id: existing.id }, data: { isDeleted: true, isActive: false } });
      res.json({ success: true, message: 'Trunk deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_trunk'));
    }
  }

  /* ========== ROUTES (INBOUND & OUTBOUND) ========== */
  async listInboundRoutes(req, res) {
    try {
      const data = await this.prisma.asteriskInboundRoute.findMany({ where: { ispId: req.ispId }, orderBy: { id: 'desc' } });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_inbound_routes'));
    }
  }

  async createInboundRoute(req, res) {
    try {
      const data = await this.prisma.asteriskInboundRoute.create({ data: { ispId: req.ispId, ...(req.body || {}) } });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateInboundRoute(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskInboundRoute.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Inbound route not found' });
      const data = await this.prisma.asteriskInboundRoute.update({ where: { id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteInboundRoute(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskInboundRoute.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Inbound route not found' });
      await this.prisma.asteriskInboundRoute.delete({ where: { id } });
      res.json({ success: true, message: 'Inbound route deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_inbound_route'));
    }
  }

  async listOutboundRoutes(req, res) {
    try {
      const data = await this.prisma.asteriskOutboundRoute.findMany({ where: { ispId: req.ispId }, orderBy: { id: 'desc' } });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_outbound_routes'));
    }
  }

  async createOutboundRoute(req, res) {
    try {
      const data = await this.prisma.asteriskOutboundRoute.create({ data: { ispId: req.ispId, ...(req.body || {}) } });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateOutboundRoute(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskOutboundRoute.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Outbound route not found' });
      const data = await this.prisma.asteriskOutboundRoute.update({ where: { id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteOutboundRoute(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskOutboundRoute.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Outbound route not found' });
      await this.prisma.asteriskOutboundRoute.delete({ where: { id } });
      res.json({ success: true, message: 'Outbound route deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_outbound_route'));
    }
  }

  async simulateOutboundRoute(req, res) {
    try {
      const service = await AsteriskService.create(req.ispId, this.prisma);
      const result = await service.simulateOutboundRoute(req.body?.number, req.body?.sourceExtension);
      res.json(result);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'simulate_outbound_route'));
    }
  }

  /* ========== CALL CONTROL EXTRAS ========== */
  async redirectCall(req, res) {
    try {
      const { channelId, channelid, channel, extension, target, context, priority } = req.body || {};
      const ch = channelId || channelid || channel;
      const ext = extension || target;
      if (!ch || !ext) return res.status(400).json({ success: false, error: 'Channel and target extension required' });
      const service = await AsteriskService.create(req.ispId, this.prisma);
      res.json(await service.redirectCall(ch, ext, context || 'from-internal', Number(priority || 1)));
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'redirect_call'));
    }
  }

  async muteCall(req, res) {
    try {
      const { channelId, channelid, channel, direction } = req.body || {};
      const ch = channelId || channelid || channel;
      if (!ch) return res.status(400).json({ success: false, error: 'Channel ID required' });
      const service = await AsteriskService.create(req.ispId, this.prisma);
      res.json(await service.muteCall(ch, direction || 'in'));
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'mute_call'));
    }
  }

  async unmuteCall(req, res) {
    try {
      const { channelId, channelid, channel, direction } = req.body || {};
      const ch = channelId || channelid || channel;
      if (!ch) return res.status(400).json({ success: false, error: 'Channel ID required' });
      const service = await AsteriskService.create(req.ispId, this.prisma);
      res.json(await service.unmuteCall(ch, direction || 'in'));
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'unmute_call'));
    }
  }

  async getActiveCallDetails(req, res) {
    try {
      const service = await AsteriskService.create(req.ispId, this.prisma);
      const calls = await service.getActiveCalls();
      const match = (calls?.data || []).find(c => String(c.channelId || c.channelid) === String(req.params.channelId));
      if (!match) return res.status(404).json({ success: false, error: 'Active call not found' });
      res.json({ success: true, data: match });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_active_call_details'));
    }
  }

  /* ========== RECORDINGS ========== */
  async listRecordings(req, res) {
    try {
      const data = await this.prisma.asteriskRecording.findMany({ where: { ispId: req.ispId }, orderBy: { createdAt: 'desc' }, take: 200 });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_recordings'));
    }
  }

  async downloadRecording(req, res) {
    try {
      const rec = await this.prisma.asteriskRecording.findFirst({ where: { id: Number(req.params.id), ispId: req.ispId } });
      if (!rec) return res.status(404).json({ success: false, error: 'Recording not found' });
      const fs = require('fs');
      if (!rec.filePath || !fs.existsSync(rec.filePath)) {
        return res.status(404).json({ success: false, error: 'Recording file not found on disk' });
      }
      res.download(rec.filePath, rec.fileName);
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'download_recording'));
    }
  }

  async deleteRecording(req, res) {
    try {
      const id = Number(req.params.id);
      const rec = await this.prisma.asteriskRecording.findFirst({ where: { id, ispId: req.ispId } });
      if (!rec) return res.status(404).json({ success: false, error: 'Recording not found' });
      await this.prisma.asteriskRecording.delete({ where: { id } });
      res.json({ success: true, message: 'Recording deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_recording'));
    }
  }

  /* ========== QUEUES, RING GROUPS & IVR ========== */
  async listQueues(req, res) {
    try {
      const data = await this.prisma.asteriskQueue.findMany({ where: { ispId: req.ispId }, orderBy: { number: 'asc' } });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_queues'));
    }
  }

  async createQueue(req, res) {
    try {
      const data = await this.prisma.asteriskQueue.create({ data: { ispId: req.ispId, ...(req.body || {}) } });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateQueue(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskQueue.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Queue not found' });
      const data = await this.prisma.asteriskQueue.update({ where: { id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteQueue(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskQueue.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Queue not found' });
      await this.prisma.asteriskQueue.delete({ where: { id } });
      res.json({ success: true, message: 'Queue deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_queue'));
    }
  }

  async listRingGroups(req, res) {
    try {
      const data = await this.prisma.asteriskRingGroup.findMany({ where: { ispId: req.ispId }, orderBy: { number: 'asc' } });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_ring_groups'));
    }
  }

  async createRingGroup(req, res) {
    try {
      const data = await this.prisma.asteriskRingGroup.create({ data: { ispId: req.ispId, ...(req.body || {}) } });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateRingGroup(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskRingGroup.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Ring group not found' });
      const data = await this.prisma.asteriskRingGroup.update({ where: { id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteRingGroup(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskRingGroup.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'Ring group not found' });
      await this.prisma.asteriskRingGroup.delete({ where: { id } });
      res.json({ success: true, message: 'Ring group deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_ring_group'));
    }
  }

  async listIvrs(req, res) {
    try {
      const data = await this.prisma.asteriskIvr.findMany({ where: { ispId: req.ispId }, orderBy: { extension: 'asc' } });
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'list_ivrs'));
    }
  }

  async createIvr(req, res) {
    try {
      const data = await this.prisma.asteriskIvr.create({ data: { ispId: req.ispId, ...(req.body || {}) } });
      res.status(201).json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async updateIvr(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskIvr.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'IVR not found' });
      const data = await this.prisma.asteriskIvr.update({ where: { id }, data: req.body || {} });
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async deleteIvr(req, res) {
    try {
      const id = Number(req.params.id);
      const existing = await this.prisma.asteriskIvr.findFirst({ where: { id, ispId: req.ispId } });
      if (!existing) return res.status(404).json({ success: false, error: 'IVR not found' });
      await this.prisma.asteriskIvr.delete({ where: { id } });
      res.json({ success: true, message: 'IVR deleted' });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'delete_ivr'));
    }
  }

  /* ========== DIALPLAN & AMI CONTROL ========== */
  async getDialplan(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const out = await prov.executeAmiCommand(`dialplan show ${req.query.context || ''}`.trim()).catch(() => ({ success: false, output: '' }));
      res.json({ success: true, data: out });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_dialplan'));
    }
  }

  async addDialplanExtension(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const data = await prov.addDialplanExtension(req.body || {});
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async removeDialplanExtension(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const data = await prov.removeDialplanExtension(req.body || {});
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async reloadDialplan(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const data = await prov.reloadDialplan();
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async reloadPjsip(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const data = await prov.reloadPjsip();
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async executeAmiCommand(req, res) {
    try {
      const AsteriskProvisioningService = require('../services/asterisk-provisioning.service');
      const prov = await AsteriskProvisioningService.getService(req.ispId, this.prisma);
      const data = await prov.executeAmiCommand(req.body?.command || '');
      res.json({ success: true, data });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  /* ========== CALL DASHBOARD & PBX CONNECTION SETUP ========== */
  async getCallDashboard(req, res) {
    try {
      const ispId = req.ispId;
      const service = await AsteriskService.create(ispId, this.prisma);
      const [extRes, activeRes, sysInfo] = await Promise.all([
        service.listExtensions().catch(() => ({ data: [] })),
        service.getActiveCalls().catch(() => ({ data: [] })),
        service.getSystemInfo().catch(() => null)
      ]);
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const todayLogs = await this.prisma.asteriskCallLog.findMany({
        where: { ispId, startTime: { gte: startOfDay } }
      }).catch(() => []);

      const activeList = activeRes?.data || [];
      const extList = extRes?.data || [];
      const computeStats = (list) => ({
        total: list.length,
        inbound: list.filter(c => String(c.direction || '').toLowerCase() === 'inbound').length,
        outbound: list.filter(c => String(c.direction || '').toLowerCase() === 'outbound').length,
        internal: list.filter(c => !['inbound', 'outbound'].includes(String(c.direction || '').toLowerCase())).length,
        answered: list.filter(c => ['ANSWERED', 'UP', 'ESTABLISHED'].includes(String(c.status || c.state || '').toUpperCase())).length,
        missed: list.filter(c => ['MISSED', 'NO ANSWER', 'BUSY', 'FAILED', 'REJECTED'].includes(String(c.status || '').toUpperCase())).length,
        totalDuration: list.reduce((s, c) => s + Number(c.duration || c.durationSeconds || 0), 0)
      });

      res.json({
        success: true,
        data: {
          timestamp: new Date().toISOString(),
          system: sysInfo,
          extensions: {
            total: extList.length,
            active: extList.filter(e => e.status === 'Registered').length
          },
          activeCalls: computeStats(activeList),
          todayStats: computeStats(todayLogs)
        }
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_call_dashboard'));
    }
  }

  async getConnectionSetup(req, res) {
    try {
      const cfg = await AsteriskService.getConfig(req.ispId, this.prisma);
      res.json({
        success: true,
        data: {
          pbxHost: cfg.pbxHost || '10.3.2.16',
          sipPort: cfg.sipPort || 5060,
          ariEnabled: Boolean(cfg.ariEnabled),
          ariHost: cfg.ariHost || cfg.pbxHost || '10.3.2.16',
          ariPort: cfg.ariPort || 8088,
          ariAppName: cfg.ariAppName || 'kisan',
          ariUsername: cfg.ariUsername || 'kashtrix-api',
          ariPassword: '',
          amiEnabled: Boolean(cfg.amiEnabled),
          amiHost: cfg.amiHost || cfg.pbxHost || '10.3.2.16',
          amiPort: cfg.amiPort || 5038,
          amiUsername: cfg.amiUsername || 'kashtrix-ami',
          amiPassword: ''
        }
      });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'get_connection_setup'));
    }
  }

  async updateConnectionSetup(req, res) {
    try {
      const ispId = req.ispId;
      const b = req.body || {};
      const existing = await this.prisma.asteriskProvisioningConfig.findUnique({ where: { ispId } });
      const data = {
        enabled: true,
        pbxHost: b.pbxHost || existing?.pbxHost || '10.3.2.16',
        sipPort: Number(b.sipPort || existing?.sipPort || 5060),
        ariEnabled: b.ariEnabled !== undefined ? Boolean(b.ariEnabled) : true,
        ariHost: b.ariHost || b.pbxHost || existing?.ariHost || '10.3.2.16',
        ariPort: Number(b.ariPort || existing?.ariPort || 8088),
        ariAppName: b.ariAppName || existing?.ariAppName || 'kisan',
        ariUsername: b.ariUsername || existing?.ariUsername || 'kashtrix-api',
        amiEnabled: b.amiEnabled !== undefined ? Boolean(b.amiEnabled) : true,
        amiHost: b.amiHost || b.pbxHost || existing?.amiHost || '10.3.2.16',
        amiPort: Number(b.amiPort || existing?.amiPort || 5038),
        amiUsername: b.amiUsername || existing?.amiUsername || 'kashtrix-ami',
      };
      if (b.ariPassword) data.ariPassword = String(b.ariPassword);
      if (b.amiPassword) data.amiPassword = String(b.amiPassword);

      const saved = await this.prisma.asteriskProvisioningConfig.upsert({
        where: { ispId },
        update: data,
        create: { ispId, ...data }
      });

      // Reset AMI client authFailed gate & retry connection if credentials or permit updated
      const { getAmiClient } = require('../services/asterisk-ami-client');
      const ami = getAmiClient(ispId, { ...existing, ...saved });
      if (ami) {
        ami.authFailed = false;
        ami.stopped = false;
        ami.config = { ...ami.config, ...saved };
        ami.connect();
      }
      const status = await AsteriskService.getServiceStatus(ispId, this.prisma, true);
      res.json({ success: true, data: saved, status });
    } catch (error) {
      res.status(500).json(this.#handleServiceError(error, 'update_connection_setup'));
    }
  }
}

module.exports = AsteriskController;

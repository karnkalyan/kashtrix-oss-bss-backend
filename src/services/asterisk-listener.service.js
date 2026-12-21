const { EventEmitter } = require('events');

/**
 * Extract extension/endpoint from an Asterisk channel string:
 * e.g. "SIP/1007-000024a6" -> "1007"
 *      "PJSIP/2005-0000001a" -> "2005"
 *      "Local/1007@from-queue-00000005;1" -> "1007"
 */
function extractExtensionFromChannel(channel) {
  if (!channel || typeof channel !== 'string') return '';
  const localMatch = channel.match(/^Local\/([^@\-;]+)@/i);
  if (localMatch) return localMatch[1].trim();

  const sipMatch = channel.match(/^(?:PJSIP|SIP|IAX2|DAHDI)\/([^-@]+)-/i);
  if (sipMatch) return sipMatch[1].trim();

  return '';
}

function isNumericExtension(val) {
  return Boolean(val && /^\d{2,6}$/.test(String(val).trim()));
}

function isValidCallerNumber(val, selfExt = '') {
  if (!val) return false;
  const s = String(val).trim();
  if (!s || s === '-' || s === 's' || s.toLowerCase() === 'unknown' || s === '<unknown>') return false;
  if (selfExt && s === String(selfExt).trim()) return false;
  return true;
}

function isTrunkChannelName(channel) {
  if (!channel || typeof channel !== 'string') return false;
  return /^(?:PJSIP|SIP)\/[^0-9]/i.test(channel) || /^DAHDI\//i.test(channel);
}

/**
 * AsteriskListenerService
 * Manages the persistent AMI event listener for an ISP tenant.
 * - Subscribes to raw AMI events (Asterisk 11.25.3 / Issabel / Asterisk 13 / 16+ compatible)
 * - Correlates Caller ID across trunk, Join queue, Dial, Local/, and SIP/ extension legs
 * - Links Asterisk 11 DestUniqueID -> root UniqueID via #rootCallIdMap so calls stay deduplicated
 * - Normalizes incoming & outgoing call lifecycle and broadcasts via WebSocket rooms
 */
class AsteriskListenerService extends EventEmitter {
  #ispId = null;
  #amiClient = null;
  #prisma = null;
  #status = 'inactive';
  #startedAt = null;
  #lastEventAt = null;
  #reconnectCount = 0;
  #eventsBuffer = [];
  #lastError = null;
  // Track channel metadata across multi-event call setup
  #channelState = new Map();
  // Track true originating CallerID by root call ID / Linkedid across legs
  #callersByLinkedId = new Map();
  // Map DestUniqueID -> root UniqueID for Asterisk 11 (which omits Linkedid)
  #rootCallIdMap = new Map();
  // Most recent queue caller captured from Event: Join for static queue agents
  #recentQueueCaller = null;

  constructor(ispId, amiClient, prisma) {
    super();
    this.#ispId = ispId;
    this.#amiClient = amiClient;
    this.#prisma = prisma;
    this.setMaxListeners(50);
  }

  get status() {
    return this.#status;
  }

  get isConnected() {
    return this.#amiClient ? this.#amiClient.isConnected && this.#amiClient.isAuthenticated : false;
  }

  get startedAt() {
    return this.#startedAt;
  }

  get lastEventAt() {
    return this.#lastEventAt;
  }

  get reconnectCount() {
    return this.#reconnectCount;
  }

  get events() {
    return this.#eventsBuffer;
  }

  get lastError() {
    return this.#lastError;
  }

  async start() {
    if (this.#status === 'active' && this.isConnected) {
      return { success: true, message: 'Asterisk listener already running', status: this.#status };
    }

    this.#status = 'connecting';
    this.#startedAt = Date.now();

    try {
      await this.#amiClient.connect();
      this.#status = 'active';
      this.#attachListeners();

      // Purge stale active call rows left over from previous sessions/crashes
      if (this.#prisma) {
        await this.#prisma.asteriskActiveCall.deleteMany({
          where: { ispId: this.#ispId }
        }).catch(() => { });
      }

      this.#broadcast('asterisk.listener.started', {
        ispId: this.#ispId,
        startedAt: this.#startedAt,
        status: 'active'
      });

      return {
        success: true,
        message: 'Asterisk event listener started successfully',
        ispId: this.#ispId,
        status: this.#status
      };
    } catch (err) {
      this.#status = 'error';
      this.#lastError = err.message;
      return {
        success: false,
        error: err.message,
        message: 'Failed to start Asterisk listener'
      };
    }
  }

  stop() {
    this.#status = 'stopped';
    this.#channelState.clear();
    this.#callersByLinkedId.clear();
    this.#rootCallIdMap.clear();
    this.#recentQueueCaller = null;
    if (this.#amiClient) {
      this.#amiClient.disconnect();
    }
    this.#broadcast('asterisk.listener.stopped', {
      ispId: this.#ispId,
      stoppedAt: Date.now(),
      status: 'stopped'
    });
    return { success: true, message: 'Asterisk listener stopped' };
  }

  #attachListeners() {
    this.#amiClient.removeAllListeners('event');
    this.#amiClient.removeAllListeners('disconnected');

    this.#amiClient.on('event', async (rawEvent) => {
      this.#lastEventAt = new Date().toISOString();
      this.#eventsBuffer.push({
        raw: rawEvent,
        receivedAt: this.#lastEventAt
      });
      if (this.#eventsBuffer.length > 200) {
        this.#eventsBuffer = this.#eventsBuffer.slice(-200);
      }

      await this.#processAmiEvent(rawEvent);
    });

    this.#amiClient.on('disconnected', () => {
      this.#reconnectCount++;
      this.#status = 'reconnecting';
    });

    this.#amiClient.on('authenticated', () => {
      this.#status = 'active';
    });
  }

  #resolveRootCallId(callId) {
    let current = callId;
    const visited = new Set();
    while (current && this.#rootCallIdMap.has(current) && !visited.has(current)) {
      visited.add(current);
      current = this.#rootCallIdMap.get(current);
    }
    return current;
  }

  #rememberCaller(callId, callerNum, direction = null) {
    const rootId = this.#resolveRootCallId(callId);
    if (!rootId || !isValidCallerNumber(callerNum)) return;
    const existing = this.#callersByLinkedId.get(rootId) || {};
    this.#callersByLinkedId.set(rootId, {
      caller: String(callerNum).trim(),
      direction: direction || existing.direction || (isNumericExtension(callerNum) ? 'internal' : 'inbound')
    });
  }

  #getRecentQueueCaller(selfExt = '', maxAgeMs = 45000) {
    if (!this.#recentQueueCaller) return '';
    if (Date.now() - this.#recentQueueCaller.ts > maxAgeMs) {
      this.#recentQueueCaller = null;
      return '';
    }
    if (isValidCallerNumber(this.#recentQueueCaller.caller, selfExt)) {
      return this.#recentQueueCaller.caller;
    }
    return '';
  }

  #resolveCaller(rawCallId, directCandidates = [], selfExt = '') {
    // 1. Prioritize direct header/state candidates (e.g. ConnectedLineNum, cached.caller, CallerIDNum)
    for (const candidate of directCandidates) {
      if (isValidCallerNumber(candidate, selfExt)) {
        return String(candidate).trim();
      }
    }
    // 2. Check #callersByLinkedId across rootId and rawCallId
    const rootId = this.#resolveRootCallId(rawCallId);
    for (const idCandidate of [rootId, rawCallId]) {
      if (idCandidate && this.#callersByLinkedId.has(idCandidate)) {
        const saved = this.#callersByLinkedId.get(idCandidate).caller;
        if (isValidCallerNumber(saved, selfExt)) return saved;
      }
    }
    // 3. Fallback to recent queue Join caller for static queue agent extension legs (within 45s)
    if (isNumericExtension(selfExt)) {
      return this.#getRecentQueueCaller(selfExt, 45000);
    }
    return '';
  }

  async #processAmiEvent(event) {
    const eventName = event.Event;
    if (!eventName) return;

    const lower = eventName.toLowerCase();
    const eventPayload = {
      ispId: this.#ispId,
      eventType: eventName,
      data: event,
      timestamp: new Date().toISOString()
    };

    // 1. WebSocket Broadcast to project rooms
    this.#broadcast('asterisk.event', eventPayload);

    // 2. Call lifecycle tracking (Asterisk 11.25.3 / Issabel + Asterisk 13+)
    if (lower === 'join') {
      // app_queue on Issabel emits Event: Join on the trunk channel before ringing static queue agents
      const channel = event.Channel || '';
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
      const rootId = this.#resolveRootCallId(rawUniqueId);
      const callerNum = event.CallerIDNum || event.CallerID || '';
      const queueName = String(event.Queue || '').trim();
      const targetExt = queueName || extractExtensionFromChannel(channel) || 'queue';

      if (isValidCallerNumber(callerNum)) {
        const cleanCaller = String(callerNum).trim();
        this.#rememberCaller(rootId, cleanCaller, 'inbound');
        this.#recentQueueCaller = {
          caller: cleanCaller,
          queue: queueName,
          uniqueid: rootId,
          ts: Date.now()
        };

        // Immediately broadcast & persist queued trunk call so Call Inquiry & Dashboard see waiting queue calls
        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: cleanCaller,
          called: targetExt,
          extension: targetExt,
          queue: queueName,
          direction: 'inbound',
          uniqueid: rootId,
          status: 'Queued'
        });

        await this.#upsertActiveCall({
          callid: rootId,
          channelid: channel,
          caller: cleanCaller,
          called: targetExt,
          extension: targetExt,
          direction: 'inbound',
          status: 'Queued'
        });
      }
      if (channel) {
        const existing = this.#channelState.get(channel) || {};
        this.#channelState.set(channel, {
          ...existing,
          uniqueid: rootId,
          caller: isValidCallerNumber(callerNum) ? String(callerNum).trim() : (existing.caller || ''),
          called: targetExt,
          queue: queueName,
          direction: 'inbound'
        });
      }
    } else if (lower === 'leave' || lower === 'queuecallerabandon') {
      const channel = event.Channel || '';
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
      const rootId = this.#resolveRootCallId(rawUniqueId);

      // Remove only the Queued waiting placeholder when caller leaves queue or abandons
      if (this.#prisma && (rootId || channel)) {
        await this.#prisma.asteriskActiveCall.deleteMany({
          where: {
            ispId: this.#ispId,
            status: 'Queued',
            OR: [
              ...(rootId ? [{ callid: rootId }] : []),
              ...(channel ? [{ channelid: channel }] : [])
            ]
          }
        }).catch(() => { });
      }
      this.#broadcast('asterisk.call.end', {
        ispId: this.#ispId,
        channel,
        uniqueid: rootId,
        queue: event.Queue || '',
        reason: lower
      });
    } else if (lower === 'newcallerid') {
      const channel = event.Channel || '';
      const chanExt = extractExtensionFromChannel(channel);
      if (isNumericExtension(chanExt)) {
        const cached = this.#channelState.get(channel) || {};
        const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
        const rootId = this.#resolveRootCallId(cached.uniqueid || rawUniqueId);
        const callerId = this.#resolveCaller(
          rootId,
          [event.ConnectedLineNum, event.CallerIDNum, event.CallerID],
          chanExt
        );
        if (isValidCallerNumber(callerId, chanExt)) {
          const direction = cached.direction || (isNumericExtension(callerId) ? 'internal' : 'inbound');
          this.#rememberCaller(rootId, callerId, direction);
          this.#channelState.set(channel, {
            ...cached,
            uniqueid: rootId,
            caller: callerId,
            called: cached.called || chanExt,
            extension: chanExt,
            direction
          });
          if (this.#prisma) {
            await this.#prisma.asteriskActiveCall.updateMany({
              where: {
                ispId: this.#ispId,
                OR: [{ callid: rootId }, { channelid: channel }],
                caller: 'Unknown'
              },
              data: { caller: callerId, updatedAt: new Date() }
            }).catch(() => { });
          }
        }
      }
    } else if (lower === 'newchannel') {
      const channel = event.Channel || '';
      const chanExt = extractExtensionFromChannel(channel);
      const rawCallerId = event.CallerIDNum || event.CallerID || '';
      const exten = event.Exten || event.ConnectedLineNum || '';
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
      const rootId = this.#resolveRootCallId(rawUniqueId);

      // Capture originating caller ID from trunk channel (e.g. SIP/NT-000024a3 -> CallerIDNum: 9851188274)
      // or an extension actively dialing an external/internal destination (Exten present and !== 's')
      const isTrunk = isTrunkChannelName(channel);
      const isOutboundDialingLeg =
        !isTrunk &&
        isNumericExtension(chanExt) &&
        isValidCallerNumber(rawCallerId) &&
        rawCallerId === chanExt &&
        exten &&
        exten !== 's';

      if (isTrunk && isValidCallerNumber(rawCallerId)) {
        this.#rememberCaller(rootId, rawCallerId, 'inbound');
      } else if (isOutboundDialingLeg) {
        const dir = isNumericExtension(exten) ? 'internal' : 'outbound';
        this.#rememberCaller(rootId, rawCallerId, dir);
      }

      // Never allow CallerIDNum === chanExt on a ringing destination leg to masquerade as originating caller
      const resolvedCaller = isOutboundDialingLeg
        ? rawCallerId
        : this.#resolveCaller(rootId, [event.ConnectedLineNum, rawCallerId], chanExt);

      const direction = isTrunk
        ? 'inbound'
        : isOutboundDialingLeg
          ? (isNumericExtension(exten) ? 'internal' : 'outbound')
          : 'inbound';

      this.#channelState.set(channel, {
        uniqueid: rootId,
        caller: resolvedCaller,
        called: exten,
        extension: isNumericExtension(chanExt) ? chanExt : '',
        direction
      });

      // Only broadcast immediate call.start on Newchannel when an extension initiated a call with known destination
      if (resolvedCaller && exten && exten !== 's' && !isTrunk && isOutboundDialingLeg) {
        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: resolvedCaller,
          called: exten,
          extension: isNumericExtension(chanExt) ? chanExt : exten,
          direction,
          uniqueid: rootId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: rootId,
          channelid: channel,
          caller: resolvedCaller,
          called: exten,
          extension: isNumericExtension(chanExt) ? chanExt : exten,
          direction,
          status: 'Ringing'
        });
      }
    } else if (
      (lower === 'dial' && String(event.SubEvent || '').toLowerCase() === 'begin') ||
      lower === 'dialbegin'
    ) {
      // Asterisk 11 emits Event: Dial + SubEvent: Begin with Channel, Destination, UniqueID, DestUniqueID (no Linkedid)
      const srcChannel = event.Channel || '';
      const destChannel = event.Destination || event.DestChannel || '';
      const srcExt = extractExtensionFromChannel(srcChannel);
      const destExt = extractExtensionFromChannel(destChannel);
      const srcCached = this.#channelState.get(srcChannel) || {};
      const srcUniqueId = event.Uniqueid || event.UniqueID || '';
      const destUniqueId = event.DestUniqueID || event.DestUniqueid || '';
      const linkedIdHeader = event.Linkedid || event.LinkedID || '';

      const rootId = this.#resolveRootCallId(
        srcCached.uniqueid || linkedIdHeader || srcUniqueId || destUniqueId || destChannel || srcChannel
      );

      // Link DestUniqueID -> root UniqueID so Newstate/Hangup on the callee leg map to the same callid
      if (destUniqueId && destUniqueId !== rootId) {
        this.#rootCallIdMap.set(destUniqueId, rootId);
      }

      // Delete any orphan active-call row previously inserted under DestUniqueID
      if (this.#prisma && destUniqueId && destUniqueId !== rootId) {
        await this.#prisma.asteriskActiveCall.deleteMany({
          where: { ispId: this.#ispId, callid: destUniqueId }
        }).catch(() => { });
      }

      const numericCallerIdName = /^\d{3,}$/.test(String(event.CallerIDName || '').trim())
        ? String(event.CallerIDName).trim()
        : '';
      const callerId = this.#resolveCaller(
        rootId,
        [
          event.CallerIDNum,
          event.ConnectedLineNum,
          numericCallerIdName,
          srcCached.caller,
          event.CallerID,
          srcExt
        ],
        destExt
      ) || 'Unknown';

      const calledExt = destExt || event.Dialstring || '';
      const linkedMeta = this.#callersByLinkedId.get(rootId);
      const isTrunk = isTrunkChannelName(srcChannel);
      const direction = isTrunk
        ? 'inbound'
        : (linkedMeta && linkedMeta.direction) ||
          (isNumericExtension(callerId) && isNumericExtension(calledExt) ? 'internal' : 'inbound');

      if (isValidCallerNumber(callerId, destExt)) {
        this.#rememberCaller(rootId, callerId, direction);
      }

      if (srcChannel) {
        this.#channelState.set(srcChannel, {
          ...srcCached,
          uniqueid: rootId,
          caller: isValidCallerNumber(callerId, destExt) ? callerId : (srcCached.caller || ''),
          called: calledExt || srcCached.called || '',
          extension: srcCached.extension || srcExt || '',
          direction
        });
      }

      if (destChannel) {
        this.#channelState.set(destChannel, {
          uniqueid: rootId,
          caller: isValidCallerNumber(callerId, destExt) ? callerId : '',
          called: calledExt,
          extension: destExt || calledExt,
          direction,
          srcChannel
        });
      }

      this.#broadcast('asterisk.call.start', {
        ispId: this.#ispId,
        channel: destChannel || srcChannel,
        caller: callerId,
        called: calledExt,
        extension: destExt || calledExt,
        direction,
        uniqueid: rootId,
        status: 'Ringing'
      });

      await this.#upsertActiveCall({
        callid: rootId,
        channelid: destChannel || srcChannel,
        caller: callerId,
        called: calledExt,
        extension: destExt || calledExt,
        direction,
        status: 'Ringing'
      });
    } else if (lower === 'agentcalled') {
      // Queue incoming call ringing an agent extension (e.g. Local/1007@from-queue-...)
      const agentChannel = event.AgentCalled || event.MemberName || '';
      const destExt = extractExtensionFromChannel(agentChannel) || String(event.MemberName || '').replace(/\D/g, '');
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || agentChannel;
      const rootId = this.#resolveRootCallId(rawUniqueId);

      const callerId = this.#resolveCaller(
        rootId,
        [
          event.ConnectedLineNum,
          event.CallerIDNum,
          event.CallerID,
          this.#getRecentQueueCaller(destExt)
        ],
        destExt
      ) || 'Unknown';

      if (isValidCallerNumber(callerId, destExt)) {
        this.#rememberCaller(rootId, callerId, 'inbound');
      }

      if (destExt) {
        this.#channelState.set(agentChannel, {
          uniqueid: rootId,
          caller: isValidCallerNumber(callerId, destExt) ? callerId : '',
          called: destExt,
          extension: destExt,
          direction: 'inbound'
        });
        if (agentChannel.endsWith(';1')) {
          this.#channelState.set(agentChannel.replace(/;1$/, ';2'), {
            uniqueid: rootId,
            caller: isValidCallerNumber(callerId, destExt) ? callerId : '',
            called: destExt,
            extension: destExt,
            direction: 'inbound'
          });
        }

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel: agentChannel,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound',
          uniqueid: rootId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: rootId,
          channelid: agentChannel,
          caller: callerId,
          called: destExt,
          extension: destExt,
          direction: 'inbound',
          status: 'Ringing'
        });
      }
    } else if (lower === 'newstate') {
      const stateDesc = String(event.ChannelStateDesc || '').toLowerCase();
      const channel = event.Channel || '';
      const chanExt = extractExtensionFromChannel(channel);
      const cached = this.#channelState.get(channel) || {};
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
      const rootId = this.#resolveRootCallId(cached.uniqueid || rawUniqueId);

      // In Asterisk 11 queue/ringing legs, ConnectedLineNum carries the real external caller while CallerIDNum == chanExt
      const callerCandidates = [
        event.ConnectedLineNum,
        cached.caller,
        event.CallerIDNum,
        event.CallerID
      ];

      if (stateDesc === 'ringing') {
        const callerId = this.#resolveCaller(rootId, callerCandidates, chanExt) || 'Unknown';
        const calledExt = cached.called || chanExt || event.Exten || '';
        const linkedMeta = this.#callersByLinkedId.get(rootId);
        const direction =
          cached.direction ||
          (linkedMeta && linkedMeta.direction) ||
          (isNumericExtension(callerId) && isNumericExtension(calledExt) ? 'internal' : 'inbound');

        if (isValidCallerNumber(callerId, chanExt)) {
          this.#rememberCaller(rootId, callerId, direction);
        }

        this.#channelState.set(channel, {
          ...cached,
          uniqueid: rootId,
          caller: isValidCallerNumber(callerId, chanExt) ? callerId : (cached.caller || ''),
          called: calledExt,
          extension: chanExt || calledExt,
          direction
        });

        this.#broadcast('asterisk.call.start', {
          ispId: this.#ispId,
          channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          uniqueid: rootId,
          status: 'Ringing'
        });

        await this.#upsertActiveCall({
          callid: rootId,
          channelid: channel,
          caller: callerId,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          status: 'Ringing'
        });
      } else if (stateDesc === 'up') {
        const callerId = this.#resolveCaller(rootId, callerCandidates, chanExt);
        if (!callerId && event.CallerIDNum === chanExt && !cached.called) return;

        const safeResolvedCaller = callerId || 'Unknown';
        const calledExt = cached.called || chanExt || event.Exten || event.ConnectedLineNum || '';
        const linkedMeta = this.#callersByLinkedId.get(rootId);
        const direction =
          cached.direction ||
          (linkedMeta && linkedMeta.direction) ||
          'inbound';

        if (isValidCallerNumber(safeResolvedCaller, chanExt)) {
          this.#rememberCaller(rootId, safeResolvedCaller, direction);
        }

        this.#broadcast('asterisk.call.answered', {
          ispId: this.#ispId,
          channel,
          caller: safeResolvedCaller,
          called: calledExt,
          extension: chanExt || calledExt,
          uniqueid: rootId,
          status: 'Up'
        });

        await this.#upsertActiveCall({
          callid: rootId,
          channelid: channel,
          caller: safeResolvedCaller,
          called: calledExt,
          extension: chanExt || calledExt,
          direction,
          status: 'Up'
        });
      }
    } else if (lower === 'bridgeenter' || lower === 'bridge') {
      this.#broadcast('asterisk.call.connected', {
        ispId: this.#ispId,
        channel: event.Channel1 || event.Channel,
        channel2: event.Channel2,
        status: 'Connected'
      });
    } else if (lower === 'hangup') {
      const channel = event.Channel || '';
      const cached = this.#channelState.get(channel);
      const rawUniqueId = event.Linkedid || event.LinkedID || event.Uniqueid || event.UniqueID || channel;
      const rootId = this.#resolveRootCallId((cached && cached.uniqueid) || rawUniqueId);

      this.#channelState.delete(channel);
      this.#callersByLinkedId.delete(rootId);
      for (const [childId, mappedRoot] of this.#rootCallIdMap.entries()) {
        if (mappedRoot === rootId || childId === rawUniqueId) {
          this.#rootCallIdMap.delete(childId);
        }
      }

      this.#broadcast('asterisk.call.end', {
        ispId: this.#ispId,
        channel,
        uniqueid: rootId,
        cause: event['Cause-txt'] || event.Cause
      });
      await this.#removeActiveCall(channel, rootId, rawUniqueId, event);
    } else if (lower === 'peerstatus' || lower === 'device_state_change') {
      this.#broadcast('asterisk.extension.updated', {
        ispId: this.#ispId,
        peer: event.Peer,
        status: event.PeerStatus || event.State
      });
    } else if (lower === 'registry') {
      this.#broadcast('asterisk.trunk.updated', {
        ispId: this.#ispId,
        channelType: event.ChannelType,
        username: event.Username,
        status: event.Status
      });
    }
  }

  async #upsertActiveCall({ callid, channelid, caller, called, extension, direction, status }) {
    if (!this.#prisma) return;
    const safeCallId = callid || channelid || `chan_${Date.now()}`;
    const safeChannelId = channelid || safeCallId;
    const hasValidCaller = isValidCallerNumber(caller);
    const safeCaller = hasValidCaller ? String(caller).trim() : 'Unknown';
    const safeCalled = called || extension || '-';
    const safeExtension = extension || (isNumericExtension(safeCalled) ? safeCalled : safeCaller);

    try {
      await this.#prisma.asteriskActiveCall.upsert({
        where: { callid: safeCallId },
        update: {
          channelid: safeChannelId,
          status,
          // Never overwrite an already-resolved valid caller with 'Unknown'
          ...(hasValidCaller ? { caller: safeCaller } : {}),
          called: safeCalled,
          extension: safeExtension,
          direction: direction || 'inbound',
          isActive: true,
          updatedAt: new Date()
        },
        create: {
          ispId: this.#ispId,
          callid: safeCallId,
          channelid: safeChannelId,
          caller: safeCaller,
          called: safeCalled,
          extension: safeExtension,
          status,
          direction: direction || 'inbound',
          isActive: true
        }
      });
    } catch (err) {
      // Fallback if schema omits extension column while preserving caller safety and isActive: true
      try {
        await this.#prisma.asteriskActiveCall.upsert({
          where: { callid: safeCallId },
          update: {
            channelid: safeChannelId,
            status,
            ...(hasValidCaller ? { caller: safeCaller } : {}),
            called: safeCalled,
            isActive: true,
            updatedAt: new Date()
          },
          create: {
            ispId: this.#ispId,
            callid: safeCallId,
            channelid: safeChannelId,
            caller: safeCaller,
            called: safeCalled,
            status,
            direction: direction || 'inbound',
            isActive: true
          }
        });
      } catch (_) { }
    }
  }

  async #removeActiveCall(channel, rootId, rawUniqueId, hangupEvent) {
    if (!this.#prisma) return;
    try {
      const orConditions = [
        ...(rootId ? [{ callid: rootId }] : []),
        ...(rawUniqueId && rawUniqueId !== rootId ? [{ callid: rawUniqueId }] : []),
        ...(channel ? [{ channelid: channel }] : [])
      ];
      if (orConditions.length === 0) return;

      const matchedCalls = await this.#prisma.asteriskActiveCall.findMany({
        where: {
          ispId: this.#ispId,
          OR: orConditions
        }
      });

      await this.#prisma.asteriskActiveCall.deleteMany({
        where: {
          ispId: this.#ispId,
          OR: orConditions
        }
      }).catch(() => { });

      for (const activeCall of matchedCalls) {
        const durationSec = activeCall.startTime
          ? Math.max(0, Math.round((Date.now() - new Date(activeCall.startTime).getTime()) / 1000))
          : 0;

        await this.#prisma.asteriskCallLog.create({
          data: {
            ispId: this.#ispId,
            callid: activeCall.callid,
            channelid: activeCall.channelid,
            direction: activeCall.direction || 'inbound',
            caller: activeCall.caller,
            called: activeCall.called,
            status: hangupEvent['Cause-txt'] || 'Completed',
            duration: durationSec,
            startTime: activeCall.startTime,
            endTime: new Date(),
            eventType: 'Hangup',
            eventData: hangupEvent
          }
        }).catch(() => { });
      }
    } catch (err) {
      // Ignore log cleanup error
    }
  }

  #broadcast(eventName, payload) {
    if (global.wsManager) {
      const roomName = `isp_${this.#ispId}`;
      const topics = [
        roomName,
        'asterisk_calls',
        'asterisk_extensions',
        'asterisk_trunks',
        'asterisk_monitoring'
      ];

      topics.forEach((topic) => {
        if (typeof global.wsManager.broadcastToRoom === 'function') {
          global.wsManager.broadcastToRoom(topic, eventName, payload);
        } else if (typeof global.wsManager.emitEvent === 'function') {
          global.wsManager.emitEvent(eventName, payload);
        }
      });
    }
  }
}

AsteriskListenerService.extractExtensionFromChannel = extractExtensionFromChannel;
AsteriskListenerService.isNumericExtension = isNumericExtension;
AsteriskListenerService.isValidCallerNumber = isValidCallerNumber;

module.exports = AsteriskListenerService;

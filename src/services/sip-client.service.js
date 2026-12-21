const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const prisma = require('../../prisma/client');

function md5(s) {
  return crypto.createHash('md5').update(String(s)).digest('hex');
}

function getLocalLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const net of ifaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

// ITU-T G.711 u-law encode/decode
function linearToMulaw(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  let sign = (sample >> 8) & 0x80;
  if (sign !== 0) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function mulawToLinear(uVal) {
  uVal = ~uVal & 0xff;
  const sign = uVal & 0x80;
  const exponent = (uVal >> 4) & 0x07;
  const mantissa = uVal & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign !== 0 ? -sample : sample;
}

function encodeMulawBuffer(int16Buf) {
  const count = Math.floor(int16Buf.length / 2);
  const out = Buffer.allocUnsafe(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = linearToMulaw(int16Buf.readInt16LE(i * 2));
  }
  return out;
}

function decodeMulawBuffer(ulawBuf) {
  const out = Buffer.allocUnsafe(ulawBuf.length * 2);
  for (let i = 0; i < ulawBuf.length; i += 1) {
    out.writeInt16LE(mulawToLinear(ulawBuf[i]), i * 2);
  }
  return out;
}

// ITU-T G.711 a-law decode (PT 8 fallback if PBX sends PCMA)
function alawToLinear(aVal) {
  let val = aVal ^ 0x55;
  let t = (val & 0x0f) << 4;
  const seg = (val & 0x70) >> 4;
  if (seg === 0) t += 8;
  else if (seg === 1) t += 0x108;
  else {
    t += 0x108;
    t <<= seg - 1;
  }
  return (val & 0x80) ? t : -t;
}

function decodeAlawBuffer(alawBuf) {
  const out = Buffer.allocUnsafe(alawBuf.length * 2);
  for (let i = 0; i < alawBuf.length; i += 1) {
    out.writeInt16LE(alawToLinear(alawBuf[i]), i * 2);
  }
  return out;
}

function parseSipMessage(raw) {
  const text = String(raw || '');
  const sepIdx = text.indexOf('\r\n\r\n');
  const headText = sepIdx >= 0 ? text.slice(0, sepIdx) : text;
  const body = sepIdx >= 0 ? text.slice(sepIdx + 4) : '';
  const lines = headText.split(/\r?\n/);
  const startLine = lines[0] || '';
  const headers = {};
  const viaList = [];
  for (let i = 1; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(':');
    if (idx <= 0) continue;
    const key = lines[i].slice(0, idx).trim().toLowerCase();
    const val = lines[i].slice(idx + 1).trim();
    if (key === 'via' || key === 'v') viaList.push(val);
    if (!headers[key]) headers[key] = val;
  }

  let isResponse = false;
  let statusCode = 0;
  let method = '';
  let requestUri = '';
  if (startLine.startsWith('SIP/2.0 ')) {
    isResponse = true;
    statusCode = parseInt(startLine.split(' ')[1] || '0', 10);
  } else {
    const parts = startLine.split(' ');
    method = (parts[0] || '').toUpperCase();
    requestUri = parts[1] || '';
  }

  return { startLine, isResponse, statusCode, method, requestUri, headers, viaList, body, raw: text };
}

function parseSdpRemote(sdp = '') {
  const audioIdx = sdp.search(/m=audio\s+\d+\s+/i);
  const mediaPart = audioIdx >= 0 ? sdp.slice(audioIdx) : sdp;
  const mediaIpMatch = mediaPart.match(/c=IN\s+IP4\s+([0-9.]+)/i);
  const ipMatch = mediaIpMatch || sdp.match(/c=IN\s+IP4\s+([0-9.]+)/i);
  const portMatch = sdp.match(/m=audio\s+(\d+)\s+/i);
  return {
    ip: ipMatch?.[1] || null,
    port: portMatch ? parseInt(portMatch[1], 10) : null
  };
}

function parseAuthChallenge(headerVal = '') {
  const realm = headerVal.match(/realm="([^"]+)"/i)?.[1] || 'asterisk';
  const nonce = headerVal.match(/nonce="([^"]+)"/i)?.[1] || '';
  const qop = headerVal.match(/qop="([^"]+)"/i)?.[1] || '';
  const opaque = headerVal.match(/opaque="([^"]+)"/i)?.[1] || '';
  return { realm, nonce, qop, opaque };
}

function buildDigestAuth({ username, password, method, uri, challenge }) {
  const { realm, nonce, qop, opaque } = challenge;
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  let response;
  let extras = '';
  if (qop && qop.includes('auth')) {
    const nc = '00000001';
    const cnonce = crypto.randomBytes(6).toString('hex');
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    extras = `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }
  const opaqueStr = opaque ? `, opaque="${opaque}"` : '';
  return `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}", algorithm=MD5${extras}${opaqueStr}`;
}

class TenantSipClient {
  constructor(ispId, prisma) {
    this.ispId = Number(ispId);
    this.prisma = prisma;
    this.socket = null;
    this.localIp = getLocalLanIp();
    this.advertisedIp = this.localIp;
    this.advertisedPort = 0;
    this.localPort = 0;
    this.pbxHost = null;
    this.pbxPort = 5060;
    this.extension = null;
    this.secret = null;
    this.displayName = 'Kashtrix User';
    this.registered = false;
    this.registerState = 'UNREGISTERED'; // UNREGISTERED | REGISTERING | REGISTERED | ERROR
    this.lastError = null;
    this.lastRegisteredAt = null;
    this.regCallId = `reg-${this.ispId}-${Date.now()}@kashtrix`;
    this.regCSeq = 1;
    this.regTimer = null;
    this.keepaliveTimer = null;
    this.currentCall = null; // { callId, direction, remoteNumber, remoteName, state, cseq, fromTag, toTag, localTag, branch, viaList, remoteSdp, rtpSocket, rtpPort, rtpSeq, rtpTs, rtpSsrc, muted, held, startedAt, answeredAt, inviteHeaderFrom, inviteHeaderTo, inviteReqUri }
    this.recentCalls = [];
    this.txPcmBuf = Buffer.alloc(0);
    this.rtpInterval = null;
    this.aiBridge = null;
    this.aiAutoAnswerTimer = null;
  }

  async getSipAiSettings() {
    try {
      const rows = await prisma.iSPSettings.findMany({
        where: {
          ispId: Number(this.ispId),
          key: { in: ['sipCallAnswerMode', 'sipAiLiveModel', 'sipAiLiveVoice', 'sipAiDefaultLanguage', 'sipAiAutoAnswerDelayMs'] }
        }
      });
      const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      return {
        mode: String(map.sipCallAnswerMode || 'manual').trim().toLowerCase(),
        model: String(map.sipAiLiveModel || '').trim(),
        voice: String(map.sipAiLiveVoice || 'Aoede').trim() || 'Aoede',
        language: String(map.sipAiDefaultLanguage || 'English').trim() || 'English',
        delayMs: Math.max(200, Math.min(10000, Number(map.sipAiAutoAnswerDelayMs || 800)))
      };
    } catch {
      return { mode: 'manual', model: '', voice: 'Aoede', language: 'English', delayMs: 800 };
    }
  }

  getPublicState() {
    return {
      ispId: this.ispId,
      extension: this.extension,
      displayName: this.displayName,
      pbxHost: this.pbxHost,
      pbxPort: this.pbxPort,
      registered: this.registered,
      registerState: this.registerState,
      lastError: this.lastError,
      lastRegisteredAt: this.lastRegisteredAt,
      localEndpoint: this.advertisedPort ? `${this.advertisedIp}:${this.advertisedPort}` : null,
      activeCall: this.currentCall
        ? {
            callId: this.currentCall.callId,
            direction: this.currentCall.direction,
            remoteNumber: this.currentCall.remoteNumber,
            remoteName: this.currentCall.remoteName,
            state: this.currentCall.state, // RINGING | CALLING | ESTABLISHED
            muted: Boolean(this.currentCall.muted),
            held: Boolean(this.currentCall.held),
            aiHandled: Boolean(this.currentCall.aiHandled),
            aiStatus: this.currentCall.aiStatus || null,
            handoffRequested: Boolean(this.currentCall.handoffRequested),
            handoffReason: this.currentCall.handoffReason || null,
            handoffSummary: this.currentCall.handoffSummary || null,
            handoffCustomer: this.currentCall.handoffCustomer || null,
            startedAt: this.currentCall.startedAt,
            answeredAt: this.currentCall.answeredAt || null,
            rxPkts: this.currentCall.rxPkts || 0,
            txPkts: this.currentCall.txPkts || 0
          }
        : null,
      recentCalls: this.recentCalls.slice(0, 15)
    };
  }

  broadcast(eventType, data) {
    try {
      if (global.wsManager) {
        global.wsManager.broadcastToRoom(`isp_${this.ispId}`, eventType, data);
      }
    } catch (_) {}
  }

  emitState() {
    this.broadcast('sip.state', this.getPublicState());
  }

  emitInquiryEvent(eventType, call, status) {
    if (!call) return;
    const isInbound = call.direction === 'inbound';
    const caller = isInbound ? call.remoteNumber : (this.extension || '');
    const called = isInbound ? (this.extension || '') : call.remoteNumber;
    this.broadcast(eventType, {
      ispId: this.ispId,
      uniqueid: call.callId,
      callid: call.callId,
      caller,
      called,
      callerName: isInbound ? call.remoteName : this.displayName,
      extension: this.extension || '',
      channel: `SIP/${this.extension || 'softphone'}-${call.callId}`,
      direction: call.direction,
      status: status || call.state,
      source: 'sip-client',
      timestamp: Date.now()
    });
  }

  async start({ pbxHost, sipPort = 5060, extension, secret, displayName }) {
    this.pbxHost = pbxHost;
    this.pbxPort = Number(sipPort) || 5060;
    this.extension = String(extension);
    this.secret = String(secret);
    this.displayName = displayName || `Ext ${extension}`;

    await this.ensureSocket();
    this.registerState = 'REGISTERING';
    this.lastError = null;
    this.emitState();
    this.sendRegister();

    if (this.regTimer) clearInterval(this.regTimer);
    this.regTimer = setInterval(() => {
      if (this.extension && this.secret && this.pbxHost) {
        this.sendRegister();
      }
    }, 85000);
    if (typeof this.regTimer.unref === 'function') this.regTimer.unref();

    return this.getPublicState();
  }

  async stop() {
    if (this.regTimer) clearInterval(this.regTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.cleanupMedia();
    if (this.socket) {
      try { this.socket.close(); } catch (_) {}
      this.socket = null;
    }
    this.registered = false;
    this.registerState = 'UNREGISTERED';
    this.emitState();
  }

  ensureSocket() {
    if (this.socket && this.localPort) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.socket = sock;
      sock.on('message', (buf, rinfo) => this.handleSipPacket(buf, rinfo));
      sock.on('error', err => {
        this.lastError = err.message;
        console.error(`[SIP ${this.ispId}] Socket error:`, err.message);
      });
      sock.bind(0, () => {
        this.localPort = sock.address().port;
        this.advertisedPort = this.localPort;
        resolve();
      });
    });
  }

  sendRaw(msg) {
    if (!this.socket || !this.pbxHost) return;
    this.socket.send(Buffer.from(msg), this.pbxPort, this.pbxHost);
  }

  buildSdp(rtpPort, held = false, call = null) {
    const ip = this.advertisedIp || this.localIp;
    if (call && !call.sdpSessionId) call.sdpSessionId = Date.now();
    if (call) call.sdpVersion = (call.sdpVersion || 0) + 1;
    const sessId = call?.sdpSessionId || Date.now();
    const sessVer = call?.sdpVersion || sessId;
    return [
      'v=0',
      `o=kashtrix ${sessId} ${sessVer} IN IP4 ${ip}`,
      's=Kashtrix SIP Call',
      `c=IN IP4 ${ip}`,
      't=0 0',
      `m=audio ${rtpPort} RTP/AVP 0 8 101`,
      'a=rtpmap:0 PCMU/8000',
      'a=rtpmap:8 PCMA/8000',
      'a=rtpmap:101 telephone-event/8000',
      'a=fmtp:101 0-15',
      'a=ptime:20',
      held ? 'a=sendonly' : 'a=sendrecv',
      ''
    ].join('\r\n');
  }

  sendRegister(authHeader = '') {
    if (!this.socket || !this.pbxHost || !this.extension) return;
    const cseq = this.regCSeq++;
    const branch = `z9hG4bK-reg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const msg = [
      `REGISTER sip:${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=${branch};rport`,
      'Max-Forwards: 70',
      `From: "${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=kreg${this.extension}`,
      `To: <sip:${this.extension}@${this.pbxHost}>`,
      `Call-ID: ${this.regCallId}`,
      `CSeq: ${cseq} REGISTER`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      'Expires: 120',
      'Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO',
      'User-Agent: Kashtrix-SIP-Client/1.0',
      ...(authHeader ? [`Authorization: ${authHeader}`] : []),
      'Content-Length: 0',
      '', ''
    ].join('\r\n');
    this.sendRaw(msg);
  }

  handleSipPacket(buf, rinfo) {
    const parsed = parseSipMessage(buf.toString('utf8'));
    if (!parsed.startLine) return;

    // Update NAT-reflected IP/port from Via if Asterisk provided it
    const firstVia = parsed.viaList[0] || '';
    const recvIp = firstVia.match(/received=([0-9.]+)/i)?.[1];
    const rportVal = firstVia.match(/rport=(\d+)/i)?.[1];
    if (recvIp) this.advertisedIp = recvIp;
    if (rportVal) this.advertisedPort = parseInt(rportVal, 10);

    if (parsed.isResponse) {
      this.handleSipResponse(parsed);
    } else {
      this.handleSipRequest(parsed);
    }
  }

  async updateDbExtensionStatus(status) {
    if (!this.prisma?.asteriskExtension || !this.extension) return;
    await this.prisma.asteriskExtension.updateMany({
      where: { ispId: this.ispId, extensionNumber: this.extension },
      data: { status, lastSync: new Date() }
    }).catch(() => {});
  }

  handleSipResponse(res) {
    const cseqHeader = res.headers.cseq || '';
    const method = (cseqHeader.split(/\s+/)[1] || '').toUpperCase();
    const callId = res.headers['call-id'] || '';

    if (method === 'REGISTER') {
      if (res.statusCode === 401 || res.statusCode === 407) {
        const chalHeader = res.headers['www-authenticate'] || res.headers['proxy-authenticate'] || '';
        const challenge = parseAuthChallenge(chalHeader);
        const uri = `sip:${this.pbxHost}:${this.pbxPort}`;
        const auth = buildDigestAuth({
          username: this.extension,
          password: this.secret,
          method: 'REGISTER',
          uri,
          challenge
        });
        this.sendRegister(auth);
        return;
      }
      if (res.statusCode === 200) {
        const wasReg = this.registered;
        this.registered = true;
        this.registerState = 'REGISTERED';
        this.lastError = null;
        this.lastRegisteredAt = new Date().toISOString();
        if (!wasReg) {
          console.log(`✅ [SIP ${this.ispId}] Extension ${this.extension} REGISTERED on ${this.pbxHost}:${this.pbxPort}`);
          this.updateDbExtensionStatus('Registered');
        }
        this.emitState();
        return;
      }
      if (res.statusCode >= 400) {
        this.registered = false;
        this.registerState = 'ERROR';
        this.lastError = `SIP REGISTER failed (${res.statusCode})`;
        this.emitState();
        return;
      }
    }

    if (method === 'INVITE' && this.currentCall && callId === this.currentCall.callId) {
      const call = this.currentCall;
      const toTag = res.headers.to?.match(/;tag=([^;\s>]+)/i)?.[1] || '';
      if (toTag) call.toTag = toTag;

      if (res.statusCode === 401 || res.statusCode === 407) {
        this.sendAck(call, res);
        if (call.authRetried) {
          this.finishCall('FAILED', `Authentication failed (${res.statusCode})`);
          return;
        }
        call.authRetried = true;
        const isProxy = res.statusCode === 407;
        const chalHeader = res.headers['www-authenticate'] || res.headers['proxy-authenticate'] || '';
        const challenge = parseAuthChallenge(chalHeader);
        const uri = `sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort}`;
        const auth = buildDigestAuth({
          username: this.extension,
          password: this.secret,
          method: 'INVITE',
          uri,
          challenge
        });
        this.sendInvite(call, isProxy ? `Proxy-Authorization: ${auth}` : `Authorization: ${auth}`);
        return;
      }

      if (res.statusCode === 180 || res.statusCode === 183) {
        call.state = 'RINGING';
        const remoteSdp = parseSdpRemote(res.body);
        if (remoteSdp.ip && remoteSdp.port) {
          call.remoteSdp = remoteSdp;
        }
        this.emitState();
        return;
      }

      if (res.statusCode === 200) {
        const contactUri = res.headers.contact?.match(/<([^>]+)>/i)?.[1] || '';
        if (contactUri) call.remoteContactUri = contactUri;
        this.sendAck(call, res);
        const remoteSdp = parseSdpRemote(res.body);
        if (remoteSdp.ip && remoteSdp.port) {
          call.remoteSdp = remoteSdp;
        }
        call.state = 'ESTABLISHED';
        call.answeredAt = new Date().toISOString();
        this.startRtpStream(call);
        this.emitState();
        this.emitInquiryEvent('asterisk.call.answered', call, 'Up');
        return;
      }

      if (res.statusCode >= 400) {
        this.sendAck(call, res);
        this.finishCall(res.statusCode === 486 ? 'BUSY' : res.statusCode === 487 ? 'CANCELLED' : 'FAILED', `SIP ${res.statusCode}`);
      }
    }
  }

  handleSipRequest(req) {
    const callId = req.headers['call-id'] || '';

    if (req.method === 'OPTIONS') {
      const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
      const resp = [
        'SIP/2.0 200 OK',
        ...req.viaList.map(v => `Via: ${v}`),
        `From: ${req.headers.from}`,
        `To: ${req.headers.to}${req.headers.to?.includes('tag=') ? '' : ';tag=kopt' + Date.now()}`,
        `Call-ID: ${callId}`,
        `CSeq: ${req.headers.cseq}`,
        `Contact: <sip:${this.extension}@${contactHost}>`,
        'Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO',
        'Content-Length: 0',
        '', ''
      ].join('\r\n');
      this.sendRaw(resp);
      return;
    }

    if (req.method === 'INVITE') {
      // Re-INVITE for existing call (e.g. hold/media refresh/direct media update)
      if (this.currentCall && this.currentCall.callId === callId) {
        const remoteSdp = parseSdpRemote(req.body);
        if (remoteSdp.ip && remoteSdp.port) {
          this.currentCall.remoteSdp = remoteSdp;
          this.currentCall.actualRemoteRtp = null;
        }
        this.sendSimpleResponse(req, 200, 'OK', this.currentCall.localTag, this.buildSdp(this.currentCall.rtpPort, this.currentCall.held, this.currentCall));
        return;
      }
      // Busy if already on another call
      if (this.currentCall) {
        this.sendSimpleResponse(req, 486, 'Busy Here', `kbusy${Date.now()}`);
        return;
      }

      const fromHdr = req.headers.from || '';
      const callerNum = fromHdr.match(/sip:([^@>;\s]+)/i)?.[1] || 'Unknown';
      const callerName = fromHdr.match(/"([^"]+)"/)?.[1] || callerNum;
      const fromTag = fromHdr.match(/;tag=([^;\s>]+)/i)?.[1] || '';
      const localTag = `kin${Date.now().toString(36)}`;
      const remoteSdp = parseSdpRemote(req.body);

      this.currentCall = {
        callId,
        direction: 'inbound',
        remoteNumber: callerNum,
        remoteName: callerName,
        state: 'RINGING',
        cseq: 1,
        fromTag,
        toTag: localTag,
        localTag,
        viaList: req.viaList,
        inviteHeaderFrom: req.headers.from,
        inviteHeaderTo: req.headers.to,
        inviteCSeq: req.headers.cseq,
        inviteReqUri: req.requestUri,
        remoteSdp,
        muted: false,
        held: false,
        startedAt: new Date().toISOString()
      };

      this.sendSimpleResponse(req, 100, 'Trying', localTag);
      this.sendSimpleResponse(req, 180, 'Ringing', localTag);
      this.emitState();
      this.broadcast('sip.call.incoming', this.getPublicState().activeCall);
      this.emitInquiryEvent('asterisk.call.start', this.currentCall, 'Ringing');

      this.getSipAiSettings().then((aiCfg) => {
        if (aiCfg.mode === 'ai_live' && this.currentCall?.callId === callId && this.currentCall.state === 'RINGING') {
          if (this.aiAutoAnswerTimer) clearTimeout(this.aiAutoAnswerTimer);
          this.aiAutoAnswerTimer = setTimeout(() => {
            this.autoAnswerWithAi(callId, aiCfg).catch((err) => {
              console.error(`❌ [SIP ${this.ispId}] AI auto-answer failed:`, err.message);
            });
          }, aiCfg.delayMs);
        }
      }).catch(() => {});
      return;
    }

    if (req.method === 'ACK') {
      if (this.currentCall && this.currentCall.callId === callId && (this.currentCall.state === 'ANSWERING' || this.currentCall.state === 'ESTABLISHED')) {
        this.currentCall.state = 'ESTABLISHED';
        if (!this.currentCall.answeredAt) {
          this.currentCall.answeredAt = new Date().toISOString();
        }
        if (!this.rtpInterval) {
          this.startRtpStream(this.currentCall);
        }
        this.emitState();
        this.emitInquiryEvent('asterisk.call.answered', this.currentCall, 'Up');
      }
      return;
    }

    if (req.method === 'CANCEL') {
      this.sendSimpleResponse(req, 200, 'OK', this.currentCall?.localTag || 'kcan');
      if (this.currentCall && this.currentCall.callId === callId) {
        this.finishCall('MISSED', 'Caller cancelled');
      }
      return;
    }

    if (req.method === 'UPDATE') {
      if (this.currentCall && this.currentCall.callId === callId) {
        const remoteSdp = parseSdpRemote(req.body);
        if (remoteSdp.ip && remoteSdp.port) {
          this.currentCall.remoteSdp = remoteSdp;
          this.currentCall.actualRemoteRtp = null;
        }
        const sdpReply = req.body?.includes('m=audio')
          ? this.buildSdp(this.currentCall.rtpPort, this.currentCall.held, this.currentCall)
          : '';
        this.sendSimpleResponse(req, 200, 'OK', this.currentCall.localTag, sdpReply);
      } else {
        this.sendSimpleResponse(req, 200, 'OK', 'kupd');
      }
      return;
    }

    if (req.method === 'INFO' || req.method === 'NOTIFY') {
      this.sendSimpleResponse(req, 200, 'OK', this.currentCall?.localTag || 'kinf');
      return;
    }

    if (req.method === 'BYE') {
      const byeReason = req.headers.reason ? `Remote party hung up (${req.headers.reason})` : 'Remote party hung up';
      this.sendSimpleResponse(req, 200, 'OK', this.currentCall?.localTag || 'kbye');
      if (this.currentCall && this.currentCall.callId === callId) {
        this.finishCall('ANSWERED', byeReason);
      }
    }
  }

  sendSimpleResponse(req, code, reason, localTag = '', sdpBody = '') {
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const toHeader = req.headers.to?.includes('tag=') || !localTag ? req.headers.to : `${req.headers.to};tag=${localTag}`;
    const lines = [
      `SIP/2.0 ${code} ${reason}`,
      ...req.viaList.map(v => `Via: ${v}`),
      `From: ${req.headers.from}`,
      `To: ${toHeader}`,
      `Call-ID: ${req.headers['call-id']}`,
      `CSeq: ${req.headers.cseq}`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      ...(sdpBody ? ['Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdpBody)}`] : ['Content-Length: 0']),
      '',
      sdpBody
    ];
    this.sendRaw(lines.join('\r\n'));
  }

  async makeCall(destination) {
    if (!this.registered || !this.pbxHost) {
      throw new Error('SIP extension is not registered yet');
    }
    if (this.currentCall) {
      throw new Error('Another call is already active');
    }
    const dest = String(destination || '').replace(/[^\d*#+a-zA-Z_-]/g, '').trim();
    if (!dest) throw new Error('Destination number or extension is required');

    const rtp = await this.allocateRtpSocket();
    const callId = `call-${this.ispId}-${Date.now()}@kashtrix`;
    const localTag = `kout${Date.now().toString(36)}`;

    this.currentCall = {
      callId,
      direction: 'outbound',
      remoteNumber: dest,
      remoteName: dest,
      state: 'CALLING',
      cseq: 1,
      fromTag: localTag,
      localTag,
      toTag: '',
      rtpSocket: rtp.socket,
      rtpPort: rtp.port,
      rtpSeq: 1,
      rtpTs: 160,
      rtpSsrc: crypto.randomBytes(4).readUInt32BE(0),
      muted: false,
      held: false,
      startedAt: new Date().toISOString()
    };

    this.sendInvite(this.currentCall);
    this.emitState();
    this.broadcast('sip.call.outgoing', this.getPublicState().activeCall);
    this.emitInquiryEvent('asterisk.call.start', this.currentCall, 'Calling');
    return this.getPublicState();
  }

  sendInvite(call, extraHeader = '') {
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const cseq = call.cseq++;
    call.lastInviteCSeq = cseq;
    call.branch = `z9hG4bK-inv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const sdp = this.buildSdp(call.rtpPort, call.held, call);
    const lines = [
      `INVITE sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=${call.branch};rport`,
      'Max-Forwards: 70',
      `From: "${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`,
      `To: <sip:${call.remoteNumber}@${this.pbxHost}>`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${cseq} INVITE`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      'Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO',
      'User-Agent: Kashtrix-SIP-Client/1.0',
      ...(extraHeader ? [extraHeader] : []),
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp
    ];
    this.sendRaw(lines.join('\r\n'));
  }

  sendAck(call, res) {
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const branch = `z9hG4bK-ack-${Date.now().toString(36)}`;
    const toHdr = res?.headers?.to || `<sip:${call.remoteNumber}@${this.pbxHost}>${call.toTag ? `;tag=${call.toTag}` : ''}`;
    const reqUri = (res?.statusCode === 200 && call.remoteContactUri) ? call.remoteContactUri : `sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort}`;
    const msg = [
      `ACK ${reqUri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=${branch};rport`,
      'Max-Forwards: 70',
      `From: "${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`,
      `To: ${toHdr}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.lastInviteCSeq || 1} ACK`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      'Content-Length: 0',
      '', ''
    ].join('\r\n');
    this.sendRaw(msg);
  }

  async answerCall() {
    const call = this.currentCall;
    if (!call || call.direction !== 'inbound' || call.state !== 'RINGING') {
      throw new Error('No incoming ringing call to answer');
    }
    const rtp = await this.allocateRtpSocket();
    call.rtpSocket = rtp.socket;
    call.rtpPort = rtp.port;
    call.rtpSeq = 1;
    call.rtpTs = 160;
    call.rtpSsrc = crypto.randomBytes(4).readUInt32BE(0);
    call.state = 'ANSWERING';

    const sdp = this.buildSdp(call.rtpPort, false, call);
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const toHeader = call.inviteHeaderTo?.includes('tag=') ? call.inviteHeaderTo : `${call.inviteHeaderTo};tag=${call.localTag}`;
    const resp = [
      'SIP/2.0 200 OK',
      ...call.viaList.map(v => `Via: ${v}`),
      `From: ${call.inviteHeaderFrom}`,
      `To: ${toHeader}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.inviteCSeq}`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp
    ].join('\r\n');
    this.sendRaw(resp);
    // Start RTP immediately so inbound audio punches NAT right away even before ACK arrives
    this.startRtpStream(call);
    this.emitState();
    this.emitInquiryEvent('asterisk.call.answered', call, 'Up');
    return this.getPublicState();
  }

  hangupCall() {
    const call = this.currentCall;
    if (!call) return this.getPublicState();
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;

    if (call.direction === 'inbound' && call.state === 'RINGING') {
      this.sendSimpleResponse(
        {
          viaList: call.viaList,
          headers: { from: call.inviteHeaderFrom, to: call.inviteHeaderTo, 'call-id': call.callId, cseq: call.inviteCSeq }
        },
        486,
        'Busy Here',
        call.localTag
      );
      this.finishCall('REJECTED', 'Call rejected');
      return this.getPublicState();
    }

    if (call.direction === 'outbound' && (call.state === 'CALLING' || call.state === 'RINGING')) {
      const msg = [
        `CANCEL sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
        `Via: SIP/2.0/UDP ${contactHost};branch=${call.branch};rport`,
        'Max-Forwards: 70',
        `From: "${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`,
        `To: <sip:${call.remoteNumber}@${this.pbxHost}>`,
        `Call-ID: ${call.callId}`,
        `CSeq: ${call.lastInviteCSeq || 1} CANCEL`,
        'Content-Length: 0',
        '', ''
      ].join('\r\n');
      this.sendRaw(msg);
      this.finishCall('CANCELLED', 'Call cancelled');
      return this.getPublicState();
    }

    // Established call -> send BYE
    const fromHdr = call.direction === 'outbound'
      ? `"${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`
      : `${call.inviteHeaderTo};tag=${call.localTag}`;
    const toHdr = call.direction === 'outbound'
      ? `<sip:${call.remoteNumber}@${this.pbxHost}>${call.toTag ? `;tag=${call.toTag}` : ''}`
      : call.inviteHeaderFrom;
    const msg = [
      `BYE sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=z9hG4bK-bye-${Date.now().toString(36)};rport`,
      'Max-Forwards: 70',
      `From: ${fromHdr}`,
      `To: ${toHdr}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.cseq++} BYE`,
      'Content-Length: 0',
      '', ''
    ].join('\r\n');
    this.sendRaw(msg);
    this.finishCall('ANSWERED', 'Call ended');
    return this.getPublicState();
  }

  sendDtmf(digit) {
    const call = this.currentCall;
    if (!call || call.state !== 'ESTABLISHED') throw new Error('No established call for DTMF');
    const clean = String(digit || '').trim().slice(0, 1);
    if (!/^[0-9*#A-D]$/i.test(clean)) throw new Error('Invalid DTMF digit');

    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const body = `Signal=${clean}\r\nDuration=160\r\n`;
    const fromHdr = call.direction === 'outbound'
      ? `"${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`
      : `${call.inviteHeaderTo};tag=${call.localTag}`;
    const toHdr = call.direction === 'outbound'
      ? `<sip:${call.remoteNumber}@${this.pbxHost}>${call.toTag ? `;tag=${call.toTag}` : ''}`
      : call.inviteHeaderFrom;

    const msg = [
      `INFO sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=z9hG4bK-info-${Date.now().toString(36)};rport`,
      'Max-Forwards: 70',
      `From: ${fromHdr}`,
      `To: ${toHdr}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.cseq++} INFO`,
      'Content-Type: application/dtmf-relay',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body
    ].join('\r\n');
    this.sendRaw(msg);
    return { sent: true, digit: clean };
  }

  setMute(muted) {
    if (!this.currentCall) throw new Error('No active call');
    this.currentCall.muted = Boolean(muted);
    if (this.currentCall.muted) {
      this.txPcmBuf = Buffer.alloc(0);
    }
    this.emitState();
    return this.getPublicState();
  }

  sendReInvite(call, held) {
    if (!call || call.state !== 'ESTABLISHED') return;
    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const sdp = this.buildSdp(call.rtpPort, Boolean(held), call);
    const fromHdr = call.direction === 'outbound'
      ? `"${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`
      : `${call.inviteHeaderTo};tag=${call.localTag}`;
    const toHdr = call.direction === 'outbound'
      ? `<sip:${call.remoteNumber}@${this.pbxHost}>${call.toTag ? `;tag=${call.toTag}` : ''}`
      : call.inviteHeaderFrom;

    const msg = [
      `INVITE sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=z9hG4bK-reinv-${Date.now().toString(36)};rport`,
      'Max-Forwards: 70',
      `From: ${fromHdr}`,
      `To: ${toHdr}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.cseq++} INVITE`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp
    ].join('\r\n');
    this.sendRaw(msg);
  }

  setHold(held) {
    if (!this.currentCall) throw new Error('No active call');
    const nextHeld = Boolean(held);
    this.currentCall.held = nextHeld;
    this.txPcmBuf = Buffer.alloc(0);
    this.sendReInvite(this.currentCall, nextHeld);
    this.emitState();
    return this.getPublicState();
  }

  transferCall(targetExtension) {
    const call = this.currentCall;
    if (!call || call.state !== 'ESTABLISHED') throw new Error('No established call to transfer');
    const target = String(targetExtension || '').trim();
    if (!target) throw new Error('Target extension is required');

    const contactHost = `${this.advertisedIp || this.localIp}:${this.advertisedPort || this.localPort}`;
    const fromHdr = call.direction === 'outbound'
      ? `"${this.displayName}" <sip:${this.extension}@${this.pbxHost}>;tag=${call.fromTag}`
      : `${call.inviteHeaderTo};tag=${call.localTag}`;
    const toHdr = call.direction === 'outbound'
      ? `<sip:${call.remoteNumber}@${this.pbxHost}>${call.toTag ? `;tag=${call.toTag}` : ''}`
      : call.inviteHeaderFrom;

    const msg = [
      `REFER sip:${call.remoteNumber}@${this.pbxHost}:${this.pbxPort} SIP/2.0`,
      `Via: SIP/2.0/UDP ${contactHost};branch=z9hG4bK-ref-${Date.now().toString(36)};rport`,
      'Max-Forwards: 70',
      `From: ${fromHdr}`,
      `To: ${toHdr}`,
      `Call-ID: ${call.callId}`,
      `CSeq: ${call.cseq++} REFER`,
      `Contact: <sip:${this.extension}@${contactHost}>`,
      `Refer-To: <sip:${target}@${this.pbxHost}>`,
      `Referred-By: <sip:${this.extension}@${this.pbxHost}>`,
      'Content-Length: 0',
      '', ''
    ].join('\r\n');
    this.sendRaw(msg);
    return { transferred: true, target };
  }

  allocateRtpSocket() {
    return new Promise((resolve) => {
      const sock = dgram.createSocket('udp4');
      sock.bind(0, () => {
        resolve({ socket: sock, port: sock.address().port });
      });
    });
  }

  async autoAnswerWithAi(callId, aiCfg = {}) {
    const call = this.currentCall;
    if (!call || call.callId !== callId || call.state !== 'RINGING') return;

    console.log(`🤖 [SIP ${this.ispId}] Auto-answering call ${callId} from ${call.remoteNumber} with Gemini Live AI`);
    call.aiHandled = true;
    call.aiStatus = 'connecting';
    await this.answerCall();

    const liveSvc =
      global.wsManager?.geminiLive ||
      global.wsManager?.geminiLiveService ||
      new (require('./gemini-live.service'))(global.wsManager, prisma);
    this.aiBridge = await liveSvc.startSipBridge({
      ispId: this.ispId,
      call,
      model: aiCfg.model,
      voice: aiCfg.voice,
      language: aiCfg.language,
      onAudio8k: (pcm8Buf) => {
        if (this.currentCall?.callId === callId && this.currentCall.aiHandled) {
          this.pushAiAudio(pcm8Buf);
        }
      },
      onInterrupted: () => {
        if (this.currentCall?.callId === callId && this.currentCall.aiHandled) {
          this.txPcmBuf = Buffer.alloc(0);
        }
      },
      onStatus: (st) => {
        if (this.currentCall?.callId === callId) {
          this.currentCall.aiStatus = st?.status || 'ready';
          this.emitState();
        }
        this.broadcast('sip.ai.status', { callId, ...st });
      },
      onTranscript: (tr) => {
        if (this.currentCall?.callId === callId && tr?.text && tr?.isFinal !== false) {
          if (!Array.isArray(this.currentCall.transcript)) this.currentCall.transcript = [];
          this.currentCall.transcript.push({
            role: tr.role || 'unknown',
            text: String(tr.text).trim(),
            at: new Date().toISOString(),
          });
          if (this.currentCall.transcript.length > 100) {
            this.currentCall.transcript = this.currentCall.transcript.slice(-100);
          }
        }
        this.broadcast('sip.ai.transcript', { callId, ...tr });
      },
      onHandoff: (handoff) => {
        if (this.currentCall?.callId === callId) {
          this.currentCall.handoffRequested = true;
          this.currentCall.handoffReason = handoff?.reason || 'Human assistance required';
          this.currentCall.handoffSummary = handoff?.intentSummary || '';
          this.currentCall.handoffCustomer = handoff?.customer || null;
          this.emitState();
        }
        this.broadcast('sip.ai.handoff', {
          callId,
          remoteNumber: call.remoteNumber,
          remoteName: call.remoteName,
          ...handoff
        });
      },
      onError: (msg) => {
        if (this.currentCall?.callId === callId) {
          this.currentCall.aiStatus = 'error';
          this.emitState();
        }
        this.broadcast('sip.ai.status', { callId, status: 'error', message: msg });
      }
    });
  }

  takeOverFromAi() {
    if (this.aiAutoAnswerTimer) {
      clearTimeout(this.aiAutoAnswerTimer);
      this.aiAutoAnswerTimer = null;
    }
    if (this.aiBridge) {
      try { this.aiBridge.stop(); } catch {}
      this.aiBridge = null;
    }
    this.txPcmBuf = Buffer.alloc(0);
    if (this.currentCall) {
      this.currentCall.aiHandled = false;
      this.currentCall.aiStatus = null;
      this.currentCall.handoffRequested = false;
      this.emitState();
      this.broadcast('sip.ai.status', { callId: this.currentCall.callId, status: 'taken_over' });
      this.broadcast('sip.ai.handoff.resolved', { callId: this.currentCall.callId, status: 'accepted' });
    }
    return this.getPublicState();
  }

  pushAiAudio(pcm8Buf) {
    if (!this.currentCall || this.currentCall.muted || this.currentCall.held) return;
    if (pcm8Buf?.length) {
      this.txPcmBuf = Buffer.concat([this.txPcmBuf, pcm8Buf]);
      // Allow up to ~10s buffered AI speech (160000 bytes at 8kHz 16-bit)
      const maxBytes = 160000;
      if (this.txPcmBuf.length > maxBytes) {
        this.txPcmBuf = this.txPcmBuf.subarray(this.txPcmBuf.length - maxBytes);
      }
    }
  }

  pushBrowserAudio(pcmBase64) {
    if (!this.currentCall || this.currentCall.muted || this.currentCall.held || this.currentCall.aiHandled) return;
    const buf = Buffer.from(pcmBase64, 'base64');
    if (buf.length) {
      this.txPcmBuf = Buffer.concat([this.txPcmBuf, buf]);
      // Cap jitter buffer to ~400ms (6400 bytes at 8kHz 16-bit)
      const maxBytes = 6400;
      if (this.txPcmBuf.length > maxBytes) {
        this.txPcmBuf = this.txPcmBuf.subarray(this.txPcmBuf.length - maxBytes);
      }
    }
  }

  startRtpStream(call) {
    if (!call?.rtpSocket) return;
    if (this.rtpInterval) clearInterval(this.rtpInterval);
    this.txPcmBuf = Buffer.alloc(0);
    call.rxPkts = call.rxPkts || 0;
    call.txPkts = call.txPkts || 0;
    console.log(`🎙️ [SIP ${this.ispId}] RTP media active: localPort=${call.rtpPort} advertised=${this.advertisedIp} -> remote=${call.remoteSdp?.ip}:${call.remoteSdp?.port}`);

    call.rtpSocket.removeAllListeners('message');
    call.rtpSocket.on('message', (pkt, rinfo) => {
      if (pkt.length <= 12) return;
      const pt = pkt[1] & 0x7f;
      if (pt !== 0 && pt !== 8) return; // PCMU (0) or PCMA (8)
      const csrcCount = pkt[0] & 0x0f;
      let headerLen = 12 + csrcCount * 4;
      // Handle RFC 3550 RTP header extension bit (X = 0x10)
      if ((pkt[0] & 0x10) !== 0 && pkt.length >= headerLen + 4) {
        const extLenWords = pkt.readUInt16BE(headerLen + 2);
        headerLen += 4 + extLenWords * 4;
      }
      if (pkt.length <= headerLen) return;

      // Track live remote RTP peer (handles symmetric NAT / bridge media shifts)
      if (rinfo?.address && rinfo?.port) {
        if (!call.actualRemoteRtp || call.actualRemoteRtp.ip !== rinfo.address || call.actualRemoteRtp.port !== rinfo.port) {
          call.actualRemoteRtp = { ip: rinfo.address, port: rinfo.port };
        }
      }

      call.rxPkts += 1;
      if (call.rxPkts === 1) {
        console.log(`🔊 [SIP ${this.ispId}] First RTP RX from ${rinfo?.address}:${rinfo?.port} pt=${pt} bytes=${pkt.length - headerLen}`);
        this.emitState();
      } else if (call.rxPkts % 50 === 0) {
        this.emitState();
      }

      const audioPayload = pkt.subarray(headerLen);
      const pcm = pt === 8 ? decodeAlawBuffer(audioPayload) : decodeMulawBuffer(audioPayload);
      if (this.aiBridge && this.currentCall?.aiHandled) {
        this.aiBridge.pushCallerAudio8k(pcm);
      }
      this.broadcast('sip.audio.rx', {
        callId: call.callId,
        pcmBase64: pcm.toString('base64')
      });
    });

    // Send 20ms (160 samples = 320 bytes Int16 PCM -> 160 bytes PCMU) packets
    const silence = Buffer.alloc(160, 0xff);
    this.rtpInterval = setInterval(() => {
      if (!this.currentCall || !call.rtpSocket) return;
      const target = call.actualRemoteRtp?.ip && call.actualRemoteRtp?.port
        ? call.actualRemoteRtp
        : call.remoteSdp;
      if (!target?.ip || !target?.port) return;

      let payload = silence;
      if (!call.muted && !call.held && this.txPcmBuf.length >= 320) {
        payload = encodeMulawBuffer(this.txPcmBuf.subarray(0, 320));
        this.txPcmBuf = this.txPcmBuf.subarray(320);
      }
      const hdr = Buffer.alloc(12);
      hdr[0] = 0x80; // V=2
      hdr[1] = 0x00; // PT=0 (PCMU)
      hdr.writeUInt16BE(call.rtpSeq & 0xffff, 2);
      hdr.writeUInt32BE(call.rtpTs >>> 0, 4);
      hdr.writeUInt32BE(call.rtpSsrc >>> 0, 8);
      call.rtpSeq = (call.rtpSeq + 1) & 0xffff;
      call.rtpTs = (call.rtpTs + 160) >>> 0;

      const rtpPkt = Buffer.concat([hdr, payload]);
      call.txPkts += 1;
      if (call.txPkts === 100 && call.rxPkts === 0) {
        this.emitState();
      }
      try {
        call.rtpSocket.send(rtpPkt, target.port, target.ip);
      } catch (_) {}
    }, 20);
    if (typeof this.rtpInterval.unref === 'function') this.rtpInterval.unref();
  }

  cleanupMedia() {
    if (this.aiAutoAnswerTimer) {
      clearTimeout(this.aiAutoAnswerTimer);
      this.aiAutoAnswerTimer = null;
    }
    if (this.aiBridge) {
      try { this.aiBridge.stop(); } catch {}
      this.aiBridge = null;
    }
    if (this.rtpInterval) {
      clearInterval(this.rtpInterval);
      this.rtpInterval = null;
    }
    this.txPcmBuf = Buffer.alloc(0);
    if (this.currentCall?.rtpSocket) {
      try { this.currentCall.rtpSocket.close(); } catch (_) {}
      this.currentCall.rtpSocket = null;
    }
  }

  finishCall(disposition, reason) {
    const call = this.currentCall;
    if (!call) return;
    console.log(`📞 [SIP ${this.ispId}] Call finished (${disposition}: ${reason}) rxPkts=${call.rxPkts || 0} txPkts=${call.txPkts || 0}`);
    this.cleanupMedia();
    const endedAt = new Date();
    const durationSec = call.answeredAt ? Math.max(1, Math.round((endedAt.getTime() - new Date(call.answeredAt).getTime()) / 1000)) : 0;
    const answered = Boolean(call.answeredAt || String(disposition || '').toUpperCase() === 'ANSWERED');
    const transcript = Array.isArray(call.transcript) ? call.transcript : [];
    const outcomeSummary = answered
      ? transcript.length > 0
        ? `Customer answered the call (${durationSec}s). Conversation transcript captured (${transcript.length} lines).`
        : `Customer answered the call (${durationSec}s), no AI voice transcript was captured.`
      : `Customer did NOT pick up the call (Disposition: ${disposition}${reason ? ` - ${reason}` : ''}, Duration: 0s). Ask user if they want to retry calling.`;

    const summary = {
      callId: call.callId,
      direction: call.direction,
      remoteNumber: call.remoteNumber,
      disposition,
      reason,
      answered,
      durationSec,
      transcript,
      outcomeSummary,
      startedAt: call.startedAt,
      endedAt: endedAt.toISOString()
    };
    this.recentCalls = [summary, ...this.recentCalls].slice(0, 20);
    this.currentCall = null;
    this.emitState();
    this.broadcast('sip.call.ended', summary);
    if (call.handoffRequested) {
      this.broadcast('sip.ai.handoff.resolved', { callId: call.callId, status: 'ended' });
    }
    this.emitInquiryEvent('asterisk.call.end', call, disposition);

    // Log into AsteriskCallLog table cleanly
    if (this.prisma?.asteriskCallLog?.create) {
      this.prisma.asteriskCallLog.create({
        data: {
          ispId: this.ispId,
          callid: call.callId,
          caller: call.direction === 'inbound' ? call.remoteNumber : this.extension,
          called: call.direction === 'inbound' ? this.extension : call.remoteNumber,
          direction: call.direction,
          status: disposition,
          duration: durationSec,
          startTime: new Date(call.startedAt),
          endTime: endedAt
        }
      }).catch(() => {});
    }
  }
}

class SipClientManager {
  constructor() {
    this.clients = new Map();
    this.prisma = null;
  }

  getClient(ispId) {
    const key = Number(ispId || 1);
    if (!this.clients.has(key)) {
      this.clients.set(key, new TenantSipClient(key, this.prisma));
    }
    const c = this.clients.get(key);
    if (this.prisma && !c.prisma) c.prisma = this.prisma;
    return c;
  }

  pushBrowserAudio(ispId, pcmBase64) {
    const c = this.clients.get(Number(ispId || 1));
    if (c) c.pushBrowserAudio(pcmBase64);
  }

  takeOverFromAi(ispId) {
    const c = this.clients.get(Number(ispId || 1));
    return c ? c.takeOverFromAi() : null;
  }

  async initializeFromDb(prisma) {
    this.prisma = prisma;
    try {
      const configs = await prisma.asteriskProvisioningConfig.findMany({ where: { enabled: true } }).catch(() => []);
      for (const cfg of configs) {
        const ispId = cfg.ispId;
        const adminUser = await prisma.user.findFirst({
          where: { ispId, isDeleted: false, yeastarExt: { not: null } },
          orderBy: { id: 'asc' },
          select: { id: true, name: true, yeastarExt: true }
        }).catch(() => null);
        const extNumber = adminUser?.yeastarExt || '1002';
        const ispService = await prisma.iSPService.findFirst({
          where: { ispId, service: { code: 'ASTERISK' }, isActive: true },
          include: { credentials: { where: { isActive: true, isDeleted: false } } }
        }).catch(() => null);
        const secretCred = ispService?.credentials?.find(c => c.key === `sip_ext_${extNumber}_secret`)?.value;
        if (cfg.pbxHost && extNumber && secretCred) {
          const client = this.getClient(ispId);
          client.prisma = prisma;
          await client.start({
            pbxHost: cfg.pbxHost,
            sipPort: cfg.sipPort || 5060,
            extension: extNumber,
            secret: secretCred,
            displayName: adminUser?.name || `Ext ${extNumber}`
          }).catch(err => console.error(`[SIP ${ispId}] Auto-register error:`, err.message));
        }
      }
    } catch (err) {
      console.error('[SIP Manager] Auto-init failed:', err.message);
    }
  }
}

let _manager = null;
function getSipClientManager() {
  if (!_manager) _manager = new SipClientManager();
  return _manager;
}

module.exports = { getSipClientManager, SipClientManager, TenantSipClient };

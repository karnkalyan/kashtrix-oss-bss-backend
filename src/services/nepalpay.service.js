const axios = require('axios');
const crypto = require('crypto');
const forge = require('node-forge');
const prisma = require('../../prisma/client.js');
const NEPALPAY_QR_CODE = 'NEPALPAY_QR';

function sanitizeAscii(value, maxLen) {
  return String(value || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatTlv(tag, value) {
  const str = String(value || '');
  const len = Buffer.byteLength(str, 'utf8').toString().padStart(2, '0');
  return `${tag}${len}${str}`;
}

function crc16Ccitt(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function formatLocalIsoDateTime(date = new Date()) {
  // Always format in Nepal Time (UTC+05:45) since Docker runs in UTC and NCHL expects local NPT without offset
  const npt = new Date(date.getTime() + (5 * 60 + 45) * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${npt.getUTCFullYear()}-${pad(npt.getUTCMonth() + 1)}-${pad(npt.getUTCDate())}T${pad(npt.getUTCHours())}:${pad(npt.getUTCMinutes())}:${pad(npt.getUTCSeconds())}`;
}

function normalizePemKey(rawPem) {
  if (!rawPem) return '';
  let pem = String(rawPem).trim().replace(/\\n/g, '\n');
  if (!pem.includes('BEGIN ')) {
    pem = `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----`;
  }
  return pem;
}

function extractPrivateKeyFromPfx(pfxBase64, pfxPassword) {
  if (!pfxBase64) return '';
  const cleanB64 = String(pfxBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const pfxDer = forge.util.decode64(cleanB64);
  const pfxAsn1 = forge.asn1.fromDer(pfxDer);
  const p12 = forge.pkcs12.pkcs12FromAsn1(pfxAsn1, false, String(pfxPassword || ''));

  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]
    || p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]
    || [];

  const bagWithKey = keyBags.find((b) => b && b.key);
  if (!bagWithKey || !bagWithKey.key) {
    throw new Error('No private key found inside NEPALPAY QR PFX certificate.');
  }
  return forge.pki.privateKeyToPem(bagWithKey.key);
}

class NepalPayQrClient {
  constructor(serviceRecord) {
    this.serviceRecord = serviceRecord;
    this.baseUrl = (serviceRecord?.baseUrl || '').replace(/\/+$/, '');
    this.config = serviceRecord?.config || {};
    const creds = {
      ...(this.config.defaultCredentials || this.config.credentials || this.config)
    };
    if (Array.isArray(serviceRecord?.credentials)) {
      for (const c of serviceRecord.credentials) {
        if (c?.key && c?.value !== undefined && c?.value !== null && String(c.value) !== '') {
          creds[c.key] = c.value;
        }
      }
    }

    this.merchantId = creds.merchant_id || creds.merchantId || '';
    this.merchantName = creds.merchant_name || creds.merchantName || '';
    this.merchantCategoryCode = String(creds.merchant_category_code || creds.merchantCategoryCode || '4814');
    this.merchantCountry = creds.merchant_country || creds.merchantCountry || 'NP';
    this.merchantCity = creds.merchant_city || creds.merchantCity || 'Kathmandu';
    this.merchantPostalCode = String(creds.merchant_postal_code || creds.merchantPostalCode || '44600');
    this.merchantLanguage = creds.merchant_language || creds.merchantLanguage || 'en';
    this.terminalId = creds.terminal_id || creds.terminalId || 'TERM01';
    this.acquirerId = creds.acquirer_id || creds.acquirerId || '';
    this.userId = creds.user_id || creds.userId || creds.username || '';
    this.username = creds.username || '';
    this.password = creds.password || '';
    this.privateKeyPem = creds.private_key_pem || creds.privateKeyPem || '';
    this.pfxBase64 = creds.pfx_base64 || creds.pfxBase64 || '';
    this.pfxPassword = creds.pfx_password || creds.pfxPassword || '';
    this.apiKey = creds.api_key || creds.apiKey || '';
    this.callbackSecretKey = creds.callback_secret_key || creds.callbackSecretKey || this.apiKey || '';
    this.callbackUsername = creds.callback_username || creds.callbackUsername || this.username || '';
    this.callbackPassword = creds.callback_password || creds.callbackPassword || this.password || '';
    this.generateQrPath = creds.generate_qr_path || creds.generateQrPath || '/qr/generateQR/gateway';
    this.statusCheckPath = creds.status_check_path || creds.statusCheckPath || '';
    this.wsBaseUrl = (creds.ws_base_url || creds.wsBaseUrl || 'wss://devws.nepalpay.com.np').replace(/\/+$/, '');
    this.wsPath = creds.ws_path || creds.wsPath || '/nqrws';
    this.wsUsername = creds.ws_username || creds.wsUsername || this.username || '';
    this.wsPublicKey = creds.ws_public_key || creds.wsPublicKey || '';
  }

  static async create(ispId) {
    const serviceRecord = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        isActive: true,
        isDeleted: false,
        service: { code: NEPALPAY_QR_CODE }
      },
      include: {
        service: true,
        credentials: { where: { isActive: true, isDeleted: false } }
      }
    });
    if (!serviceRecord) {
      throw new Error('NEPALPAY QR service is not enabled for this ISP.');
    }
    return new NepalPayQrClient(serviceRecord);
  }

  static async getServiceStatus(ispId) {
    const serviceRecord = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        isActive: true,
        isDeleted: false,
        service: { code: NEPALPAY_QR_CODE }
      },
      include: {
        service: true,
        credentials: { where: { isActive: true, isDeleted: false } }
      }
    });
    if (!serviceRecord) {
      return { enabled: false, configured: false };
    }
    const client = new NepalPayQrClient(serviceRecord);
    return {
      enabled: true,
      configured: Boolean(
        client.baseUrl &&
        client.merchantId &&
        client.merchantName &&
        client.username &&
        client.password &&
        (client.privateKeyPem || client.pfxBase64)
      )
    };
  }

  resolvePrivateKeyPem() {
    if (this.privateKeyPem) {
      return normalizePemKey(this.privateKeyPem);
    }
    if (this.pfxBase64) {
      return extractPrivateKeyFromPfx(this.pfxBase64, this.pfxPassword);
    }
    return '';
  }

  /**
   * Gateway_QR.pdf Token Generation:
   * acquirerId+","+merchantId+","+merchantCategoryCode+","+transactionCurrency+","+transactionAmount+","+billNumber+","+userId
   * Signed with SHA256withRSA and base64-encoded.
   */
  signGatewayToken({ transactionCurrency, transactionAmount, billNumber }) {
    const pem = this.resolvePrivateKeyPem();
    if (!pem) {
      throw new Error('NEPALPAY QR RSA private key (private_key_pem or pfx_base64) is not configured.');
    }
    const rawString = [
      this.acquirerId,
      this.merchantId,
      this.merchantCategoryCode,
      String(transactionCurrency),
      String(transactionAmount),
      String(billNumber),
      this.userId
    ].join(',');

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(rawString, 'utf8');
    signer.end();
    return signer.sign(pem, 'base64');
  }

  /**
   * Legacy / generic payload signer kept for backwards compatibility
   */
  signPayload(payloadString) {
    const pem = this.resolvePrivateKeyPem();
    if (!pem) return '';
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(payloadString);
    signer.end();
    return signer.sign(pem, 'base64');
  }

  /**
   * Verify NCHL Payment Posting Callback HTTP Basic Auth and HMAC-SHA256 signature.
   * Gateway_QR.pdf Section 1.2.1:
   * Signature Algorithm: HMAC-SHA256
   * Signature String: txnId + billNumber
   */
  verifyCallbackAuthAndSignature(headers = {}, body = {}) {
    if (this.callbackUsername || this.callbackPassword) {
      const authHeader = String(headers.authorization || headers.Authorization || '');
      if (!authHeader.startsWith('Basic ')) {
        return { ok: false, reason: 'Missing Basic Authorization header.' };
      }
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const sepIdx = decoded.indexOf(':');
      const user = sepIdx >= 0 ? decoded.slice(0, sepIdx) : decoded;
      const pass = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : '';
      if (user !== this.callbackUsername || pass !== this.callbackPassword) {
        return { ok: false, reason: 'Invalid Basic Auth credentials.' };
      }
    }

    const secretKeys = [...new Set([this.callbackSecretKey, this.apiKey].filter(Boolean))];
    if (secretKeys.length > 0) {
      const providedSig = String(body.signature || '').trim();
      if (!providedSig) {
        return { ok: false, reason: 'Missing callback signature.' };
      }
      const txnId = String(body.txnId || '');
      const billNumber = String(body.billNumber || '');
      const sigData = `${txnId}${billNumber}`;
      const matched = secretKeys.some((key) => {
        const expectedHex = crypto.createHmac('sha256', key).update(sigData, 'utf8').digest('hex');
        const expectedB64 = crypto.createHmac('sha256', key).update(sigData, 'utf8').digest('base64');
        const matchesHex =
          providedSig.length === expectedHex.length &&
          crypto.timingSafeEqual(Buffer.from(providedSig.toLowerCase()), Buffer.from(expectedHex.toLowerCase()));
        const matchesB64 =
          providedSig.length === expectedB64.length &&
          crypto.timingSafeEqual(Buffer.from(providedSig), Buffer.from(expectedB64));
        return matchesHex || matchesB64;
      });

      if (!matched) {
        return { ok: false, reason: 'Invalid HMAC-SHA256 callback signature.' };
      }
    }

    return { ok: true };
  }

  buildEmvCoDynamicQr({ amount, billNumber, traceId, purpose }) {
    const formattedAmount = Number(amount || 0).toFixed(2);
    const merchantInfo = formatTlv('00', 'NP.NCHL.MERCHANT') + formatTlv('01', this.merchantId);
    const additionalData =
      formatTlv('01', sanitizeAscii(billNumber, 19)) +
      formatTlv('05', sanitizeAscii(traceId, 25)) +
      formatTlv('07', sanitizeAscii(this.terminalId, 25)) +
      (purpose ? formatTlv('08', sanitizeAscii(purpose, 25)) : '');

    const payloadWithoutCrc =
      formatTlv('00', '01') +
      formatTlv('01', '12') +
      formatTlv('29', merchantInfo) +
      formatTlv('52', sanitizeAscii(this.merchantCategoryCode, 4)) +
      formatTlv('53', '524') +
      formatTlv('54', formattedAmount) +
      formatTlv('58', sanitizeAscii(this.merchantCountry || 'NP', 2)) +
      formatTlv('59', sanitizeAscii(this.merchantName, 25)) +
      formatTlv('60', sanitizeAscii(this.merchantCity || 'Kathmandu', 15)) +
      formatTlv('62', additionalData) +
      '6304';

    const crc = crc16Ccitt(payloadWithoutCrc);
    return `${payloadWithoutCrc}${crc}`;
  }

  async generateDynamicQr({ amount, billNumber, referenceLabel, purpose, expiresInMinutes = 15 }) {
    if (!this.baseUrl) {
      throw new Error('NEPALPAY QR Base URL is not configured.');
    }
    if (!this.merchantId || !this.merchantName) {
      throw new Error('NEPALPAY QR merchant_id and merchant_name are required.');
    }
    if (!this.username || !this.password) {
      throw new Error('NEPALPAY QR Basic Auth username and password are required.');
    }

    const numericAmount = Number(Number(amount || 0).toFixed(2));
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Transaction amount must be greater than 0.');
    }

    // NCHL Gateway QR requires billNumber / referenceLabel strictly below 20 characters (max 19)
    const cleanBill = sanitizeAscii(billNumber || `NP${Date.now().toString(36).toUpperCase()}`, 19);
    const cleanRef = sanitizeAscii(referenceLabel || cleanBill, 19);
    const transactionCurrency = 524;
    const expDate = new Date(Date.now() + expiresInMinutes * 60 * 1000);
    const qrExpirationDate = formatLocalIsoDateTime(expDate);

    // Must match the exact stringified JSON number NCHL parses (e.g. 1000 -> "1000", 11.5 -> "11.5")
    const token = this.signGatewayToken({
      transactionCurrency,
      transactionAmount: String(numericAmount),
      billNumber: cleanBill
    });

    const requestBody = {
      billNumber: cleanBill,
      referenceLabel: cleanRef,
      qrExpirationDate,
      merchantId: this.merchantId,
      merchantName: sanitizeAscii(this.merchantName, 25),
      merchantCategoryCode: this.merchantCategoryCode,
      merchantCountry: this.merchantCountry,
      merchantCity: this.merchantCity,
      merchantPostalCode: this.merchantPostalCode,
      merchantLanguage: this.merchantLanguage,
      transactionCurrency,
      transactionAmount: numericAmount,
      ...(purpose ? { purposeOfTransaction: sanitizeAscii(purpose, 50) } : {}),
      token
    };

    const cleanBase = String(this.baseUrl || '').replace(/\/+$/, '');
    const cleanPath = String(this.generateQrPath || '/qr/generateQR/gateway').trim();
    const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
    const url = cleanBase.endsWith(normalizedPath) ? cleanBase : `${cleanBase}${normalizedPath}`;
    const basicAuth = Buffer.from(`${this.username}:${this.password}`).toString('base64');

    let response;
    try {
      response = await axios.post(url, requestBody, {
        timeout: Number(this.config.timeout || 15000),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          'User-Agent': 'ISP-Billing-NepalPay/1.0',
          Authorization: `Basic ${basicAuth}`
        }
      });
    } catch (httpErr) {
      const status = httpErr?.response?.status;
      const errBody = httpErr?.response?.data;
      console.error('[NEPALPAY_QR] NCHL HTTP error:', { url, status, errBody });
      const code = errBody?.responseCode || '';
      const rawText = typeof errBody === 'string'
        ? errBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220)
        : '';
      const msg =
        errBody?.responseMessage ||
        errBody?.responseDescription ||
        errBody?.responseDesc ||
        errBody?.message ||
        errBody?.error_description ||
        errBody?.error ||
        rawText ||
        httpErr.message;
      throw new Error(`NCHL Gateway QR error${status ? ` (${status})` : ''}: ${code ? `${code} - ` : ''}${msg}`);
    }

    const resData = response.data || {};
    const ok =
      String(resData.responseCode || '') === '000' ||
      String(resData.responseStatus || '').toUpperCase() === 'SUCCESS';

    if (!ok || !resData.data?.qrString) {
      const msg = resData.responseMessage || resData.message || 'NCHL Gateway QR generation failed.';
      throw new Error(`${msg}${resData.responseCode ? ` (${resData.responseCode})` : ''}`);
    }

    return {
      qrString: resData.data.qrString,
      validationTraceId: resData.data.validationTraceId || cleanRef,
      billNumber: cleanBill,
      referenceLabel: cleanRef,
      qrExpirationDate,
      rawResponse: resData
    };
  }

  async checkTransactionStatus(traceId, billNumber) {
    if (!this.baseUrl || !this.statusCheckPath) {
      return null;
    }

    const cleanBase = String(this.baseUrl || '').replace(/\/+$/, '');
    const cleanPath = String(this.statusCheckPath || '').trim();
    const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
    const url = cleanBase.endsWith(normalizedPath) ? cleanBase : `${cleanBase}${normalizedPath}`;
    const basicAuth = Buffer.from(`${this.username}:${this.password}`).toString('base64');

    const payload = {
      merchantId: this.merchantId,
      validationTraceId: traceId,
      billNumber
    };

    const response = await axios.post(url, payload, {
      timeout: Number(this.config.timeout || 15000),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'ISP-Billing-NepalPay/1.0',
        Authorization: `Basic ${basicAuth}`
      }
    });

    const data = response.data || {};
    const statusStr = String(data.responseStatus || data.status || data.data?.status || '').toUpperCase();
    const codeStr = String(data.responseCode || '');
    const isPaid =
      ['SUCCESS', 'COMPLETED', 'PAID', 'SETTLED'].includes(statusStr) &&
      (!codeStr || codeStr === '000' || codeStr === '0');

    return {
      paid: isPaid,
      status: statusStr || 'PENDING',
      paymentRef: data.data?.txnId || data.txnId || data.transactionId || traceId,
      rawResponse: data
    };
  }
  encryptApiKeyWithPublicKey() {
    if (!this.apiKey || !this.wsPublicKey) return '';
    const rawKey = String(this.wsPublicKey).trim();
    const pemKey = rawKey.includes('BEGIN PUBLIC KEY')
      ? rawKey
      : `-----BEGIN PUBLIC KEY-----\n${rawKey.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
    const encrypted = crypto.publicEncrypt(
      { key: pemKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(String(this.apiKey), 'utf8')
    );
    return encrypted.toString('base64');
  }

  startQrWebSocketWatcher({ traceId, billNumber, wsId, onParsed, onCompleted, onFailed, timeoutMs = 10 * 60 * 1000 } = {}) {
    if ((!traceId && !billNumber) || !this.wsBaseUrl) return null;
    let WebSocketClient;
    try {
      WebSocketClient = require('ws');
    } catch {
      console.warn('[NEPALPAY_WS] ws package not available');
      return null;
    }

    const wsUrl = `${this.wsBaseUrl}${this.wsPath.startsWith('/') ? this.wsPath : `/${this.wsPath}`}`;
    const resolvedWsId = wsId || `ws_${traceId}_${Date.now()}`;
    let encryptedToken = '';
    try {
      encryptedToken = this.encryptApiKeyWithPublicKey();
    } catch (encErr) {
      console.warn('[NEPALPAY_WS] Public key token encryption failed:', encErr?.message || encErr);
    }

    const headers = {};
    if (encryptedToken) {
      headers['X-API-Token'] = encryptedToken;
      headers.token = encryptedToken;
    }

    let closed = false;
    let timer = null;
    let ws;
    try {
      ws = new WebSocketClient(wsUrl, { headers, handshakeTimeout: 10000 });
    } catch (err) {
      console.warn('[NEPALPAY_WS] Failed to initialize socket:', err?.message || err);
      return null;
    }

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      try {
        if (ws && ws.readyState === WebSocketClient.OPEN) ws.close();
      } catch {}
    };

    timer = setTimeout(cleanup, timeoutMs);
    if (timer.unref) timer.unref();

    const sendStompFrame = (command, frameHeaders = {}, body = '') => {
      const headerLines = Object.entries(frameHeaders).map(([k, v]) => `${k}:${v}`).join('\n');
      const frame = `${command}\n${headerLines}\n\n${body}\0`;
      ws.send(frame);
    };

    const requestId = String(billNumber || traceId);
    const txnRequestPayload = {
      merchant_id: String(this.merchantId || this.terminalId || ''),
      request_id: requestId,
      username: String(this.wsUsername || ''),
      api_token: encryptedToken || '',
      ws_id: resolvedWsId,
      channel: 'GWQR'
    };

    ws.on('open', () => {
      try {
        sendStompFrame('CONNECT', {
          'accept-version': '1.2,1.1,1.0',
          'heart-beat': '10000,10000'
        });
        console.log(`[NEPALPAY_WS] Handshake OK (${wsUrl}), sending STOMP CONNECT for traceId=${traceId}`);
      } catch (sendErr) {
        console.warn('[NEPALPAY_WS] Failed to send STOMP CONNECT:', sendErr?.message || sendErr);
      }
    });

    ws.on('message', async (raw) => {
      try {
        const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '')).replace(/\0+$/, '');
        if (!text.trim()) return;

        // Handle STOMP CONNECTED frame -> subscribe & send check-txn-status request
        if (text.startsWith('CONNECTED\n') || text.startsWith('CONNECTED\r\n')) {
          sendStompFrame('SUBSCRIBE', {
            id: `sub-${traceId}`,
            destination: '/user/nqrws/check-txn-status'
          });
          const bodyStr = JSON.stringify(txnRequestPayload);
          sendStompFrame('SEND', {
            destination: '/nqrws/check-txn-status',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(bodyStr, 'utf8')
          }, bodyStr);
          console.log(`[NEPALPAY_WS] STOMP subscribed & sent /nqrws/check-txn-status for traceId=${traceId}`);
          return;
        }

        // Extract JSON body from STOMP MESSAGE frame (or parse raw JSON directly)
        let jsonText = text;
        if (text.startsWith('MESSAGE\n') || text.startsWith('MESSAGE\r\n')) {
          const splitIdx = text.indexOf('\n\n') !== -1 ? text.indexOf('\n\n') + 2 : text.indexOf('\r\n\r\n') + 4;
          if (splitIdx > 1) jsonText = text.slice(splitIdx).trim();
        }
        if (!jsonText.startsWith('{') && !jsonText.startsWith('[')) return;

        console.log(`[NEPALPAY_WS] Frame (${requestId}):`, jsonText);
        const msg = JSON.parse(jsonText);
        const msgTxnId = msg?.txn_id || msg?.request_id;
        if (msgTxnId && String(msgTxnId) !== String(traceId) && String(msgTxnId) !== String(billNumber || '')) return;

        const statusUpper = String(msg?.status || '').trim().toUpperCase();
        const debitStatus = String(msg?.debit_status || '').trim();
        if (statusUpper === 'ENTR PARSED' || statusUpper.includes('PARSED') || statusUpper === 'ENTR') {
          if (typeof onParsed === 'function') await onParsed(msg);
        } else if (statusUpper === 'COMPLETED' || debitStatus === '000') {
          if (typeof onCompleted === 'function') await onCompleted(msg);
          cleanup();
        } else if (statusUpper === 'FAILED') {
          if (typeof onFailed === 'function') await onFailed(msg);
          cleanup();
        }
      } catch {
        // Ignore non-JSON heartbeat/ack frames
      }
    });

    ws.on('error', (err) => {
      console.warn(`[NEPALPAY_WS] Socket error (${traceId}):`, err?.message || err);
    });

    ws.on('close', () => {
      closed = true;
      if (timer) clearTimeout(timer);
    });

    return { close: cleanup };
  }

  async testConnection() {
    const pem = this.resolvePrivateKeyPem();
    if (!this.baseUrl || !this.merchantId || !this.username || !this.password || !pem) {
      return {
        connected: false,
        message: 'NEPALPAY QR configuration is incomplete (baseUrl, merchant_id, username, password, or private key/PFX missing).'
      };
    }
    return {
      connected: true,
      message: 'NEPALPAY QR credentials & certificate loaded successfully.'
    };
  }
}

module.exports = NepalPayQrClient;
module.exports.NepalPayQrClient = NepalPayQrClient;

const dgram = require('dgram');

// Minimal pure-Node BER encoder/decoder for SNMP v2c (UDP port 161)
function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeTlv(tag, valueBuf) {
  return Buffer.concat([Buffer.from([tag]), encodeLength(valueBuf.length), valueBuf]);
}

function encodeInt(num) {
  let n = Number(num) || 0;
  if (n === 0) return encodeTlv(0x02, Buffer.from([0]));
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  if (bytes[0] & 0x80) bytes.unshift(0x00);
  return encodeTlv(0x02, Buffer.from(bytes));
}

function encodeOctetString(str) {
  return encodeTlv(0x04, Buffer.from(String(str), 'utf8'));
}

function encodeOid(oidStr) {
  const parts = String(oidStr).replace(/^\./, '').split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val < 128) {
      bytes.push(val);
    } else {
      const sub = [];
      sub.unshift(val & 0x7f);
      val >>= 7;
      while (val > 0) {
        sub.unshift((val & 0x7f) | 0x80);
        val >>= 7;
      }
      bytes.push(...sub);
    }
  }
  return encodeTlv(0x06, Buffer.from(bytes));
}

function buildSnmpPacket({ community = 'public', requestId = 1, pduType = 0xa0, oids = [] }) {
  const varbinds = Buffer.concat(
    oids.map(oid => encodeTlv(0x30, Buffer.concat([encodeOid(oid), encodeTlv(0x05, Buffer.alloc(0))])))
  );
  const pdu = encodeTlv(
    pduType,
    Buffer.concat([
      encodeInt(requestId),
      encodeInt(0), // error-status
      encodeInt(0), // error-index
      encodeTlv(0x30, varbinds)
    ])
  );
  return encodeTlv(
    0x30,
    Buffer.concat([
      encodeInt(1), // SNMP v2c
      encodeOctetString(community),
      pdu
    ])
  );
}

function readLength(buf, offset) {
  const first = buf[offset];
  if ((first & 0x80) === 0) return { len: first, next: offset + 1 };
  const count = first & 0x7f;
  let len = 0;
  for (let i = 0; i < count; i++) {
    len = (len << 8) | buf[offset + 1 + i];
  }
  return { len, next: offset + 1 + count };
}

function decodeOid(buf) {
  if (!buf.length) return '';
  const first = buf[0];
  const parts = [Math.floor(first / 40), first % 40];
  let val = 0;
  for (let i = 1; i < buf.length; i++) {
    val = (val << 7) | (buf[i] & 0x7f);
    if ((buf[i] & 0x80) === 0) {
      parts.push(val);
      val = 0;
    }
  }
  return parts.join('.');
}

function decodeInt(buf) {
  if (!buf.length) return 0;
  let val = (buf[0] & 0x80) ? -1 : 0;
  for (let i = 0; i < buf.length; i++) {
    val = (val << 8) | buf[i];
  }
  return val;
}

function decodeValue(tag, valBuf, rawOctets = false) {
  switch (tag) {
    case 0x02: // INTEGER
    case 0x41: // Counter32
    case 0x42: // Gauge32
    case 0x43: // TimeTicks
      return decodeInt(valBuf);
    case 0x04: // OCTET STRING
      if (rawOctets) return Buffer.from(valBuf);
      return formatOctetString(valBuf);
    case 0x05: // NULL
      return null;
    case 0x06: // OID
      return decodeOid(valBuf);
    case 0x40: // IpAddress
      return Array.from(valBuf).join('.');
    case 0x80: // noSuchObject
    case 0x81: // noSuchInstance
    case 0x82: // endOfMibView
      return undefined;
    default:
      return valBuf.toString('hex');
  }
}

function isPrintableAsciiBuffer(buf) {
  if (!buf || !buf.length) return false;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) continue;
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

function formatOctetString(valBuf) {
  if (!valBuf || !valBuf.length) return '';
  if (isPrintableAsciiBuffer(valBuf)) {
    return valBuf.toString('utf8').replace(/\0/g, '').trim();
  }
  // 8-byte GPON SN: first 4 ASCII vendor bytes + 4 binary hex bytes (e.g. HWTC1234ABCD)
  if (valBuf.length === 8 && isPrintableAsciiBuffer(valBuf.slice(0, 4))) {
    return `${valBuf.slice(0, 4).toString('ascii')}${valBuf.slice(4).toString('hex').toUpperCase()}`;
  }
  // 6-byte MAC address
  if (valBuf.length === 6) {
    return Array.from(valBuf).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  }
  return valBuf.toString('hex').toUpperCase();
}

function formatOntSerialValue(val) {
  if (Buffer.isBuffer(val)) {
    if (val.length === 8 && isPrintableAsciiBuffer(val.slice(0, 4))) {
      return `${val.slice(0, 4).toString('ascii')}${val.slice(4).toString('hex').toUpperCase()}`;
    }
    if (val.length === 6) {
      return Array.from(val).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
    }
    if (isPrintableAsciiBuffer(val)) {
      return val.toString('utf8').replace(/\0/g, '').trim();
    }
    return val.toString('hex').toUpperCase();
  }
  return String(val || '').trim();
}

function normalizeSnmpOpticalPower(rawVal, scale = 0.01) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return null;
  // Filter vendor sentinel values like 0x7fffffff, 2147483647, -2147483648, 32767
  if (Math.abs(n) >= 100000 || n === 32767 || n === -32768) return null;
  let effectiveScale = scale;
  if (scale === 0.1 && Math.abs(n) > 400) {
    effectiveScale = 0.01;
  }
  const dbm = Math.round(n * effectiveScale * 100) / 100;
  if (dbm < -50 || dbm > 20) return null;
  return dbm;
}

function normalizeSnmpDistance(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0 || n >= 200000 || n === 65535) return null;
  return Math.round(n);
}

function normalizeSnmpTemperature(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || Math.abs(n) >= 100000 || n === 32767) return null;
  // Huawei/BDCOM report either 1 C or 1/256 C or 0.1 C
  let temp = n;
  if (Math.abs(n) > 256) temp = n / 256;
  else if (Math.abs(n) > 120) temp = n * 0.1;
  temp = Math.round(temp * 10) / 10;
  if (temp < -40 || temp > 120) return null;
  return temp;
}

function normalizeSnmpVoltage(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0 || n >= 100000) return null;
  // Often reported in mV (e.g. 3300) or 10mV (330) or 0.1mV
  const volts = n > 1000 ? n / 1000 : (n > 100 ? n / 100 : n);
  return `${volts.toFixed(2)} V`;
}

function normalizeSnmpCurrent(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0 || n >= 100000) return null;
  const ma = n > 500 ? n / 100 : n;
  return `${ma.toFixed(1)} mA`;
}

function decodeHuaweiIfIndex(ifIndex) {
  const idx = Number(ifIndex);
  if (!Number.isFinite(idx) || idx <= 0) return null;
  // Standard Huawei MA5600/MA5608T/MA5800 GPON ifIndex: 0xFA000000 | (frame << 19) | (slot << 13) | (port << 8)
  if (((idx >>> 24) & 0xff) === 0xfa) {
    const frame = (idx >>> 19) & 0x1f;
    const slot = (idx >>> 13) & 0x3f;
    const port = (idx >>> 8) & 0x1f;
    return `${frame}/${slot}/${port}`;
  }
  return null;
}

function normalizeHuaweiOltRxPower(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || Math.abs(n) >= 100000 || n === 32767 || n === -32768) return null;
  // Huawei .51.1.6 reports (dBm * 100) + 10000 (e.g. 7800 => -22.00 dBm), or signed 0.01 dBm on newer firmware
  const dbm = n > 2000 && n < 20000 ? Math.round(((n - 10000) / 100) * 100) / 100 : Math.round(n * 0.01 * 100) / 100;
  if (dbm < -50 || dbm > 20) return null;
  return dbm;
}

function extractPortFromIfDescr(descr, fallback, ifIndex = null) {
  if (descr) {
    const m = String(descr).match(/(\d+\/\d+\/\d+(?::\d+)?)/);
    if (m) return m[1];
  }
  const decoded = decodeHuaweiIfIndex(ifIndex);
  if (decoded) return decoded;
  if (descr && String(descr).trim().length <= 24) return String(descr).trim();
  return fallback;
}

function parseSnmpResponse(buf) {
  let pos = 0;
  if (buf[pos] !== 0x30) throw new Error('Invalid SNMP response');
  pos++;
  let { next } = readLength(buf, pos);
  pos = next;

  // version
  if (buf[pos] !== 0x02) throw new Error('Invalid SNMP version');
  pos++;
  ({ len: vLen, next } = readLength(buf, pos));
  pos = next + vLen;

  // community
  if (buf[pos] !== 0x04) throw new Error('Invalid SNMP community');
  pos++;
  ({ len: cLen, next } = readLength(buf, pos));
  pos = next + cLen;

  // PDU
  pos++;
  ({ next } = readLength(buf, pos));
  pos = next;

  // requestId
  pos++;
  ({ len: rLen, next } = readLength(buf, pos));
  const requestId = decodeInt(buf.slice(next, next + rLen));
  pos = next + rLen;

  // errorStatus
  pos++;
  ({ len: eLen, next } = readLength(buf, pos));
  const errorStatus = decodeInt(buf.slice(next, next + eLen));
  pos = next + eLen;

  // errorIndex
  pos++;
  ({ len: eiLen, next } = readLength(buf, pos));
  pos = next + eiLen;

  // varbind list
  if (buf[pos] !== 0x30) throw new Error('Invalid varbind list');
  pos++;
  const { len: vbListLen, next: vbStart } = readLength(buf, pos);
  pos = vbStart;
  const vbEnd = vbStart + vbListLen;

  const results = [];
  while (pos < vbEnd) {
    if (buf[pos] !== 0x30) break;
    pos++;
    const { len: vbLen, next: vbBody } = readLength(buf, pos);
    pos = vbBody;

    // OID
    pos++;
    const { len: oLen, next: oBody } = readLength(buf, pos);
    const oid = decodeOid(buf.slice(oBody, oBody + oLen));
    pos = oBody + oLen;

    // Value
    const valTag = buf[pos++];
    const { len: valLen, next: valBody } = readLength(buf, pos);
    const rawBuf = buf.slice(valBody, valBody + valLen);
    const value = decodeValue(valTag, rawBuf);
    pos = vbBody + vbLen;

    results.push({ oid, tag: valTag, value, rawBuf: valTag === 0x04 ? Buffer.from(rawBuf) : undefined });
  }

  return { requestId, errorStatus, results };
}

function sendSnmpRequest(host, community, oids, { pduType = 0xa0, port = 161, timeout = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const requestId = Math.floor(Math.random() * 0x7fffffff);
    const packet = buildSnmpPacket({ community, requestId, pduType, oids });
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { socket.close(); } catch {}
        reject(new Error(`SNMP timeout (${timeout}ms) for ${host}:${port}`));
      }
    }, timeout);

    socket.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch {}
        reject(err);
      }
    });

    socket.on('message', (msg) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { socket.close(); } catch {}
        try {
          resolve(parseSnmpResponse(msg));
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    });

    socket.send(packet, 0, packet.length, port, host);
  });
}

async function snmpGet(host, community, oids, options = {}) {
  const resp = await sendSnmpRequest(host, community, oids, { ...options, pduType: 0xa0 });
  const map = {};
  for (const r of resp.results) {
    if (r.value !== undefined) map[r.oid] = r.value;
  }
  return map;
}

async function snmpWalk(host, community, baseOid, options = {}) {
  const maxRows = options.maxRows || 256;
  const rows = [];
  let currentOid = baseOid;
  for (let i = 0; i < maxRows; i++) {
    const resp = await sendSnmpRequest(host, community, [currentOid], { ...options, pduType: 0xa1 });
    if (resp.errorStatus && resp.errorStatus !== 0) break;
    const item = resp.results[0];
    if (!item || item.value === undefined || !item.oid.startsWith(`${baseOid}.`)) break;
    if (item.oid === currentOid) break;
    rows.push({ oid: item.oid, suffix: item.oid.slice(baseOid.length + 1), value: item.value, rawBuf: item.rawBuf });
    currentOid = item.oid;
  }
  return rows;
}

function formatTimeticks(ticks) {
  const totalSec = Math.floor(Number(ticks || 0) / 100);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  return `${days}d ${hours}h ${mins}m`;
}

async function fetchOltSystemInfoViaSnmp(olt) {
  const host = String(olt.ipAddress || olt.sshHost || '').trim();
  if (!host) throw new Error('OLT IP address is required for SNMP');
  if (olt.snmpEnabled === false) {
    throw new Error('SNMP is disabled on this OLT. Enable SNMP under Management configuration.');
  }
  const community = String(olt.snmpCommunity || 'public').trim() || 'public';
  const port = Number(olt.snmpPort) || 161;

  // Query each core scalar individually inside multi-OID get, falling back to single OIDs if agent rejects one
  const oids = [
    '1.3.6.1.2.1.1.1.0', // sysDescr
    '1.3.6.1.2.1.1.2.0', // sysObjectID
    '1.3.6.1.2.1.1.3.0', // sysUpTime
    '1.3.6.1.2.1.1.4.0', // sysContact
    '1.3.6.1.2.1.1.5.0', // sysName
    '1.3.6.1.2.1.1.6.0', // sysLocation
    '1.3.6.1.2.1.2.1.0'  // ifNumber
  ];

  let data = await snmpGet(host, community, oids, { port, timeout: 4000 });
  if (!Object.keys(data).length) {
    // Retry core sysDescr & sysName individually in case agent returned noSuchName on sysContact/sysLocation
    const fallbacks = await Promise.all(
      ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0'].map(oid =>
        snmpGet(host, community, [oid], { port, timeout: 3000 }).catch(() => ({}))
      )
    );
    data = Object.assign({}, ...fallbacks);
  }

  if (!Object.keys(data).length) {
    throw new Error(`No SNMP data returned from ${host}:${port} (verify community "${community}" and UDP ${port} access)`);
  }

  const [ifDescrs, ifNames, ifStatuses] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.2.1.2.2.1.2', { port, timeout: 3500, maxRows: 256 }).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.2.1.31.1.1.1.1', { port, timeout: 3500, maxRows: 256 }).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.2.1.2.2.1.8', { port, timeout: 3500, maxRows: 256 }).catch(() => [])
  ]);

  const nameMap = new Map(ifNames.map(n => [n.suffix, String(n.value || '').trim()]));
  const statusMap = new Map(ifStatuses.map(s => [s.suffix, Number(s.value) === 1 ? 'up' : 'down']));
  const interfaces = ifDescrs.map(d => ({
    index: d.suffix,
    name: nameMap.get(d.suffix) || String(d.value),
    descr: String(d.value),
    status: statusMap.get(d.suffix) || 'unknown'
  }));

  return {
    sysDescr: data['1.3.6.1.2.1.1.1.0'] || null,
    sysObjectId: data['1.3.6.1.2.1.1.2.0'] || null,
    uptime: data['1.3.6.1.2.1.1.3.0'] !== undefined ? formatTimeticks(data['1.3.6.1.2.1.1.3.0']) : null,
    sysContact: data['1.3.6.1.2.1.1.4.0'] || null,
    sysName: data['1.3.6.1.2.1.1.5.0'] || null,
    sysLocation: data['1.3.6.1.2.1.1.6.0'] || null,
    ifNumber: data['1.3.6.1.2.1.2.1.0'] !== undefined ? Number(data['1.3.6.1.2.1.2.1.0']) : interfaces.length,
    interfaces
  };
}

async function fetchHuaweiOntsViaSnmp(host, community, port, ifDescrByIndex) {
  // Run walks in small batches (2-3 at a time) so Huawei MA5600/MA5608T SNMP rate-limiter never drops packets
  const opts = { port, timeout: 8000, maxRows: 4096 };
  const [snRows, statusRows, descRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.15', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.9', opts).catch(() => [])
  ]);
  if (!snRows.length) return [];

  const [distRows, rxRows, txRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.20', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.4', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.5', opts).catch(() => [])
  ]);

  const [oltRxRows, tempRows, ctrlFlagRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.6', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.1', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.10', opts).catch(() => [])
  ]);

  const [voltRows, currRows, lineProfRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.2', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.51.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.7', opts).catch(() => [])
  ]);

  const [srvProfRows, lastUpRows, lastDownRows, lastCauseRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.43.1.8', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.22', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.23', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.2011.6.128.1.1.2.46.1.24', opts).catch(() => [])
  ]);

  const descMap = new Map(descRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const lineProfMap = new Map(lineProfRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const srvProfMap = new Map(srvProfRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const ctrlMap = new Map(ctrlFlagRows.map(r => [r.suffix, Number(r.value) === 1 ? 'active' : 'deactivated']));
  const stMap = new Map(statusRows.map(r => [r.suffix, Number(r.value) === 1 ? 'online' : 'offline']));
  const distMap = new Map(distRows.map(r => [r.suffix, normalizeSnmpDistance(r.value)]));
  const upMap = new Map(lastUpRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const downMap = new Map(lastDownRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const causeMap = new Map(lastCauseRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const tempMap = new Map(tempRows.map(r => [r.suffix, normalizeSnmpTemperature(r.value)]));
  const voltMap = new Map(voltRows.map(r => [r.suffix, normalizeSnmpVoltage(r.value)]));
  const currMap = new Map(currRows.map(r => [r.suffix, normalizeSnmpCurrent(r.value)]));
  const rxMap = new Map(rxRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.01)]));
  const txMap = new Map(txRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.01)]));
  const oltRxMap = new Map(oltRxRows.map(r => [r.suffix, normalizeHuaweiOltRxPower(r.value)]));

  const onts = [];
  for (const r of snRows) {
    const parts = r.suffix.split('.');
    const ontId = String(parts[parts.length - 1] || '0');
    const ifIndex = parts[0];
    const ifLabel = ifDescrByIndex.get(ifIndex);
    const servicePort = extractPortFromIfDescr(ifLabel, parts.slice(0, -1).join('/') || '0/0/0', ifIndex);
    const sn = formatOntSerialValue(r.rawBuf || r.value);
    if (!sn) continue;

    const rxPower = rxMap.get(r.suffix) ?? null;
    const txPower = txMap.get(r.suffix) ?? null;
    const oltRxPower = oltRxMap.get(r.suffix) ?? null;
    const temperature = tempMap.get(r.suffix) ?? null;
    const voltage = voltMap.get(r.suffix) || null;
    const current = currMap.get(r.suffix) || null;
    const distance = distMap.get(r.suffix) ?? null;

    onts.push({
      ontId,
      serialNumber: sn,
      servicePort: String(servicePort),
      description: descMap.get(r.suffix) || null,
      status: stMap.get(r.suffix) || 'offline',
      controlFlag: ctrlMap.get(r.suffix) || 'active',
      distance,
      rxPower,
      txPower,
      oltRxPower,
      temperature,
      voltage,
      current,
      lastUpTime: upMap.get(r.suffix) || null,
      lastDownTime: downMap.get(r.suffix) || null,
      lastDownCause: causeMap.get(r.suffix) || null,
      lineProfileName: lineProfMap.get(r.suffix) || null,
      serviceProfileName: srvProfMap.get(r.suffix) || null,
      opticalDiagnostics: {
        rx_power: rxPower !== null ? `${rxPower} dBm` : null,
        tx_power: txPower !== null ? `${txPower} dBm` : null,
        olt_rx_power: oltRxPower !== null ? `${oltRxPower} dBm` : null,
        temperature: temperature !== null ? `${temperature} C` : null,
        voltage,
        current,
        distance: distance !== null ? `${distance} m` : null
      }
    });
  }
  return onts;
}

async function fetchBdcomEponOntsViaSnmp(host, community, port, ifDescrByIndex) {
  const opts = { port, timeout: 5000, maxRows: 4096 };
  const [
    macRows,
    vendorRows,
    modelRows,
    statusRows,
    distRows,
    causeRows,
    tempRows,
    voltRows,
    currRows,
    rxRows,
    txRows,
    oltRxRows,
    aliasRows
  ] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.1', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.2', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.26', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.27', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.1.1.31', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.2', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.4', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.5', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.6', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.101.10.5.1.7', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.2.1.31.1.1.1.18', opts).catch(() => [])
  ]);

  const vendorMap = new Map(vendorRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const modelMap = new Map(modelRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const stMap = new Map(statusRows.map(r => [r.suffix, Number(r.value) === 3 || Number(r.value) === 1 ? 'online' : 'offline']));
  const distMap = new Map(distRows.map(r => [r.suffix, normalizeSnmpDistance(r.value)]));
  const causeMap = new Map(causeRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const tempMap = new Map(tempRows.map(r => [r.suffix, normalizeSnmpTemperature(r.value)]));
  const voltMap = new Map(voltRows.map(r => [r.suffix, normalizeSnmpVoltage(r.value)]));
  const currMap = new Map(currRows.map(r => [r.suffix, normalizeSnmpCurrent(r.value)]));
  const rxMap = new Map(rxRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.1)]));
  const txMap = new Map(txRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.1)]));
  const oltRxMap = new Map(oltRxRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.1)]));
  const aliasMap = new Map(aliasRows.map(r => [r.suffix, String(r.value || '').trim()]));

  const onts = [];
  macRows.forEach((r, idx) => {
    const sn = formatOntSerialValue(r.rawBuf || r.value);
    if (!sn) return;
    const parts = r.suffix.split('.');
    const ifLabel = ifDescrByIndex.get(String(r.suffix)) || ifDescrByIndex.get(String(parts[0]));
    const servicePort = extractPortFromIfDescr(ifLabel, r.suffix);

    const rxPower = rxMap.get(r.suffix) ?? null;
    const txPower = txMap.get(r.suffix) ?? null;
    const oltRxPower = oltRxMap.get(r.suffix) ?? null;
    const temperature = tempMap.get(r.suffix) ?? null;
    const voltage = voltMap.get(r.suffix) || null;
    const current = currMap.get(r.suffix) || null;
    const distance = distMap.get(r.suffix) ?? null;

    onts.push({
      ontId: String(parts[parts.length - 1] || (idx + 1)),
      serialNumber: sn,
      macAddress: sn.includes(':') ? sn : null,
      vendor: vendorMap.get(r.suffix) || null,
      model: modelMap.get(r.suffix) || null,
      description: aliasMap.get(r.suffix) || null,
      servicePort: String(servicePort),
      status: stMap.get(r.suffix) || 'offline',
      controlFlag: 'active',
      distance,
      rxPower,
      txPower,
      oltRxPower,
      temperature,
      voltage,
      current,
      lastDownCause: causeMap.get(r.suffix) || null,
      opticalDiagnostics: {
        rx_power: rxPower !== null ? `${rxPower} dBm` : null,
        tx_power: txPower !== null ? `${txPower} dBm` : null,
        olt_rx_power: oltRxPower !== null ? `${oltRxPower} dBm` : null,
        temperature: temperature !== null ? `${temperature} C` : null,
        voltage,
        current,
        distance: distance !== null ? `${distance} m` : null
      }
    });
  });
  return onts;
}

async function fetchBdcomGponOntsViaSnmp(host, community, port, ifDescrByIndex) {
  const opts = { port, timeout: 5000, maxRows: 4096 };
  const [snRows, descRows, statusRows, distRows, rxRows, txRows, tempRows] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.1.1.4', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.1.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.1.1.14', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.1.1.33', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.4.1.2', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.4.1.3', opts).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.4.1.3320.10.3.4.1.5', opts).catch(() => [])
  ]);

  const descMap = new Map(descRows.map(r => [r.suffix, String(r.value || '').trim()]));
  const stMap = new Map(statusRows.map(r => [r.suffix, Number(r.value) === 1 || Number(r.value) === 3 ? 'online' : 'offline']));
  const distMap = new Map(distRows.map(r => [r.suffix, normalizeSnmpDistance(r.value)]));
  const rxMap = new Map(rxRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.1)]));
  const txMap = new Map(txRows.map(r => [r.suffix, normalizeSnmpOpticalPower(r.value, 0.1)]));
  const tempMap = new Map(tempRows.map(r => [r.suffix, normalizeSnmpTemperature(r.value)]));

  const onts = [];
  snRows.forEach((r, idx) => {
    const sn = formatOntSerialValue(r.rawBuf || r.value);
    if (!sn) return;
    const parts = r.suffix.split('.');
    const ifLabel = ifDescrByIndex.get(String(r.suffix)) || ifDescrByIndex.get(String(parts[0]));
    const servicePort = extractPortFromIfDescr(ifLabel, r.suffix);
    const rxPower = rxMap.get(r.suffix) ?? null;
    const txPower = txMap.get(r.suffix) ?? null;
    const temperature = tempMap.get(r.suffix) ?? null;
    const distance = distMap.get(r.suffix) ?? null;

    onts.push({
      ontId: String(parts[parts.length - 1] || (idx + 1)),
      serialNumber: sn,
      description: descMap.get(r.suffix) || null,
      servicePort: String(servicePort),
      status: stMap.get(r.suffix) || 'offline',
      controlFlag: 'active',
      distance,
      rxPower,
      txPower,
      temperature,
      opticalDiagnostics: {
        rx_power: rxPower !== null ? `${rxPower} dBm` : null,
        tx_power: txPower !== null ? `${txPower} dBm` : null,
        temperature: temperature !== null ? `${temperature} C` : null,
        distance: distance !== null ? `${distance} m` : null
      }
    });
  });
  return onts;
}

async function fetchOntsViaSnmp(olt) {
  const host = String(olt.ipAddress || olt.sshHost || '').trim();
  if (!host) throw new Error('OLT IP address is required for SNMP');
  if (olt.snmpEnabled === false) {
    throw new Error('SNMP is disabled on this OLT. Enable SNMP under Management configuration.');
  }
  const community = String(olt.snmpCommunity || 'public').trim() || 'public';
  const port = Number(olt.snmpPort) || 161;
  const isHuawei = /huawei/i.test(String(olt.vendor || ''));

  const [ifNames, ifDescrs] = await Promise.all([
    snmpWalk(host, community, '1.3.6.1.2.1.31.1.1.1.1', { port, timeout: 4000, maxRows: 1024 }).catch(() => []),
    snmpWalk(host, community, '1.3.6.1.2.1.2.2.1.2', { port, timeout: 4000, maxRows: 1024 }).catch(() => [])
  ]);
  const ifDescrByIndex = new Map();
  for (const r of ifDescrs) ifDescrByIndex.set(String(r.suffix), String(r.value || '').trim());
  for (const r of ifNames) {
    const v = String(r.value || '').trim();
    if (v) ifDescrByIndex.set(String(r.suffix), v);
  }

  if (isHuawei) {
    const huaweiOnts = await fetchHuaweiOntsViaSnmp(host, community, port, ifDescrByIndex);
    if (huaweiOnts.length > 0) return huaweiOnts;
  }

  // Try BDCOM EPON, then BDCOM GPON, then Huawei fallback if vendor wasn't explicitly set
  const bdcomEpon = await fetchBdcomEponOntsViaSnmp(host, community, port, ifDescrByIndex);
  if (bdcomEpon.length > 0) return bdcomEpon;

  const bdcomGpon = await fetchBdcomGponOntsViaSnmp(host, community, port, ifDescrByIndex);
  if (bdcomGpon.length > 0) return bdcomGpon;

  if (!isHuawei) {
    const huaweiFallback = await fetchHuaweiOntsViaSnmp(host, community, port, ifDescrByIndex);
    if (huaweiFallback.length > 0) return huaweiFallback;
  }

  return [];
}

async function fetchOntDetailsViaSnmp(olt, serialNumber, ontId = null) {
  const allOnts = await fetchOntsViaSnmp(olt);
  const cleanSn = String(serialNumber || '').trim().toUpperCase();
  const cleanOntId = ontId !== null && ontId !== undefined ? String(ontId).trim() : null;
  return (
    allOnts.find(item => String(item.serialNumber || '').trim().toUpperCase() === cleanSn) ||
    (cleanOntId ? allOnts.find(item => String(item.ontId || '').trim() === cleanOntId) : null) ||
    null
  );
}

module.exports = {
  snmpGet,
  snmpWalk,
  fetchOltSystemInfoViaSnmp,
  fetchOntsViaSnmp,
  fetchOntDetailsViaSnmp
};

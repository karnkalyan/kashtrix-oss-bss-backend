const { NodeSSH } = require('node-ssh');

/**
 * Target vendor + PON technology requirement schemas.
 * Enforces compulsory fields per target OLT (e.g., EPON -> GPON requires serialNumber, f/s/p, lineProfileId, serviceProfileId, servicePorts[gemPort+vlan]).
 */
const MIGRATION_FIELD_SCHEMAS = {
  HUAWEI_GPON: {
    label: 'Huawei GPON (MA56xx / MA58xx)',
    tech: 'GPON',
    supportsMultiServicePort: true,
    requiresGemPort: true,
    fields: [
      { key: 'serialNumber', label: 'ONT Serial Number (16-hex / 12-char)', required: true, placeholder: '48575443AABBCCDD', perOnt: true },
      { key: 'fsp', label: 'Frame/Slot/Port (F/S/P)', required: true, placeholder: '0/1/0', defaultable: true },
      { key: 'ontId', label: 'Target ONT ID (0-127)', required: true, placeholder: '0', perOnt: true },
      { key: 'lineProfileId', label: 'ONT Line Profile ID', required: true, placeholder: '12', defaultable: true },
      { key: 'serviceProfileId', label: 'ONT Service Profile ID', required: true, placeholder: '12', defaultable: true },
      { key: 'description', label: 'Description / Customer', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  },
  BDCOM_EPON: {
    label: 'BDCOM EPON (P3310 / P36xx)',
    tech: 'EPON',
    twoPartFsp: true,
    supportsMultiServicePort: true,
    requiresGemPort: false,
    requiresServicePorts: true,
    fields: [
      { key: 'macAddress', label: 'ONU MAC Address', required: true, placeholder: 'aabb.ccdd.eeff', perOnt: true },
      { key: 'fsp', label: 'EPON Port (e.g. 0/1)', required: true, placeholder: '0/1', defaultable: true },
      { key: 'ontId', label: 'ONU ID (1-64)', required: true, placeholder: '1', perOnt: true },
      { key: 'onuProfile', label: 'ONU Profile / Template', required: false, placeholder: 'default', defaultable: true },
      { key: 'description', label: 'Description', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  },
  BDCOM_GPON: {
    label: 'BDCOM GPON (GP3600)',
    tech: 'GPON',
    twoPartFsp: true,
    supportsMultiServicePort: true,
    requiresGemPort: false,
    requiresServicePorts: false,
    fields: [
      { key: 'serialNumber', label: 'ONT Serial Number', required: true, placeholder: 'BDCM12345678', perOnt: true },
      { key: 'fsp', label: 'GPON Port (e.g. 0/1)', required: true, placeholder: '0/1', defaultable: true },
      { key: 'ontId', label: 'ONU ID (1-128)', required: true, placeholder: '1', perOnt: true },
      { key: 'lineProfileId', label: 'Line Profile (opt)', required: false, placeholder: 'Optional (e.g. 1)', defaultable: true },
      { key: 'serviceProfileId', label: 'Service Profile (opt)', required: false, placeholder: 'Optional (e.g. 1)', defaultable: true },
      { key: 'description', label: 'Description', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  },
  VSOL_EPON: {
    label: 'VSOL EPON (V1600D)',
    tech: 'EPON',
    twoPartFsp: true,
    supportsMultiServicePort: true,
    requiresGemPort: false,
    requiresServicePorts: true,
    fields: [
      { key: 'macAddress', label: 'ONU MAC Address', required: true, placeholder: 'aa:bb:cc:dd:ee:ff', perOnt: true },
      { key: 'fsp', label: 'EPON Port (e.g. 0/1)', required: true, placeholder: '0/1', defaultable: true },
      { key: 'ontId', label: 'ONU ID (1-64)', required: true, placeholder: '1', perOnt: true },
      { key: 'description', label: 'Description', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  },
  VSOL_GPON: {
    label: 'VSOL GPON (V1600G)',
    tech: 'GPON',
    twoPartFsp: true,
    supportsMultiServicePort: true,
    requiresGemPort: true,
    requiresServicePorts: true,
    fields: [
      { key: 'serialNumber', label: 'ONT Serial Number', required: true, placeholder: 'VSOL12345678', perOnt: true },
      { key: 'fsp', label: 'GPON Port (e.g. 0/1)', required: true, placeholder: '0/1', defaultable: true },
      { key: 'ontId', label: 'ONU ID (1-128)', required: true, placeholder: '1', perOnt: true },
      { key: 'lineProfileId', label: 'Line Profile ID', required: true, placeholder: '1', defaultable: true },
      { key: 'serviceProfileId', label: 'Service Profile ID', required: true, placeholder: '1', defaultable: true },
      { key: 'description', label: 'Description', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  },
  GENERIC_GPON: {
    label: 'C-DATA / ZTE / Nokia GPON',
    tech: 'GPON',
    supportsMultiServicePort: true,
    requiresGemPort: true,
    fields: [
      { key: 'serialNumber', label: 'ONT Serial Number', required: true, placeholder: 'ALCL12345678', perOnt: true },
      { key: 'fsp', label: 'Frame/Slot/Port (F/S/P)', required: true, placeholder: '0/1/1', defaultable: true },
      { key: 'ontId', label: 'ONT ID', required: true, placeholder: '1', perOnt: true },
      { key: 'lineProfileId', label: 'Line Profile ID', required: true, placeholder: '1', defaultable: true },
      { key: 'serviceProfileId', label: 'Service Profile ID', required: true, placeholder: '1', defaultable: true },
      { key: 'description', label: 'Description', required: false, placeholder: 'Customer Name', perOnt: true }
    ]
  }
};

function normalizeMacHex(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  // Strip all non-hex separators (:, -, ., spaces)
  const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  // Exact 12-hex MAC (e.g. d05f.af07.bdd4, D0:5F:AF:07:BD:D4, d0-5f-af-07-bd-d4)
  if (hex.length === 12) return hex;
  // Handle 16-hex padded dotted notation like 0000.d05f.af07.bdd4
  if (hex.length === 16 && hex.startsWith('0000')) return hex.slice(4);
  return '';
}

function isMacLike(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  // Colon/dash 6-pair MAC: xx:xx:xx:xx:xx:xx or xx-xx-xx-xx-xx-xx
  if (/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(s)) return true;
  // BDCOM / Cisco 3-group dotted MAC: xxxx.xxxx.xxxx (or 4-group padded 0000.xxxx.xxxx.xxxx)
  if (/^([0-9a-fA-F]{4}\.){2}[0-9a-fA-F]{4}$/.test(s)) return true;
  if (/^0000\.([0-9a-fA-F]{4}\.){2}[0-9a-fA-F]{4}$/.test(s)) return true;
  return false;
}

function formatMacColon(hex12) {
  const h = normalizeMacHex(hex12);
  if (!h) return '';
  return h.match(/.{1,2}/g).join(':').toLowerCase();
}

function formatMacDotted(hex12) {
  const h = normalizeMacHex(hex12);
  if (!h) return '';
  return `${h.slice(0, 4)}.${h.slice(4, 8)}.${h.slice(8, 12)}`.toLowerCase();
}

function isValidGponSerial(value) {
  const s = String(value || '').trim();
  if (!s || isMacLike(s)) return false;
  const compact = s.replace(/[:\-.\s]/g, '').toUpperCase();
  // 16-hex GPON SN (e.g. 485754435AD5CA9F) or 12-char Vendor(4 ASCII) + 8-hex (e.g. CDTCAF07BDD4, ALCLB2C821B2)
  if (/^[0-9A-F]{16}$/.test(compact)) return true;
  if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact) && !/^[0-9A-F]{12}$/.test(compact)) return true;
  // Vendor-prefixed TR-069 serials like DF18-2510002806 / DF5F-2510002575 (non-MAC alphanumeric >= 8 chars)
  if (/^[A-Z0-9\-]{8,24}$/.test(s.toUpperCase()) && /[G-Zg-z]/.test(s)) return true;
  return false;
}

function convertAsciiGponSnToHex16(sn) {
  const compact = String(sn || '').trim().replace(/[:\-.\s]/g, '').toUpperCase();
  if (/^[0-9A-F]{16}$/.test(compact)) return compact;
  if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact) && !/^[0-9A-F]{12}$/.test(compact)) {
    const prefixHex = Buffer.from(compact.slice(0, 4), 'ascii').toString('hex').toUpperCase();
    return `${prefixHex}${compact.slice(4)}`;
  }
  return String(sn || '').trim();
}

function convertHex16ToAsciiGponSn(sn) {
  const compact = String(sn || '').trim().replace(/[:\-.\s]/g, '').toUpperCase();
  if (/^[0-9A-F]{16}$/.test(compact)) {
    try {
      const prefix = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
      if (/^[A-Z0-9]{4}$/.test(prefix)) return `${prefix}${compact.slice(8)}`;
    } catch {}
  }
  return compact;
}

/**
 * Predefined Vendor-Specific ONT Serial Number Pattern Registry.
 * Used for AI/pattern-based normalization during cross-vendor OLT migration.
 */
const VENDOR_SN_PATTERNS = {
  HUAWEI_GPON: {
    label: 'Huawei GPON',
    defaultFormat: 'ascii12',
    example: 'HWTC0D588C9C',
    altExample: '485754430D588C9C',
    separator: '',
    rule: 'No colon (":"). 12-char uppercase VENDOR+8HEX (e.g. HWTC0D588C9C) or 16-hex (e.g. 485754430D588C9C).',
  },
  BDCOM_GPON: {
    label: 'BDCOM GPON',
    defaultFormat: 'colon4_8',
    example: 'HWTC:0D588C9C',
    separator: ':',
    rule: 'Colon-separated 4-char vendor prefix + 8-hex (e.g. HWTC:0D588C9C).',
  },
  BDCOM_EPON: {
    label: 'BDCOM EPON',
    defaultFormat: 'mac_dotted',
    example: 'aabb.ccdd.eeff',
    separator: '.',
    rule: 'Dotted lowercase MAC address (xxxx.xxxx.xxxx).',
  },
  VSOL_GPON: {
    label: 'VSOL GPON',
    defaultFormat: 'ascii12',
    example: 'HWTC0D588C9C',
    separator: '',
    rule: 'Compact 12-char uppercase no separator (e.g. HWTC0D588C9C).',
  },
  VSOL_EPON: {
    label: 'VSOL EPON',
    defaultFormat: 'mac_colon',
    example: 'aa:bb:cc:dd:ee:ff',
    separator: ':',
    rule: 'Colon-separated lowercase MAC (xx:xx:xx:xx:xx:xx).',
  },
  GENERIC_GPON: {
    label: 'C-DATA / ZTE / Nokia GPON',
    defaultFormat: 'ascii12',
    example: 'ALCLB2C821B2',
    separator: '',
    rule: 'Compact uppercase alphanumeric with no separator (e.g. ALCLB2C821B2, CDTC503EDC02).',
  },
};

function formatGponSnForSchema(sn, schemaKey, snFormatPref = 'auto') {
  const raw = String(sn || '').trim();
  if (!raw) return '';
  // Strip all separators (:, -, ., spaces) for smart pattern detection
  const compact = raw.replace(/[:\-.\s]/g, '').toUpperCase();
  const pattern = VENDOR_SN_PATTERNS[schemaKey] || VENDOR_SN_PATTERNS.GENERIC_GPON;
  const targetMode =
    snFormatPref === 'hex16' || snFormatPref === 'ascii12' || snFormatPref === 'colon4_8'
      ? snFormatPref
      : pattern.defaultFormat;

  if (targetMode === 'hex16') {
    return convertAsciiGponSnToHex16(compact);
  }
  if (targetMode === 'colon4_8') {
    const ascii12 = /^[0-9A-F]{16}$/.test(compact) ? convertHex16ToAsciiGponSn(compact) : compact;
    if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(ascii12)) {
      return `${ascii12.slice(0, 4)}:${ascii12.slice(4)}`;
    }
    return ascii12;
  }
  // Default: ascii12 compact — NO colon ":" (Huawei HWTC0D588C9C, VSOL, Nokia, ZTE, C-Data)
  if (/^[0-9A-F]{16}$/.test(compact)) {
    return convertHex16ToAsciiGponSn(compact);
  }
  return compact;
}

function formatMacForSchema(mac, schemaKey) {
  const hex12 = normalizeMacHex(mac);
  if (!hex12) return String(mac || '').trim();
  if (schemaKey === 'BDCOM_EPON') return formatMacDotted(hex12);
  return formatMacColon(hex12);
}

function detectOltTech(olt, sampleOnts = null) {
  const text = `${olt?.vendor || ''} ${olt?.model || ''} ${(olt?.serviceBoards || []).map((b) => b.type).join(' ')}`.toUpperCase();
  if (text.includes('GPON') || text.includes('GP3600') || text.includes('MA56') || text.includes('MA58') || text.includes('V1600G')) {
    return 'GPON';
  }
  if (
    text.includes('EPON') ||
    text.includes('P3310') ||
    text.includes('P3600') ||
    text.includes('P3608') ||
    text.includes('P3612') ||
    text.includes('P3616') ||
    text.includes('V1600D') ||
    /\bBDCOM2?\b/.test(text)
  ) {
    return 'EPON';
  }
  if (Array.isArray(sampleOnts) && sampleOnts.length > 0) {
    const sample = sampleOnts.slice(0, 20);
    const macOnlyCount = sample.filter((o) => isMacLike(o.serialNumber) || (!o.serialNumber && isMacLike(o.macAddress))).length;
    if (macOnlyCount >= Math.ceil(sample.length * 0.5)) return 'EPON';
  }
  return 'GPON';
}

function resolveSchemaKey(vendor, tech) {
  const v = String(vendor || '').toUpperCase();
  const t = String(tech || 'GPON').toUpperCase();
  if (v.includes('HUAWEI')) return 'HUAWEI_GPON';
  if (v.includes('BDCOM')) return t === 'EPON' ? 'BDCOM_EPON' : 'BDCOM_GPON';
  if (v.includes('VSOL')) return t === 'EPON' ? 'VSOL_EPON' : 'VSOL_GPON';
  return t === 'EPON' ? 'BDCOM_EPON' : 'GENERIC_GPON';
}

function parseFsp(fsp) {
  const parts = String(fsp || '').trim().replace(/^(?:epon|gpon)/i, '').split('/').map((x) => Number.parseInt(x, 10));
  if (parts.length === 3 && parts.every(Number.isInteger)) {
    return { frame: parts[0], slot: parts[1], port: parts[2] };
  }
  if (parts.length === 2 && parts.every(Number.isInteger)) {
    return { frame: 0, slot: parts[0], port: parts[1] };
  }
  return null;
}

function sanitizeDesc(desc) {
  return String(desc || 'Migrated_ONT').replace(/["'\r\n]+/g, '').trim().slice(0, 48) || 'Migrated_ONT';
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s && s.toLowerCase() !== 'n/a' && s.toLowerCase() !== 'unknown' && s.toLowerCase() !== 'null') {
      return s;
    }
  }
  return '';
}

function normalizeServicePortEntry(entry = {}, fallbackIndex = 0) {
  const vlan = firstNonEmpty(entry.vlan, entry.svlan, entry.vlanId, entry.vlan_id);
  const rawUserVlan = firstNonEmpty(entry.userVlan, entry.user_vlan, entry.flow_para, entry.cvlan, vlan);
  const normalizedUserVlan = rawUserVlan.toLowerCase() === 'untagged' ? 'untagged' : rawUserVlan;
  const gemPort = firstNonEmpty(entry.gemPort, entry.gemport, entry.gemIndex, entry.gem_port, entry.gem_id);
  const tagTransform = firstNonEmpty(entry.tagTransform, entry.tag_transform, 'translate').toLowerCase();
  const name = firstNonEmpty(entry.name, entry.serviceName, entry.label, entry.flow_type === 'vlan' ? '' : entry.flow_type);
  const rxTable = firstNonEmpty(entry.rxTable, entry.rx_cttr, entry.rx);
  const txTable = firstNonEmpty(entry.txTable, entry.tx_cttr, entry.tx);
  const uniPort = firstNonEmpty(entry.uniPort, entry.uni_port, String(fallbackIndex + 1));

  return {
    name: name || (vlan ? `VLAN ${vlan}` : `Service ${fallbackIndex + 1}`),
    vlan,
    userVlan: normalizedUserVlan || vlan,
    gemPort,
    tagTransform: ['translate', 'transparent', 'default', 'add-double', 'translate-and-add'].includes(tagTransform)
      ? tagTransform
      : 'translate',
    rxTable: rxTable && /^\d+$/.test(rxTable) ? rxTable : '',
    txTable: txTable && /^\d+$/.test(txTable) ? txTable : '',
    uniPort
  };
}

function dedupeServicePorts(list = []) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const sp = normalizeServicePortEntry(list[i], i);
    if (!sp.vlan && !sp.gemPort) continue;
    const key = `${sp.vlan}|${sp.gemPort}|${sp.userVlan}|${sp.tagTransform}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sp);
  }
  return out;
}

function parseLegacyVlanGemInputs(vlanStr, gemStr) {
  const vlans = String(vlanStr || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const gems = String(gemStr || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (vlans.length === 0) return [];
  return vlans.map((v, idx) =>
    normalizeServicePortEntry(
      {
        name: `VLAN ${v}`,
        vlan: v,
        userVlan: v,
        gemPort: gems[idx] || gems[0] || String(idx + 1),
        tagTransform: 'translate'
      },
      idx
    )
  );
}

function resolveOltServicePorts(olt) {
  const vlans = Array.isArray(olt?.oltVlans) ? olt.oltVlans : [];
  if (vlans.length === 0) return [];
  // Sort so PPP/Internet/Data comes first, then ACS/TR-069, then others by vlanId
  const sorted = [...vlans].sort((a, b) => {
    const score = (v) => {
      const n = String(v?.name || '').toLowerCase();
      if (/ppp|internet|data|cust/.test(n)) return 0;
      if (/acs|tr069|mgmt|manage/.test(n)) return 1;
      if (/iptv|tv|video/.test(n)) return 2;
      if (/voip|voice|sip/.test(n)) return 3;
      return 4;
    };
    const diff = score(a) - score(b);
    return diff !== 0 ? diff : Number(a.vlanId || 0) - Number(b.vlanId || 0);
  });

  return dedupeServicePorts(
    sorted
      .filter((v) => v && v.vlanId)
      .map((v, idx) => ({
        name: v.name || `VLAN ${v.vlanId}`,
        vlan: String(v.vlanId),
        userVlan: String(v.vlanId),
        gemPort: v.gemIndex !== null && v.gemIndex !== undefined ? String(v.gemIndex) : String(idx + 1),
        tagTransform: 'translate'
      }))
  );
}

function extractOntServicePorts(ont) {
  const details = ont?.ontDetails || {};
  const raw = ont?.rawData && typeof ont.rawData === 'object' ? ont.rawData : {};
  const candidateArrays = [
    Array.isArray(details.servicePorts) ? details.servicePorts : null,
    Array.isArray(raw.service_ports) ? raw.service_ports : null,
    Array.isArray(raw.servicePorts) ? raw.servicePorts : null
  ].filter((arr) => arr && arr.length > 0);

  if (candidateArrays.length > 0) {
    const mapped = candidateArrays[0].map((sp, idx) => normalizeServicePortEntry(sp, idx));
    const deduped = dedupeServicePorts(mapped);
    if (deduped.length > 0) return deduped;
  }

  // Also inspect details.gems + details.vlanTranslations if present
  if (Array.isArray(details.gems) && details.gems.length > 0) {
    const mapped = details.gems
      .map((g, idx) =>
        normalizeServicePortEntry(
          {
            name: g.name || g.mappingMode || `GEM ${g.gemIndex || g.index || idx + 1}`,
            vlan: g.vlan || g.vlanId || ont?.vlan,
            userVlan: g.userVlan || g.vlan || g.vlanId || ont?.vlan,
            gemPort: g.gemIndex || g.gemPort || g.index
          },
          idx
        )
      )
      .filter((sp) => sp.vlan);
    const deduped = dedupeServicePorts(mapped);
    if (deduped.length > 0) return deduped;
  }

  return [];
}

function resolveOltProfileDefaults(olt) {
  const profiles = Array.isArray(olt?.oltProfiles) ? olt.oltProfiles : [];
  const lineProf = profiles.find((p) => String(p.type || '').toLowerCase().includes('line')) || profiles[0];
  const srvProf = profiles.find((p) => String(p.type || '').toLowerCase().includes('serv')) || profiles[0];
  const servicePorts = resolveOltServicePorts(olt);
  const firstSp = servicePorts[0] || null;

  return {
    lineProfileId: lineProf?.profileId ? String(lineProf.profileId) : '',
    serviceProfileId: srvProf?.profileId ? String(srvProf.profileId) : '',
    vlan: firstSp?.vlan || '',
    gemPort: firstSp?.gemPort || '',
    servicePorts
  };
}

function buildCliForOnt(schemaKey, item) {
  const fspParsed = parseFsp(item.fsp) || { frame: 0, slot: 1, port: 0 };
  const desc = sanitizeDesc(item.description);
  const servicePorts = Array.isArray(item.servicePorts) && item.servicePorts.length > 0
    ? item.servicePorts
    : parseLegacyVlanGemInputs(item.vlan, item.gemPort);

  if (schemaKey === 'HUAWEI_GPON') {
    const fsStr = `${fspParsed.frame}/${fspParsed.slot}`;
    const fullFsp = `${fspParsed.frame}/${fspParsed.slot}/${fspParsed.port}`;
    const huaweiSn = formatGponSnForSchema(item.serialNumber, schemaKey, item.snFormatPref || 'ascii12');
    const lines = [
      `interface gpon ${fsStr}`,
      ` ont add ${fspParsed.port} ${item.ontId} sn-auth "${huaweiSn}" omci ont-lineprofile-id ${item.lineProfileId} ont-srvprofile-id ${item.serviceProfileId} desc "${desc}"`,
      `quit`
    ];
    for (const sp of servicePorts) {
      const userVlanPart =
        sp.userVlan && String(sp.userVlan).toLowerCase() === 'untagged'
          ? 'user-vlan untagged'
          : `user-vlan ${sp.userVlan || sp.vlan}`;
      const tagPart = sp.tagTransform ? ` tag-transform ${sp.tagTransform}` : ' tag-transform translate';
      const trafficPart =
        sp.rxTable && sp.txTable
          ? ` inbound traffic-table index ${sp.rxTable} outbound traffic-table index ${sp.txTable}`
          : '';
      lines.push(
        `service-port vlan ${sp.vlan} gpon ${fullFsp} ont ${item.ontId} gemport ${sp.gemPort} multi-service ${userVlanPart}${tagPart}${trafficPart}`
      );
    }
    return lines;
  }

  if (schemaKey === 'BDCOM_EPON') {
    const iface = `epon${fspParsed.slot}/${fspParsed.port}`;
    const vlans = [...new Set(servicePorts.map((sp) => sp.vlan).filter(Boolean))];
    const lines = [
      `interface ${iface}`,
      ` epon bind-onu mac ${item.macAddress} ${item.ontId}`,
      `exit`,
      `interface ${iface}:${item.ontId}`,
      ` description ${desc}`
    ];
    if (vlans.length > 1) {
      lines.push(` epon onu port 1 ctc vlan mode trunk ${vlans[0]} ${vlans.slice(1).join(',')}`);
    } else if (vlans.length === 1) {
      lines.push(` epon onu port 1 ctc vlan mode tag ${vlans[0]}`);
    }
    lines.push(`exit`);
    return lines;
  }

  if (schemaKey === 'BDCOM_GPON') {
    const iface = `gpon${fspParsed.slot}/${fspParsed.port}`;
    const hasLineProf = Boolean(item.lineProfileId && String(item.lineProfileId).trim());
    const hasSrvProf = Boolean(item.serviceProfileId && String(item.serviceProfileId).trim());
    const bindCmd =
      hasLineProf || hasSrvProf
        ? ` gpon bind-onutype ${item.ontId} sn ${item.serialNumber}${hasLineProf ? ` line-profile ${item.lineProfileId}` : ''}${hasSrvProf ? ` srv-profile ${item.serviceProfileId}` : ''}`
        : ` gpon bind-onu sn ${item.serialNumber} ${item.ontId}`;
    const lines = [
      `interface ${iface}`,
      bindCmd,
      `exit`,
      `interface ${iface}:${item.ontId}`,
      ` description ${desc}`
    ];
    servicePorts.forEach((sp, idx) => {
      const uni = sp.uniPort || String(idx + 1);
      if (sp.userVlan && String(sp.userVlan).toLowerCase() === 'untagged') {
        lines.push(` gpon onu uni ${uni} vlan-profile default${sp.vlan ? ` vlan ${sp.vlan}` : ''}${sp.gemPort ? ` gemport ${sp.gemPort}` : ''}`);
      } else {
        lines.push(` gpon onu uni ${uni} vlan ${sp.vlan}${sp.gemPort ? ` gemport ${sp.gemPort}` : ''}`);
      }
    });
    lines.push(`exit`);
    return lines;
  }

  if (schemaKey === 'VSOL_EPON') {
    const iface = `epon ${fspParsed.slot}/${fspParsed.port}`;
    const vlans = [...new Set(servicePorts.map((sp) => sp.vlan).filter(Boolean))];
    const lines = [
      `interface ${iface}`,
      ` onu add ${item.ontId} mac ${item.macAddress}`,
      ` onu ${item.ontId} desc "${desc}"`
    ];
    if (vlans.length > 1) {
      lines.push(` onu ${item.ontId} ctc eth 1 vlan mode trunk`);
      lines.push(` onu ${item.ontId} ctc eth 1 vlan pvid ${vlans[0]} pri 0`);
      lines.push(` onu ${item.ontId} ctc eth 1 vlan trunk ${vlans.join(',')}`);
    } else if (vlans.length === 1) {
      lines.push(` onu ${item.ontId} ctc eth 1 vlan mode tag`);
      lines.push(` onu ${item.ontId} ctc eth 1 vlan pvid ${vlans[0]} pri 0`);
    }
    lines.push(`exit`);
    return lines;
  }

  if (schemaKey === 'VSOL_GPON') {
    const iface = `gpon ${fspParsed.slot}/${fspParsed.port}`;
    const lines = [
      `interface ${iface}`,
      ` onu add ${item.ontId} profile line ${item.lineProfileId} service ${item.serviceProfileId} sn ${item.serialNumber}`,
      ` onu ${item.ontId} desc "${desc}"`
    ];
    for (const sp of servicePorts) {
      lines.push(` onu ${item.ontId} gemport ${sp.gemPort} vlan ${sp.vlan}`);
    }
    lines.push(`exit`);
    return lines;
  }

  // Generic GPON (C-DATA / ZTE / Nokia)
  const lines = [
    `interface gpon ${fspParsed.frame}/${fspParsed.slot}/${fspParsed.port}`,
    ` ont add ${item.ontId} sn ${item.serialNumber} line-profile ${item.lineProfileId} srv-profile ${item.serviceProfileId} desc "${desc}"`
  ];
  for (const sp of servicePorts) {
    lines.push(` service-port vlan ${sp.vlan} gemport ${sp.gemPort} ont ${item.ontId}`);
  }
  lines.push(`exit`);
  return lines;
}

/**
 * Conditionally resolves missing GPON Serial Numbers from EPON MACs (or vice versa)
 * using TR-069 ACS cache (tr069_devices), CustomerDevice, InventoryItem, and optionally live GenieACS.
 * Handles all MAC notations: BDCOM xxxx.xxxx.xxxx, xxxx.xxxx.xxxx.xxxx (0000-padded), standard xx:xx:xx:xx:xx:xx, xx-xx-xx-xx-xx-xx,
 * PLUS ±8 last-byte MAC offsets (common on CDTC/BDCOM/XPON dual-mode ONTs where PON MAC & TR-069 WAN/LAN MAC differ by +2).
 */
async function resolveCrossTechIdentifiers({
  prisma,
  ispId,
  sourceOlt,
  targetOlt,
  sourceOnts,
  targetTechOverride,
  customOverrides = {},
  useLiveAcs = false
}) {
  const sourceTech = detectOltTech(sourceOlt, sourceOnts);
  const targetTech = targetTechOverride || detectOltTech(targetOlt);
  const schemaKey = resolveSchemaKey(targetOlt.vendor, targetTech);

  const needsEponToGpon =
    targetTech === 'GPON' &&
    (sourceTech === 'EPON' ||
      sourceOnts.some((o) => {
        const sn = firstNonEmpty(customOverrides[String(o.id)]?.serialNumber, o.serialNumber, o.ontDetails?.serialNumber);
        return !sn || isMacLike(sn);
      }));

  const needsGponToEpon =
    targetTech === 'EPON' &&
    (sourceTech === 'GPON' ||
      sourceOnts.some((o) => {
        const mac = firstNonEmpty(customOverrides[String(o.id)]?.macAddress, o.macAddress);
        return !normalizeMacHex(mac);
      }));

  const resolvedMap = new Map();
  const summary = {
    triggered: needsEponToGpon || needsGponToEpon,
    direction: needsEponToGpon ? 'EPON_TO_GPON' : needsGponToEpon ? 'GPON_TO_EPON' : 'NONE',
    totalChecked: 0,
    resolvedCount: 0,
    unresolvedCount: 0,
    bySource: {}
  };

  if (!summary.triggered || !prisma || !Array.isArray(sourceOnts) || sourceOnts.length === 0) {
    return { resolvedMap, summary };
  }

  const [tr069Rows, custDevices, invItems] = await Promise.all([
    prisma.tr069Device.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { id: true, serialNumber: true, macAddress: true, manufacturer: true, modelName: true, ipAddress: true }
    }).catch(() => []),
    prisma.customerDevice.findMany({
      where: { customer: { ispId: Number(ispId), isDeleted: false } },
      select: { id: true, serialNumber: true, ponSerial: true, macAddress: true, brand: true, model: true }
    }).catch(() => []),
    prisma.inventoryItem.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { id: true, serialNumber: true, macAddress: true, model: true }
    }).catch(() => [])
  ]);

  // Build O(1) lookup indices
  const trByMac12 = new Map();
  const trByPrefix10 = new Map();
  const trByTail8 = new Map();
  const trBySnKey = new Map();

  const indexRow = (row, macStr, snStr, sourceTag) => {
    const mac12 = normalizeMacHex(macStr);
    const snClean = String(snStr || '').trim();
    const rec = { ...row, _mac12: mac12, _sn: snClean, _source: sourceTag };
    if (mac12) {
      if (!trByMac12.has(mac12) || (isValidGponSerial(snClean) && !isValidGponSerial(trByMac12.get(mac12)._sn))) {
        trByMac12.set(mac12, rec);
      }
      const p10 = mac12.slice(0, 10);
      if (!trByPrefix10.has(p10)) trByPrefix10.set(p10, []);
      trByPrefix10.get(p10).push(rec);
    }
    if (snClean && !isMacLike(snClean)) {
      const snCompact = snClean.replace(/[:\-.\s]/g, '').toUpperCase();
      const snAscii = convertHex16ToAsciiGponSn(snCompact);
      const snHex16 = convertAsciiGponSnToHex16(snCompact);
      for (const k of [snCompact, snAscii, snHex16]) {
        if (k && !trBySnKey.has(k)) trBySnKey.set(k, rec);
      }
      const hexOnly = snCompact.replace(/[^0-9A-F]/g, '');
      if (hexOnly.length >= 8) {
        const tail8 = hexOnly.slice(-8);
        if (!trByTail8.has(tail8)) trByTail8.set(tail8, []);
        trByTail8.get(tail8).push(rec);
      }
    }
  };

  for (const r of tr069Rows) indexRow(r, r.macAddress, r.serialNumber, 'tr069');
  for (const r of custDevices) indexRow(r, r.macAddress, firstNonEmpty(r.ponSerial, r.serialNumber), 'customer-device');
  for (const r of invItems) indexRow(r, r.macAddress, r.serialNumber, 'inventory');

  const bumpSource = (src) => {
    summary.bySource[src] = (summary.bySource[src] || 0) + 1;
  };

  const unresolvedForLiveAcs = [];

  for (const ont of sourceOnts) {
    const ov = customOverrides[String(ont.id)] || {};
    const details = ont.ontDetails || {};

    if (needsEponToGpon) {
      const curSn = firstNonEmpty(ov.serialNumber, ont.serialNumber, details.serialNumber);
      if (curSn && isValidGponSerial(curSn)) continue; // Already has a valid GPON SN

      summary.totalChecked += 1;
      const rawMac = firstNonEmpty(ov.macAddress, ont.macAddress, isMacLike(curSn) ? curSn : '');
      const mac12 = normalizeMacHex(rawMac);
      if (!mac12) {
        summary.unresolvedCount += 1;
        continue;
      }

      let matched = null;
      let matchType = '';
      let macOffset = 0;

      // Tier 1: Exact 12-hex MAC match (d05f.af07.c920 == d0:5f:af:07:c9:20)
      const exact = trByMac12.get(mac12);
      if (exact && isValidGponSerial(exact._sn)) {
        matched = exact;
        matchType = `${exact._source}-exact-mac`;
      }

      // Tier 2: Exact last-8-hex match against TR-069 GPON SN tail (e.g. D0:5F:AF:07:BD:D4 -> CDTCAF07BDD4)
      if (!matched) {
        const tail8 = mac12.slice(-8);
        const tailCands = (trByTail8.get(tail8) || []).filter((c) => isValidGponSerial(c._sn));
        if (tailCands.length > 0) {
          // Prefer tr069 over customer-device/inventory, and same OUI prefix if available
          const oui = mac12.slice(0, 6);
          matched =
            tailCands.find((c) => c._source === 'tr069' && c._mac12 && c._mac12.startsWith(oui)) ||
            tailCands.find((c) => c._source === 'tr069') ||
            tailCands[0];
          matchType = `${matched._source}-sn-tail8`;
          if (matched._mac12 && matched._mac12.slice(0, 10) === mac12.slice(0, 10)) {
            macOffset = Number.parseInt(matched._mac12.slice(10, 12), 16) - Number.parseInt(mac12.slice(10, 12), 16);
          }
        }
      }

      // Tier 3: Dual-mode XPON WAN/LAN MAC offset (+1..+4 forward from EPON PON MAC, 48-bit rollover safe).
      // Real CDTC/BDCOM/XPON ONTs report PON MAC on OLT and WAN/LAN MAC = PON_MAC + 1..4 in TR-069.
      // Strictly forward +1..+4 avoids false-matching neighboring units from the same factory batch.
      if (!matched) {
        const baseMacInt = BigInt(`0x${mac12}`);
        for (let delta = 1; delta <= 4; delta++) {
          const candHex = (baseMacInt + BigInt(delta)).toString(16).padStart(12, '0').toUpperCase();
          const hit = trByMac12.get(candHex);
          if (hit && isValidGponSerial(hit._sn)) {
            matched = hit;
            macOffset = delta;
            matchType = `${hit._source}-mac-offset`;
            break;
          }
        }
      }

      if (matched) {
        const formattedSn = formatGponSnForSchema(matched._sn, schemaKey);
        resolvedMap.set(ont.id, {
          serialNumber: formattedSn,
          rawResolvedSn: matched._sn,
          sourceMacColon: formatMacColon(mac12),
          sourceMacDotted: formatMacDotted(mac12),
          tr069Mac: matched._mac12 ? formatMacColon(matched._mac12) : '',
          manufacturer: matched.manufacturer || matched.brand || '',
          modelName: matched.modelName || matched.model || '',
          matchType,
          macOffset
        });
        summary.resolvedCount += 1;
        bumpSource(matchType);
      } else {
        unresolvedForLiveAcs.push({ ont, mac12 });
        summary.unresolvedCount += 1;
      }
    } else if (needsGponToEpon) {
      const curMac = firstNonEmpty(ov.macAddress, ont.macAddress);
      if (normalizeMacHex(curMac)) {
        // Still normalize formatting to target EPON schema (xxxx.xxxx.xxxx vs xx:xx:xx:xx:xx:xx)
        resolvedMap.set(ont.id, {
          macAddress: formatMacForSchema(curMac, schemaKey),
          sourceMacColon: formatMacColon(curMac),
          sourceMacDotted: formatMacDotted(curMac),
          matchType: 'formatted-source-mac',
          macOffset: 0
        });
        continue;
      }

      summary.totalChecked += 1;
      const rawSn = firstNonEmpty(ov.serialNumber, ont.serialNumber, details.serialNumber);
      const snCompact = String(rawSn || '').replace(/[:\-.\s]/g, '').toUpperCase();
      if (!snCompact) {
        summary.unresolvedCount += 1;
        continue;
      }

      const snAscii = convertHex16ToAsciiGponSn(snCompact);
      const snHex16 = convertAsciiGponSnToHex16(snCompact);
      let matched = trBySnKey.get(snCompact) || trBySnKey.get(snAscii) || trBySnKey.get(snHex16) || null;
      if (!matched && snCompact.length >= 8) {
        const tailCands = (trByTail8.get(snCompact.slice(-8)) || []).filter((c) => Boolean(c._mac12));
        matched = tailCands[0] || null;
      }

      if (matched && matched._mac12) {
        resolvedMap.set(ont.id, {
          macAddress: formatMacForSchema(matched._mac12, schemaKey),
          sourceMacColon: formatMacColon(matched._mac12),
          sourceMacDotted: formatMacDotted(matched._mac12),
          tr069Sn: matched._sn,
          manufacturer: matched.manufacturer || matched.brand || '',
          modelName: matched.modelName || matched.model || '',
          matchType: `${matched._source}-by-sn`,
          macOffset: 0
        });
        summary.resolvedCount += 1;
        bumpSource(`${matched._source}-by-sn`);
      } else {
        summary.unresolvedCount += 1;
      }
    }
  }

  // Optional live GenieACS lookup for unresolved EPON MACs (capped at 20 per click for safety)
  if (useLiveAcs && needsEponToGpon && unresolvedForLiveAcs.length > 0) {
    try {
      const { ServiceFactory } = require('../lib/clients/ServiceFactory');
      const { SERVICE_CODES } = require('../lib/serviceConstants');
      const acsClient = await ServiceFactory.getClient(SERVICE_CODES.GENIEACS, Number(ispId));
      const batch = unresolvedForLiveAcs.slice(0, 20);
      const macVariants = [];
      for (const item of batch) {
        const baseInt = BigInt(`0x${item.mac12}`);
        for (let delta = 0; delta <= 3; delta++) {
          const hex = (baseInt + BigInt(delta)).toString(16).padStart(12, '0').toUpperCase();
          const colonLow = formatMacColon(hex);
          macVariants.push(colonLow, colonLow.toUpperCase());
        }
      }
      const liveDevices = await acsClient.getDevices({
        query: {
          $or: [
            { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress._value': { $in: macVariants } },
            { 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.MACAddress._value': { $in: macVariants } },
            { 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value': { $in: macVariants } }
          ]
        },
        projection:
          '_id,_deviceId.SerialNumber,InternetGatewayDevice.DeviceInfo.SerialNumber,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.MACAddress,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.MACAddress,InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress'
      });

      if (Array.isArray(liveDevices) && liveDevices.length > 0) {
        const liveByMac = new Map();
        for (const d of liveDevices) {
          const sn =
            d?.InternetGatewayDevice?.DeviceInfo?.SerialNumber?._value ||
            d?._deviceId?._SerialNumber ||
            '';
          const macs = [
            d?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.MACAddress?._value,
            d?.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANIPConnection?.['1']?.MACAddress?._value,
            d?.InternetGatewayDevice?.LANDevice?.['1']?.LANEthernetInterfaceConfig?.['1']?.MACAddress?._value
          ]
            .map(normalizeMacHex)
            .filter(Boolean);
          for (const m of macs) {
            if (isValidGponSerial(sn)) liveByMac.set(m, { sn, mac: m });
          }
        }
        for (const item of batch) {
          let hit = liveByMac.get(item.mac12);
          let hitDelta = 0;
          if (!hit) {
            const baseInt = BigInt(`0x${item.mac12}`);
            for (let delta = 1; delta <= 3; delta++) {
              const candHex = (baseInt + BigInt(delta)).toString(16).padStart(12, '0').toUpperCase();
              const offsetHit = liveByMac.get(candHex);
              if (offsetHit) {
                hit = offsetHit;
                hitDelta = delta;
                break;
              }
            }
          }
          if (hit) {
            resolvedMap.set(item.ont.id, {
              serialNumber: formatGponSnForSchema(hit.sn, schemaKey),
              rawResolvedSn: hit.sn,
              sourceMacColon: formatMacColon(item.mac12),
              sourceMacDotted: formatMacDotted(item.mac12),
              tr069Mac: formatMacColon(hit.mac),
              matchType: 'live-genieacs-mac',
              macOffset: hitDelta
            });
            summary.resolvedCount += 1;
            summary.unresolvedCount = Math.max(0, summary.unresolvedCount - 1);
            bumpSource('live-genieacs-mac');
          }
        }
      }
    } catch (err) {
      summary.liveAcsError = err.message;
    }
  }

  return { resolvedMap, summary };
}

function validateAndPlanMigration({
  sourceOlt,
  targetOlt,
  sourceOnts,
  targetTechOverride,
  defaults = {},
  customOverrides = {},
  resolvedIdentifiers = null,
  resolutionSummary = null
}) {
  const sourceTech = detectOltTech(sourceOlt, sourceOnts);
  const targetTech = targetTechOverride || detectOltTech(targetOlt);
  const schemaKey = resolveSchemaKey(targetOlt.vendor, targetTech);
  const schema = MIGRATION_FIELD_SCHEMAS[schemaKey] || MIGRATION_FIELD_SCHEMAS.GENERIC_GPON;

  const targetBoards = Array.isArray(targetOlt.serviceBoards) ? targetOlt.serviceBoards : [];
  const boardSlots = new Set(targetBoards.map((b) => Number(b.slot)));
  const primaryTargetSlot = targetBoards.length > 0 ? Number(targetBoards[0].slot) : null;
  const targetDefaults = resolveOltProfileDefaults(targetOlt);
  const sourceDefaults = resolveOltProfileDefaults(sourceOlt);
  const boardWarnings = [];

  // Effective OLT-level default service ports (Target OLT VLANs first if defined, else Source OLT VLANs)
  const oltDetectedServicePorts =
    targetDefaults.servicePorts.length > 0 ? targetDefaults.servicePorts : sourceDefaults.servicePorts;

  // User-supplied global servicePorts override (if present and non-empty array)
  const userDefaultServicePorts =
    Array.isArray(defaults.servicePorts) && defaults.servicePorts.length > 0
      ? dedupeServicePorts(defaults.servicePorts)
      : defaults.vlan
        ? parseLegacyVlanGemInputs(defaults.vlan, defaults.gemPort)
        : [];

  if (sourceTech !== targetTech) {
    boardWarnings.push(
      `Cross-technology migration detected (${sourceTech} → ${targetTech}). Compulsory ${targetTech} fields (${schema.fields.filter((f) => f.required).map((f) => f.label).join(', ')}) + Service Ports (VLAN/GEM) are strictly enforced.`
    );
  }
  if (primaryTargetSlot !== null) {
    boardWarnings.push(
      `Target OLT "${targetOlt.name}" active service board slot(s): ${Array.from(boardSlots).join(', ')}. Source ports on other slots are automatically remapped to Slot ${primaryTargetSlot} unless overridden.`
    );
  }
  if (schemaKey === 'BDCOM_GPON' && userDefaultServicePorts.length === 0 && oltDetectedServicePorts.length === 0) {
    boardWarnings.push(
      'BDCOM GPON: line-profile, service-profile, and service-ports are optional. Leave them blank to generate clean bind-onu commands, or add profile/VLAN rows if your template requires them.'
    );
  }
  if (oltDetectedServicePorts.length > 1 && userDefaultServicePorts.length === 0) {
    boardWarnings.push(
      `Detected ${oltDetectedServicePorts.length} service VLAN / GEM port mappings (${oltDetectedServicePorts
        .map((sp) => `${sp.name}: VLAN ${sp.vlan} / GEM ${sp.gemPort}`)
        .join(', ')}). All service-ports will be generated per ONT unless customized below.`
    );
  }

  const plannedOnts = [];
  const cliHeader = [
    `! ===================================================================`,
    `! Kashtrix OSS/BSS — OLT Migration Script`,
    `! Source OLT: ${sourceOlt.name} (${sourceOlt.vendor} ${sourceOlt.model} | ${sourceTech})`,
    `! Target OLT: ${targetOlt.name} (${targetOlt.vendor} ${targetOlt.model} | ${targetTech})`,
    `! Generated: ${new Date().toISOString()}`,
    `! ===================================================================`,
    schemaKey === 'HUAWEI_GPON' ? 'enable\nconfig' : 'enable\nconfigure terminal'
  ];

  const allCliBlocks = [...cliHeader];
  let readyCount = 0;
  let incompleteCount = 0;
  let totalServicePorts = 0;

  sourceOnts.forEach((ont, index) => {
    const ov = customOverrides[String(ont.id)] || {};
    const details = ont.ontDetails || {};
    const raw = ont.rawData && typeof ont.rawData === 'object' ? ont.rawData : {};

    // Source F/S/P from ONT details, servicePort, or rawData
    const sourceFspRaw = firstNonEmpty(details.fsp, ont.servicePort, raw.fsp);
    let autoMappedFsp = sourceFspRaw;
    if (sourceFspRaw) {
      const parsedSrc = parseFsp(sourceFspRaw);
      if (parsedSrc) {
        const targetSlot =
          primaryTargetSlot !== null && boardSlots.size > 0 && !boardSlots.has(parsedSrc.slot)
            ? primaryTargetSlot
            : parsedSrc.slot;
        autoMappedFsp = schema.twoPartFsp
          ? `${targetSlot}/${parsedSrc.port}`
          : `${parsedSrc.frame}/${targetSlot}/${parsedSrc.port}`;
      }
    }

    // Resolve ALL service ports for this ONT
    // Priority:
    //  1. Per-ONT explicit servicePorts array override (or per-ONT vlan/gemPort comma-list override)
    //  2. Global user-edited defaults.servicePorts (when user explicitly configured Step 2 service-ports)
    //  3. Per-ONT synced servicePorts from DB (ontDetails.servicePorts / rawData.service_ports)
    //  4. Target OLT configured oltVlans -> Source OLT configured oltVlans (all VLAN+GEM pairs!)
    //  5. Fallback single ONT vlan field
    const ontSyncedServicePorts = extractOntServicePorts(ont);
    let resolvedServicePorts = [];
    let servicePortSource = 'none';

    if (Array.isArray(ov.servicePorts) && ov.servicePorts.length > 0) {
      resolvedServicePorts = dedupeServicePorts(ov.servicePorts);
      servicePortSource = 'ont-override';
    } else if (ov.vlan || ov.gemPort) {
      resolvedServicePorts = parseLegacyVlanGemInputs(
        ov.vlan || oltDetectedServicePorts.map((s) => s.vlan).join(','),
        ov.gemPort || oltDetectedServicePorts.map((s) => s.gemPort).join(',')
      );
      servicePortSource = 'ont-override';
    } else if (userDefaultServicePorts.length > 0 && defaults.applyServicePortsToAll !== false) {
      // If ONT has its own synced service ports AND user did not explicitly force-overwrite, preserve ONT-specific ports unless user opted in
      if (ontSyncedServicePorts.length > 0 && defaults.overrideSyncedServicePorts !== true) {
        resolvedServicePorts = ontSyncedServicePorts;
        servicePortSource = 'ont-synced';
      } else {
        resolvedServicePorts = userDefaultServicePorts;
        servicePortSource = 'global-default';
      }
    } else if (ontSyncedServicePorts.length > 0) {
      resolvedServicePorts = ontSyncedServicePorts;
      servicePortSource = 'ont-synced';
    } else if (oltDetectedServicePorts.length > 0) {
      resolvedServicePorts = oltDetectedServicePorts;
      servicePortSource = targetDefaults.servicePorts.length > 0 ? 'target-olt' : 'source-olt';
    } else if (ont.vlan) {
      resolvedServicePorts = parseLegacyVlanGemInputs(String(ont.vlan), defaults.gemPort || '1');
      servicePortSource = 'ont-vlan';
    }

    const resolvedId = resolvedIdentifiers instanceof Map ? resolvedIdentifiers.get(ont.id) || null : null;
    const rawOntSn = firstNonEmpty(ont.serialNumber, details.serialNumber, raw.sn);
    const rawOntMac = firstNonEmpty(ont.macAddress, raw.mac, isMacLike(rawOntSn) ? rawOntSn : '');

    // For GPON target: never let a raw EPON MAC silently pass as a GPON Serial Number — use TR-069 resolved SN!
    // Always normalize SN to Target OLT's predefined vendor pattern (e.g. Huawei strips ":" -> HWTC0D588C9C).
    const snFormatPref = defaults.snFormat || 'auto';
    const rawCandidateSerial = firstNonEmpty(
      ov.serialNumber,
      resolvedId?.serialNumber,
      targetTech === 'GPON' && isMacLike(rawOntSn) ? '' : rawOntSn
    );
    const effectiveSerial =
      targetTech === 'GPON' && rawCandidateSerial
        ? formatGponSnForSchema(rawCandidateSerial, schemaKey, snFormatPref)
        : rawCandidateSerial;
    const snAutoFormatted = Boolean(rawCandidateSerial && effectiveSerial && rawCandidateSerial !== effectiveSerial);
    const effectiveMacRaw = firstNonEmpty(ov.macAddress, resolvedId?.macAddress, rawOntMac);
    const effectiveMac = targetTech === 'EPON' && effectiveMacRaw ? formatMacForSchema(effectiveMacRaw, schemaKey) : effectiveMacRaw;

    const merged = {
      sourceOntDbId: ont.id,
      serialNumber: effectiveSerial,
      rawSourceSerial: rawCandidateSerial || rawOntSn,
      snAutoFormatted,
      snFormatPref,
      macAddress: effectiveMac,
      sourceEponMac: rawOntMac ? formatMacDotted(rawOntMac) || rawOntMac : '',
      sourceMacColon: rawOntMac ? formatMacColon(rawOntMac) || rawOntMac : '',
      identifierResolution: resolvedId,
      fsp: firstNonEmpty(ov.fsp, defaults.fsp, autoMappedFsp, sourceFspRaw),
      ontId: firstNonEmpty(
        ov.ontId,
        defaults.autoAssignOntId ? String(index) : '',
        ont.ontId,
        details.ontId,
        raw.ont_id,
        String(index)
      ),
      lineProfileId: firstNonEmpty(
        ov.lineProfileId,
        defaults.lineProfileId,
        details.lineProfileId,
        raw.line_profile_id,
        targetDefaults.lineProfileId,
        sourceDefaults.lineProfileId
      ),
      serviceProfileId: firstNonEmpty(
        ov.serviceProfileId,
        defaults.serviceProfileId,
        details.serviceProfileId,
        raw.service_profile_id,
        targetDefaults.serviceProfileId,
        sourceDefaults.serviceProfileId
      ),
      // Keep comma-joined summaries for backward compatibility & quick table glance
      gemPort: resolvedServicePorts.map((sp) => sp.gemPort).filter(Boolean).join(', '),
      vlan: resolvedServicePorts.map((sp) => sp.vlan).filter(Boolean).join(', '),
      servicePorts: resolvedServicePorts,
      servicePortSource,
      onuProfile: firstNonEmpty(ov.onuProfile, defaults.onuProfile),
      description: firstNonEmpty(ov.description, ont.description, details.description, raw.description, `ONT-${ont.ontId || ont.id}`)
    };

    const missingFields = [];
    const fieldErrors = [];

    for (const field of schema.fields) {
      const val = merged[field.key];
      if (field.required && (!val || val === 'N/A' || val === 'Unknown')) {
        missingFields.push(field.key);
      }
    }

    // Strict cross-technology identifier validation:
    // GPON targets MUST have a valid GPON PON SN (never an EPON MAC like D0:5F:AF:07:C9:20 or d05f.af07.c920)
    if (targetTech === 'GPON' && merged.serialNumber && isMacLike(merged.serialNumber)) {
      fieldErrors.push(
        `EPON MAC "${merged.serialNumber}" cannot be used as GPON Serial Number — resolve PON SN via TR-069 or enter 12-char/16-hex GPON SN`
      );
    }
    if (targetTech === 'EPON' && merged.macAddress && !normalizeMacHex(merged.macAddress)) {
      fieldErrors.push(`Invalid EPON MAC address "${merged.macAddress}" (expected xxxx.xxxx.xxxx or xx:xx:xx:xx:xx:xx)`);
    }

    // Validate service ports (multi VLAN + GEM; optional when schema.requiresServicePorts === false, e.g. BDCOM GPON)
    if (resolvedServicePorts.length === 0) {
      if (schema.requiresServicePorts !== false) {
        missingFields.push('servicePorts');
        fieldErrors.push('At least 1 Service Port (VLAN' + (schema.requiresGemPort ? ' + GEM Port' : '') + ') is required');
      }
    } else {
      resolvedServicePorts.forEach((sp, spIdx) => {
        if (!sp.vlan || !/^\d+$/.test(sp.vlan) || Number(sp.vlan) < 1 || Number(sp.vlan) > 4094) {
          fieldErrors.push(`Service Port #${spIdx + 1}: invalid VLAN "${sp.vlan || ''}" (must be 1–4094)`);
        }
        if (
          sp.userVlan &&
          String(sp.userVlan).toLowerCase() !== 'untagged' &&
          (!/^\d+$/.test(sp.userVlan) || Number(sp.userVlan) < 1 || Number(sp.userVlan) > 4094)
        ) {
          fieldErrors.push(`Service Port #${spIdx + 1}: invalid User-VLAN "${sp.userVlan}"`);
        }
        if (schema.requiresGemPort) {
          if (!sp.gemPort || !/^\d+$/.test(sp.gemPort) || Number(sp.gemPort) < 0 || Number(sp.gemPort) > 4095) {
            fieldErrors.push(`Service Port #${spIdx + 1} (VLAN ${sp.vlan || '?'}): valid GEM Port ID required`);
          }
        }
      });
    }

    // Format & service board validation
    if (merged.fsp) {
      const parsed = parseFsp(merged.fsp);
      if (!parsed) {
        fieldErrors.push('Invalid F/S/P format (expected e.g. 0/1/0 or 0/1)');
      } else if (boardSlots.size > 0 && !boardSlots.has(parsed.slot)) {
        fieldErrors.push(
          `Target service board slot ${parsed.slot} not found on ${targetOlt.name} (available slots: ${Array.from(boardSlots).join(', ')})`
        );
      }
    }

    const isValid = missingFields.length === 0 && fieldErrors.length === 0;
    const cliLines = isValid ? buildCliForOnt(schemaKey, merged) : [];

    if (isValid) {
      readyCount += 1;
      totalServicePorts += resolvedServicePorts.length;
      allCliBlocks.push(
        `! --- ONT #${index + 1}: ${merged.description} (${merged.serialNumber || merged.macAddress}) | ${resolvedServicePorts.length} service-port(s) ---`
      );
      allCliBlocks.push(...cliLines);
    } else {
      incompleteCount += 1;
    }

    plannedOnts.push({
      ...merged,
      sourcePort: details.fsp || ont.servicePort || '—',
      sourceStatus: ont.status || details.runState || 'unknown',
      missingFields,
      fieldErrors,
      isValid,
      cliLines
    });
  });

  allCliBlocks.push(schemaKey === 'HUAWEI_GPON' ? 'save\nquit' : 'write memory\nend');

  const detectedDefaults = {
    lineProfileId: targetDefaults.lineProfileId || sourceDefaults.lineProfileId || '',
    serviceProfileId: targetDefaults.serviceProfileId || sourceDefaults.serviceProfileId || '',
    servicePorts: userDefaultServicePorts.length > 0 ? userDefaultServicePorts : oltDetectedServicePorts
  };

  const snPattern = VENDOR_SN_PATTERNS[schemaKey] || VENDOR_SN_PATTERNS.GENERIC_GPON;
  const snAutoFormattedCount = plannedOnts.filter((o) => o.snAutoFormatted).length;
  if (snAutoFormattedCount > 0) {
    const sample = plannedOnts.find((o) => o.snAutoFormatted);
    boardWarnings.push(
      `Vendor SN format rule applied (${snPattern.label}): auto-formatted ${snAutoFormattedCount} ONT serial(s) (e.g. ${sample.rawSourceSerial} → ${sample.serialNumber}). ${snPattern.rule}`
    );
  }

  return {
    sourceTech,
    targetTech,
    schemaKey,
    schema,
    snPattern,
    snAutoFormattedCount,
    boardWarnings,
    detectedDefaults,
    resolutionSummary: resolutionSummary || {
      triggered: false,
      direction: 'NONE',
      totalChecked: 0,
      resolvedCount: 0,
      unresolvedCount: 0,
      bySource: {}
    },
    totalOnts: sourceOnts.length,
    totalServicePorts,
    readyCount,
    incompleteCount,
    allValid: incompleteCount === 0 && sourceOnts.length > 0,
    plannedOnts,
    generatedCli: allCliBlocks.join('\n')
  };
}

async function executeCliOnTargetOlt(targetOlt, cliScript) {
  const host = targetOlt.sshHost || targetOlt.ipAddress;
  if (!host || !targetOlt.sshUsername) {
    throw new Error(`Target OLT "${targetOlt.name}" is missing SSH host/username credentials.`);
  }

  const ssh = new NodeSSH();
  try {
    await ssh.connect({
      host,
      port: Number(targetOlt.sshPort) || 22,
      username: targetOlt.sshUsername,
      password: targetOlt.sshPassword || undefined,
      privateKey: targetOlt.sshKey || undefined,
      readyTimeout: 12000,
      tryKeyboard: true
    });

    if (ssh.connection && typeof ssh.connection.on === 'function') {
      ssh.connection.on('error', (err) => {
        const msg = String(err?.message || '');
        if (!/SSH_Main_Disconnect|closed by SSH Server|ECONNRESET/i.test(msg)) {
          console.warn(`[DeviceMigration][SSH] Connection error on ${host}:`, msg);
        }
      });
    }

    const lines = cliScript
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('!'));

    const transcript = await new Promise((resolve, reject) => {
      ssh
        .requestShell({ term: 'vt100', rows: 40, cols: 200 })
        .then((stream) => {
          let out = '';
          let idx = 0;
          const guard = setTimeout(() => {
            try {
              stream.end();
            } catch {}
            resolve(out);
          }, Math.max(15000, lines.length * 900));

          const pump = () => {
            if (idx < lines.length) {
              stream.write(`${lines[idx]}\n`);
              idx += 1;
              setTimeout(pump, Number(targetOlt.commandDelay) || 500);
            } else {
              setTimeout(() => {
                clearTimeout(guard);
                try {
                  stream.end();
                } catch {}
                resolve(out);
              }, 2500);
            }
          };

          stream.on('data', (d) => {
            out += d.toString('utf8');
          });
          stream.on('close', () => {
            clearTimeout(guard);
            resolve(out);
          });
          stream.on('error', (err) => {
            clearTimeout(guard);
            reject(err);
          });
          setTimeout(pump, 500);
        })
        .catch(reject);
    });

    return { ok: true, transcript: transcript.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '') };
  } finally {
    try {
      ssh.dispose();
    } catch {}
  }
}

module.exports = {
  MIGRATION_FIELD_SCHEMAS,
  VENDOR_SN_PATTERNS,
  formatGponSnForSchema,
  detectOltTech,
  resolveSchemaKey,
  resolveOltServicePorts,
  extractOntServicePorts,
  normalizeMacHex,
  formatMacColon,
  formatMacDotted,
  isMacLike,
  isValidGponSerial,
  resolveCrossTechIdentifiers,
  validateAndPlanMigration,
  executeCliOnTargetOlt
};

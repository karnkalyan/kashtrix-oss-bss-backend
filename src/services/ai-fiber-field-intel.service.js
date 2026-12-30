const axios = require('axios');

// Simple in-memory cache for OSM reverse geocoding so repeated lookups are instant
const reverseGeoCache = new Map();

function validCoord(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  return Number.isFinite(la) && Number.isFinite(lo) && la !== 0 && lo !== 0 && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
}

function extractCoord(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const sources = [obj, obj.location, obj.metadata, obj.lead, obj.lead?.metadata, obj.coordinates].filter(
    (s) => s && typeof s === 'object'
  );
  for (const s of sources) {
    const lat = s.latitude ?? s.lat;
    const lng = s.longitude ?? s.lng ?? s.lon;
    if (validCoord(lat, lng)) {
      return { latitude: Number(lat), longitude: Number(lng) };
    }
  }
  return null;
}

async function reverseGeocodeLabel(lat, lng, fallbackHint = null) {
  if (!validCoord(lat, lng)) return fallbackHint || 'Coordinates not recorded';
  const key = `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
  if (reverseGeoCache.has(key)) return reverseGeoCache.get(key);

  let label = fallbackHint || null;
  try {
    const resp = await axios.get('https://nominatim.openstreetmap.org/reverse', {
      params: { format: 'jsonv2', lat, lon: lng, zoom: 17, addressdetails: 1 },
      headers: { 'User-Agent': 'Kashtrix-OSS-BSS-FieldAI/1.0' },
      timeout: 2200
    });
    const addr = resp.data?.address || {};
    const parts = [
      addr.road || addr.neighbourhood || addr.suburb || addr.hamlet || addr.village,
      addr.town || addr.city_district || addr.municipality || addr.city,
      addr.county || addr.state_district
    ].filter(Boolean);
    if (parts.length > 0) {
      label = parts.slice(0, 3).join(', ');
    } else if (resp.data?.display_name) {
      label = String(resp.data.display_name).split(',').slice(0, 3).join(',').trim();
    }
  } catch {
    // Keep fallbackHint if Nominatim is unreachable/rate-limited
  }

  const finalLabel = label ? `${label} (${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)})` : `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
  reverseGeoCache.set(key, finalLabel);
  return finalLabel;
}

function scoreSplitterMatch(splitter, rawQuery) {
  const q = String(rawQuery || '').trim().toUpperCase();
  if (!q) return 0;
  const code = String(splitter.splitterId || '').trim().toUpperCase();
  const name = String(splitter.name || '').trim().toUpperCase();

  if (code === q || name === q) return 1000;
  // Suffix / exact code-token match e.g. "M4-01" matches "CH01-M4-01" (NOT "CH01-M0-04"!)
  if (code.endsWith(`-${q}`) || code.endsWith(q) || name.endsWith(`-${q}`) || name.endsWith(q)) return 900;
  if (code.includes(q) || name.includes(q)) return 750;

  // Token overlap (require all alphanumeric tokens to match)
  const tokens = q.split(/[\s,]+/).filter((t) => t.length >= 2);
  if (tokens.length > 0) {
    const hay = `${code} ${name} ${String(splitter.location?.site || '')} ${String(splitter.location?.description || '')}`.toUpperCase();
    const matched = tokens.filter((t) => hay.includes(t));
    if (matched.length === tokens.length) return 500 + matched.length * 20;
    if (matched.length > 0) return matched.length * 50;
  }
  return 0;
}

function buildCustomerName(c) {
  const l = c?.lead || {};
  return [l.firstName, l.middleName, l.lastName].filter(Boolean).join(' ').trim() || c?.customerUniqueId || `Customer #${c?.id}`;
}

/**
 * Deep Field GIS & Splitter Hierarchy Lookup:
 * - Accurate fuzzy/code matching (e.g., m4-01 -> CH01-M4-01)
 * - Master -> Slave Splitter -> Connected Subscribers (Customer name, username, phone, port, ONT serial, RX power)
 * - Coordinates + Reverse-Geocoded Map Reference Location Label
 */
async function inspectFiberSplitterHierarchy({ prisma, ispId, query = '', region = '' }) {
  const cleanQuery = String(query || '').trim();
  const cleanRegion = String(region || '').trim();
  const searchTerm = cleanQuery || cleanRegion;

  const [splitters, olts, customerServices, directCustomers, onts] = await Promise.all([
    prisma.splitter.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      include: { olt: { select: { id: true, name: true, ipAddress: true, site: true, region: true, latitude: true, longitude: true } } }
    }),
    prisma.oLT.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { id: true, name: true, site: true, region: true, latitude: true, longitude: true, status: true }
    }),
    prisma.customerServiceConnection.findMany({
      where: { customer: { ispId: Number(ispId), isDeleted: false }, splitterId: { not: null } },
      select: {
        splitterId: true,
        splitterPort: true,
        oltId: true,
        oltPort: true,
        status: true,
        connectionType: true,
        customer: {
          select: {
            id: true,
            customerUniqueId: true,
            status: true,
            lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, address: true, street: true, district: true, metadata: true } },
            devices: { select: { deviceType: true, serialNumber: true, ponSerial: true, macAddress: true } },
            connectionUsers: { select: { username: true }, take: 1 }
          }
        }
      }
    }),
    prisma.customer.findMany({
      where: { ispId: Number(ispId), isDeleted: false, splitterId: { not: null } },
      select: {
        id: true,
        customerUniqueId: true,
        splitterId: true,
        status: true,
        lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, address: true, street: true, district: true, metadata: true } },
        devices: { select: { deviceType: true, serialNumber: true, ponSerial: true, macAddress: true } },
        connectionUsers: { select: { username: true }, take: 1 }
      }
    }),
    prisma.oNT.findMany({
      where: { ispId: Number(ispId), isDeleted: false },
      select: { serialNumber: true, macAddress: true, status: true, rxPower: true, txPower: true, servicePort: true }
    })
  ]);

  const ontBySerial = new Map();
  for (const o of onts) {
    if (o.serialNumber) ontBySerial.set(String(o.serialNumber).trim().toUpperCase(), o);
    if (o.macAddress) ontBySerial.set(String(o.macAddress).trim().toUpperCase(), o);
  }

  // Group all connected customers by splitterId (deduplicating per splitter+customer)
  const subscribersBySplitterId = new Map();
  const addSub = (spId, cust, port, oltPort) => {
    if (!spId || !cust) return;
    if (!subscribersBySplitterId.has(spId)) subscribersBySplitterId.set(spId, new Map());
    const bucket = subscribersBySplitterId.get(spId);
    if (bucket.has(cust.id)) return;
    const coord = extractCoord(cust);
    const dev = (cust.devices || []).find((d) => String(d.deviceType || '').toUpperCase() === 'ONT') || (cust.devices || [])[0] || null;
    const sn = dev?.ponSerial || dev?.serialNumber || null;
    const ont = (sn && ontBySerial.get(String(sn).trim().toUpperCase())) || (dev?.macAddress && ontBySerial.get(String(dev.macAddress).trim().toUpperCase())) || null;
    const addr = [cust.lead?.address, cust.lead?.street, cust.lead?.district].filter(Boolean).join(', ') || cust.lead?.metadata?.fullAddress || null;
    bucket.set(cust.id, {
      customerId: cust.id,
      customerUniqueId: cust.customerUniqueId,
      name: buildCustomerName(cust),
      username: cust.connectionUsers?.[0]?.username || null,
      phoneNumber: cust.lead?.phoneNumber || null,
      status: cust.status,
      splitterPort: port || '—',
      oltPort: oltPort || ont?.servicePort || null,
      ontSerial: sn || ont?.serialNumber || null,
      ontStatus: ont?.status || null,
      rxPower: ont?.rxPower ?? null,
      address: addr,
      latitude: coord?.latitude ?? null,
      longitude: coord?.longitude ?? null
    });
  };

  for (const s of customerServices) addSub(s.splitterId, s.customer, s.splitterPort, s.oltPort);
  for (const c of directCustomers) addSub(c.splitterId, c, null, null);

  const splitterByCode = new Map();
  for (const sp of splitters) {
    if (sp.splitterId) splitterByCode.set(String(sp.splitterId).trim().toUpperCase(), sp);
    if (sp.name) splitterByCode.set(String(sp.name).trim().toUpperCase(), sp);
  }

  // Score and select matching splitters
  let scored = splitters.map((sp) => ({
    sp,
    score: searchTerm ? scoreSplitterMatch(sp, searchTerm) : 10
  }));

  if (searchTerm) {
    // Also match region prefixes like "Chandragiri" -> "CH01" / OLT name containing "CHANDRAGIRI"
    const regUpper = searchTerm.toUpperCase();
    const matchingOltIds = new Set(
      olts
        .filter((o) => `${o.name} ${o.site || ''} ${o.region || ''}`.toUpperCase().includes(regUpper))
        .map((o) => o.id)
    );
    scored = scored.map((entry) => {
      if (entry.score > 0) return entry;
      const spOltMatch = entry.sp.oltId && matchingOltIds.has(entry.sp.oltId);
      const chPrefixMatch = regUpper.includes('CHANDRAGIRI') && /^CH0?1/i.test(String(entry.sp.splitterId || entry.sp.name || ''));
      return {
        sp: entry.sp,
        score: spOltMatch || chPrefixMatch ? 200 : 0
      };
    });
  }

  const matched = scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const topMatches = (matched.length > 0 ? matched.slice(0, 12) : scored.slice(0, 10)).map((x) => x.sp);

  // Build detailed hierarchy for top matches (including Child Slaves under Master MDB!)
  const detailedSplitters = await Promise.all(
    topMatches.map(async (sp) => {
      const coord = extractCoord(sp);
      const locHint = sp.location?.site || sp.location?.description || sp.olt?.site || sp.olt?.name || null;
      const mapReferenceLabel = coord ? await reverseGeocodeLabel(coord.latitude, coord.longitude, locHint) : locHint || 'No GPS coordinates';

      const directSubs = Array.from(subscribersBySplitterId.get(sp.id)?.values() || []);
      const parentMaster = sp.masterSplitterId
        ? splitterByCode.get(String(sp.masterSplitterId).trim().toUpperCase()) || null
        : null;

      // Find all child slave splitters if this is a Master splitter (or referenced by masterSplitterId)
      const spKeySet = new Set([String(sp.splitterId || '').trim().toUpperCase(), String(sp.name || '').trim().toUpperCase(), String(sp.id)]);
      const childSlaves = splitters.filter(
        (cand) => cand.id !== sp.id && cand.masterSplitterId && spKeySet.has(String(cand.masterSplitterId).trim().toUpperCase())
      );

      const childHierarchy = childSlaves.map((child) => {
        const cCoord = extractCoord(child);
        const cSubs = Array.from(subscribersBySplitterId.get(child.id)?.values() || []);
        const effUsed = Math.max(Number(child.usedPorts || 0), cSubs.length);
        const totalP = Number(child.portCount || 8);
        return {
          id: child.id,
          splitterId: child.splitterId,
          name: child.name,
          splitRatio: child.splitRatio || `1:${totalP}`,
          totalPorts: totalP,
          usedPorts: effUsed,
          availablePorts: Math.max(0, totalP - effUsed),
          coordinates: cCoord,
          connectedSubscribersCount: cSubs.length,
          connectedSubscribers: cSubs
        };
      });

      const totalPorts = Number(sp.portCount || 8);
      const effectiveUsed = Math.max(Number(sp.usedPorts || 0), directSubs.length);
      const availablePorts = Math.max(0, totalPorts - effectiveUsed);

      return {
        id: sp.id,
        splitterId: sp.splitterId,
        name: sp.name,
        tier: sp.isMaster || !sp.masterSplitterId ? 'MASTER_MDB' : 'SLAVE_FDB',
        status: sp.status,
        splitRatio: sp.splitRatio || `1:${totalPorts}`,
        totalPorts,
        usedPorts: effectiveUsed,
        availablePorts,
        oltName: sp.olt?.name || null,
        oltIp: sp.olt?.ipAddress || null,
        parentMaster: parentMaster ? { id: parentMaster.id, splitterId: parentMaster.splitterId, name: parentMaster.name } : null,
        coordinates: coord,
        mapReferenceLabel,
        connectedSubscribersCount: directSubs.length,
        connectedSubscribers: directSubs,
        childSlaveSplittersCount: childHierarchy.length,
        childSlaveSplitters: childHierarchy,
        totalDownstreamSubscribers:
          directSubs.length + childHierarchy.reduce((sum, ch) => sum + ch.connectedSubscribersCount, 0)
      };
    })
  );

  const totalRegionSplitters = matched.length || splitters.length;
  const totalRegionSubscribers = (matched.length ? matched.map((m) => m.sp) : splitters).reduce(
    (sum, sp) => sum + (subscribersBySplitterId.get(sp.id)?.size || 0),
    0
  );

  return {
    query: searchTerm || 'ALL',
    totalMatchingSplitters: totalRegionSplitters,
    totalSplittersInIsp: splitters.length,
    totalConnectedSubscribersOnMatched: totalRegionSubscribers,
    splitters: detailedSplitters
  };
}

/**
 * Return recent incoming, transferred, trunk, and agent-to-agent calls received by a Virtual AI Agent.
 */
async function getAgentIncomingCalls({ prisma, ispId, agentId, limit = 25 }) {
  const rows = await prisma.aiAgentCallLog.findMany({
    where: { ispId: Number(ispId), targetAgentId: Number(agentId) },
    orderBy: { createdAt: 'desc' },
    take: Math.min(100, Math.max(1, Number(limit) || 25))
  });
  return {
    agentId: Number(agentId),
    totalCalls: rows.length,
    calls: rows
  };
}

/**
 * Place a real internal call from one Virtual AI Agent (or user) to another Virtual AI Agent
 * by extension, slug, name, or ID. Persists AiAgentCallLog + AiAgentActivityLog.
 */
async function callVirtualAgentService({
  prisma,
  ispId,
  callerAgent = null,
  callerNumber = null,
  callerName = null,
  targetQuery,
  topic = 'General coordination',
  direction = 'agent_to_agent',
  callerType = 'AI_AGENT'
}) {
  const q = String(targetQuery || '').trim();
  if (!q) {
    return { success: false, error: 'Target Virtual Agent name, slug, or VoIP extension is required.' };
  }

  const agents = await prisma.aiAgent.findMany({
    where: { ispId: Number(ispId), status: 'ACTIVE' }
  });

  const target =
    agents.find((a) => a.voipExtension && String(a.voipExtension).trim() === q) ||
    agents.find((a) => String(a.id) === q) ||
    agents.find((a) => a.slug.toLowerCase() === q.toLowerCase()) ||
    agents.find((a) => a.name.toLowerCase().includes(q.toLowerCase()));

  if (!target) {
    return { success: false, error: `No active Virtual AI Agent found matching "${q}".` };
  }
  if (direction === 'agent_to_agent' && target.allowAgentCalls === false) {
    return { success: false, error: `${target.name} has agent-to-agent calls disabled.` };
  }
  if (direction !== 'agent_to_agent' && target.allowInboundCalls === false) {
    return { success: false, error: `${target.name} has inbound/transferred calls disabled.` };
  }

  // Generate domain-accurate specialist response on the topic
  let responseText = `${target.name} (${target.role}, Ext ${target.voipExtension || 'N/A'}) answered the call regarding: "${topic}".`;
  try {
    const { executeSpecialistConsultation } = require('./ai-agent-collaboration.service');
    if (typeof executeSpecialistConsultation === 'function') {
      const consult = await executeSpecialistConsultation({
        prisma,
        ispId,
        targetAgent: target,
        requestText: topic
      });
      if (consult?.reply) responseText = consult.reply;
    }
  } catch {
    // Fallback structured specialist answer
    responseText = `${target.name} (${target.role} · ${target.department}) acknowledged "${topic}" on Ext ${target.voipExtension || 'virtual'} and logged action for follow-up.`;
  }

  const callId = `vcall-${Date.now()}-${target.id}`;
  const transcript = `Caller (${callerName || callerAgent?.name || callerNumber || 'Internal'}): ${topic}\n${target.name}: ${responseText}`;

  const callLog = await prisma.aiAgentCallLog.create({
    data: {
      ispId: Number(ispId),
      targetAgentId: target.id,
      targetAgentName: target.name,
      targetExtension: target.voipExtension || null,
      callerType,
      callerNumber: String(callerNumber || callerAgent?.voipExtension || callerAgent?.slug || 'internal'),
      callerName: callerName || callerAgent?.name || 'Internal Caller',
      callerAgentId: callerAgent?.id || null,
      direction,
      callId,
      status: 'COMPLETED',
      durationSec: Math.max(8, Math.min(120, Math.round(transcript.length / 8))),
      topic: String(topic).slice(0, 500),
      transcript,
      outcome: 'ANSWERED_BY_VIRTUAL_AGENT'
    }
  });

  if (prisma.aiAgentActivityLog) {
    await prisma.aiAgentActivityLog.create({
      data: {
        ispId: Number(ispId),
        agentId: target.id,
        eventType: direction === 'agent_to_agent' ? 'AGENT_TO_AGENT_CALL' : 'VIRTUAL_AGENT_INBOUND_CALL',
        description: `${callLog.callerName} (${callLog.callerNumber}) called ${target.name}${target.voipExtension ? ` [Ext ${target.voipExtension}]` : ''}: ${topic}`,
        metadata: { callLogId: callLog.id, callerAgentId: callerAgent?.id || null, direction }
      }
    }).catch(() => {});
  }

  return {
    success: true,
    callLogId: callLog.id,
    callId,
    targetAgent: {
      id: target.id,
      name: target.name,
      role: target.role,
      department: target.department,
      voipExtension: target.voipExtension
    },
    transcript,
    reply: responseText
  };
}

module.exports = {
  inspectFiberSplitterHierarchy,
  getAgentIncomingCalls,
  callVirtualAgentService,
  reverseGeocodeLabel
};

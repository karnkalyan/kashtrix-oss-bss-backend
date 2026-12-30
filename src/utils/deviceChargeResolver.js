/**
 * Resolve a customer's assigned Inventory / CustomerDevice item name & referenceId
 * for package addon charges (ONT, Router, Drop Wire, STB) so OrderDetail never stays
 * stuck on generic fallback codes like INT-DR when a specific accounting item was chosen.
 */
async function buildDeviceInventoryLookup(prisma, devices = []) {
  const list = Array.isArray(devices) ? devices : [];
  const invIds = Array.from(new Set(list.map(d => Number(d?.inventoryItemId)).filter(Boolean)));
  const serials = Array.from(new Set(
    list.flatMap(d => [d?.serialNumber, d?.ponSerial, d?.macAddress]).map(s => String(s || '').trim()).filter(Boolean)
  ));
  const names = Array.from(new Set(
    list.flatMap(d => [d?.accountingItemName, d?.model, [d?.brand, d?.model].filter(Boolean).join(' ')])
      .map(s => String(s || '').trim())
      .filter(Boolean)
  ));

  const orConds = [];
  if (invIds.length > 0) orConds.push({ id: { in: invIds } });
  if (serials.length > 0) orConds.push({ serialNumber: { in: serials } });
  if (names.length > 0) orConds.push({ name: { in: names } });

  const invRows = orConds.length > 0
    ? await prisma.inventoryItem.findMany({
        where: { OR: orConds },
        select: { id: true, name: true, itemCode: true, serialNumber: true }
      }).catch(() => [])
    : [];

  const byId = new Map();
  const bySerial = new Map();
  const byName = new Map();
  for (const r of invRows) {
    byId.set(Number(r.id), r);
    if (r.serialNumber) bySerial.set(String(r.serialNumber).trim().toUpperCase(), r);
    if (r.name && (!byName.has(r.name.trim().toLowerCase()) || r.itemCode)) {
      byName.set(r.name.trim().toLowerCase(), r);
    }
  }
  return { byId, bySerial, byName };
}

function formatReferenceCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code || code === 'INT-DR' || code === 'DR') return null;
  return code.startsWith('INT-') ? code : `INT-${code}`;
}

function resolveChargeDeviceLine(otc, devices = [], invLookup = null, fallbackLabel = null) {
  const list = Array.isArray(devices) ? devices : [];
  const cType = String(otc?.itemType || '').toUpperCase();
  const baseOtcName = String(otc?.name || 'One-Time Charge').trim();
  const refUpper = String(otc?.referenceId || '').toUpperCase();

  const isDwOtc = cType === 'DROP_WIRE' || /drop\s*wire|dropwire/i.test(baseOtcName) || refUpper === 'INT-DW';
  const isOntOtc = cType === 'ONT' || /\bont\b|douplex\s*router|duplex\s*router/i.test(baseOtcName) || refUpper === 'INT-DR';
  const isRouterOtc = cType === 'ROUTER' || /router/i.test(baseOtcName);
  const isStbOtc = cType === 'SET_TOP_BOX' || /\bstb\b|set\s*top\s*box/i.test(baseOtcName);

  let matchedDev = null;
  if (isDwOtc) {
    matchedDev = list.find(d => String(d?.deviceType || d?.type || '').toUpperCase() === 'DROPWIRE');
  } else if (isOntOtc || isRouterOtc) {
    matchedDev = list.find(d => ['ONT', 'ONU'].includes(String(d?.deviceType || d?.type || '').toUpperCase()))
      || list.find(d => String(d?.deviceType || d?.type || '').toUpperCase() === 'ROUTER');
  } else if (isStbOtc) {
    matchedDev = list.find(d => String(d?.deviceType || d?.type || '').toUpperCase() === 'STB');
  }

  let matchedInv = null;
  if (matchedDev && invLookup) {
    if (matchedDev.inventoryItemId && invLookup.byId.has(Number(matchedDev.inventoryItemId))) {
      matchedInv = invLookup.byId.get(Number(matchedDev.inventoryItemId));
    }
    if (!matchedInv) {
      for (const sn of [matchedDev.serialNumber, matchedDev.ponSerial, matchedDev.macAddress]) {
        const key = String(sn || '').trim().toUpperCase();
        if (key && invLookup.bySerial.has(key)) {
          matchedInv = invLookup.bySerial.get(key);
          break;
        }
      }
    }
    if (!matchedInv) {
      for (const nm of [matchedDev.accountingItemName, matchedDev.model, [matchedDev.brand, matchedDev.model].filter(Boolean).join(' ')]) {
        const key = String(nm || '').trim().toLowerCase();
        if (key && invLookup.byName.has(key)) {
          matchedInv = invLookup.byName.get(key);
          break;
        }
      }
    }
  }

  const selectedDevName = String(
    matchedDev?.accountingItemName ||
    matchedInv?.name ||
    [matchedDev?.brand, matchedDev?.model].filter(Boolean).join(' ') ||
    ''
  ).trim();
  const matchedDevSerial = String(matchedDev?.serialNumber || matchedDev?.ponSerial || '').trim();
  const matchedDevType = String(matchedDev?.deviceType || matchedDev?.type || '').toUpperCase();

  let itemName = fallbackLabel || baseOtcName;
  if (selectedDevName) {
    if (isOntOtc || isRouterOtc) {
      const typePrefix = ['ONT', 'ONU'].includes(matchedDevType) ? 'ONT' : (matchedDevType === 'ROUTER' ? 'Router' : 'ONT');
      itemName = matchedDevSerial
        ? `${typePrefix} - ${selectedDevName} - ${matchedDevSerial}`
        : `${typePrefix} - ${selectedDevName}`;
    } else if (isDwOtc) {
      itemName = selectedDevName.toLowerCase() !== baseOtcName.toLowerCase()
        ? `Drop Wire - ${selectedDevName}`
        : baseOtcName;
    } else if (selectedDevName.toLowerCase() !== baseOtcName.toLowerCase()) {
      itemName = matchedDevSerial
        ? `${baseOtcName} - ${selectedDevName} - ${matchedDevSerial}`
        : `${baseOtcName} - ${selectedDevName}`;
    }
  }

  const invRef = (isOntOtc || isRouterOtc || isStbOtc || isDwOtc) ? formatReferenceCode(matchedInv?.itemCode) : null;
  const referenceId = invRef || otc?.referenceId || null;

  return { itemName, referenceId, matchedDev, matchedInv };
}

module.exports = {
  buildDeviceInventoryLookup,
  resolveChargeDeviceLine,
  formatReferenceCode
};

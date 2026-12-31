const fs = require('fs');
const path = require('path');
const { Prisma } = require('@prisma/client');

/**
 * Get all map folders and files
 */
async function listMapFolders(req, res, next) {
    try {
        const ispId = req.ispId;
        const folders = await req.prisma.MapFolder.findMany({
            where: { ispId },
            orderBy: { createdAt: 'asc' },
            include: {
                files: {
                    orderBy: { createdAt: 'asc' },
                    select: { id: true, name: true, fileName: true, data: true, createdAt: true, updatedAt: true }
                }
            }
        });
        res.json(folders);
    } catch (err) {
        next(err);
    }
}

/**
 * Create a new folder
 */
async function createFolder(req, res, next) {
    try {
        const { name, branchId } = req.body;
        const ispId = req.ispId;

        if (!name || !String(name).trim()) {
            return res.status(400).json({ error: 'Folder name is required' });
        }

        const now = new Date();
        const folder = await req.prisma.MapFolder.create({
            data: {
                name: String(name).trim(),
                ispId,
                branchId: branchId ? Number(branchId) : null,
                updatedAt: now
            }
        });
        res.status(201).json(folder);
    } catch (err) {
        next(err);
    }
}

/**
 * Upload a map file
 */
async function uploadMapFile(req, res, next) {
    try {
        const { folderId, name } = req.body;
        const file = req.file;

        if (!file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }

        const numericFolderId = Number(folderId);
        if (!Number.isInteger(numericFolderId)) {
            return res.status(400).json({ error: 'A valid folderId is required' });
        }

        const folder = await req.prisma.MapFolder.findFirst({
            where: { id: numericFolderId, ispId: req.ispId }
        });

        if (!folder) {
            return res.status(404).json({ error: 'Folder not found' });
        }

        const parsedData = req.body.parsedData ? JSON.parse(req.body.parsedData) : {};

        const mapFile = await req.prisma.MapFile.create({
            data: {
                name: name || file.originalname,
                fileName: file.filename,
                filePath: `/uploads/gis/${file.filename}`,
                mimeType: file.mimetype,
                folderId: numericFolderId,
                data: parsedData,
                updatedAt: new Date()
            }
        });

        res.status(201).json(mapFile);
    } catch (err) {
        next(err);
    }
}

/**
 * Get file content (GeoJSON)
 */
async function getFileContent(req, res, next) {
    try {
        const { fileId } = req.params;
        const mapFile = await req.prisma.MapFile.findUnique({
            where: { id: Number(fileId) }
        });

        if (!mapFile) {
            return res.status(404).json({ error: 'File not found' });
        }

        // Verify ISP ownership via folder
        const folder = await req.prisma.MapFolder.findUnique({
            where: { id: mapFile.folderId }
        });

        if (!folder || folder.ispId !== req.ispId) {
            return res.status(403).json({ error: 'Access denied' });
        }

        res.json(mapFile);
    } catch (err) {
        next(err);
    }
}

/**
 * Delete a map file
 */
async function deleteMapFile(req, res, next) {
    try {
        const { fileId } = req.params;
        const mapFile = await req.prisma.MapFile.findUnique({
            where: { id: Number(fileId) },
            include: { folder: true }
        });

        if (!mapFile) {
            return res.status(404).json({ error: 'File not found' });
        }

        if (!mapFile.folder || mapFile.folder.ispId !== req.ispId) {
            return res.status(403).json({ error: 'Access denied' });
        }

        // Delete from DB and disk
        await req.prisma.MapFile.delete({ where: { id: Number(fileId) } });

        const fullPath = path.join(__dirname, '../../uploads/gis', mapFile.fileName);
        if (fs.existsSync(fullPath)) {
            fs.unlinkSync(fullPath);
        }

        res.json({ message: 'File deleted' });
    } catch (err) {
        next(err);
    }
}

/**
 * Haversine distance in meters along a polyline [[lat, lng], ...]
 */
function calculatePathMeters(coords = []) {
    if (!Array.isArray(coords) || coords.length < 2) return 0;
    const R = 6371000;
    let total = 0;
    for (let i = 1; i < coords.length; i += 1) {
        const [lat1, lon1] = coords[i - 1];
        const [lat2, lon2] = coords[i];
        if (![lat1, lon1, lat2, lon2].every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
        const dLat = ((lat2 - lat1) * Math.PI) / 180;
        const dLon = ((lon2 - lon1) * Math.PI) / 180;
        const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
        total += 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }
    return Math.round(total * 10) / 10;
}

function validCoord(lat, lng) {
    const la = Number(lat);
    const lo = Number(lng);
    return Number.isFinite(la) && Number.isFinite(lo) && la !== 0 && lo !== 0 && Math.abs(la) <= 90 && Math.abs(lo) <= 180;
}

function extractCoordFromObject(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const sources = [
        obj,
        obj.location,
        obj.metadata,
        obj.lead,
        obj.lead?.metadata,
        obj.coordinates
    ].filter((s) => s && typeof s === 'object');
    for (const s of sources) {
        const lat = s.latitude ?? s.lat;
        const lng = s.longitude ?? s.lng ?? s.lon;
        if (validCoord(lat, lng)) {
            return { latitude: Number(lat), longitude: Number(lng) };
        }
    }
    return null;
}

function buildCustomerDisplayName(cust) {
    const lead = cust?.lead || {};
    const full = [lead.firstName, lead.middleName, lead.lastName].filter(Boolean).join(' ').trim();
    return full || cust?.customerUniqueId || `Customer #${cust?.id}`;
}

function expandOntKeys(val) {
    const raw = String(val || '').trim().toUpperCase();
    if (!raw) return [];
    const compact = raw.replace(/[:\-.\s]/g, '');
    const keys = new Set([raw, compact]);
    if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact)) {
        keys.add(Buffer.from(compact.slice(0, 4), 'ascii').toString('hex').toUpperCase() + compact.slice(4));
    }
    if (/^[0-9A-F]{16}$/.test(compact)) {
        try {
            const ascii = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
            if (/^[A-Z0-9]{4}$/.test(ascii)) keys.add(ascii + compact.slice(8));
        } catch { }
    }
    return Array.from(keys);
}

/**
 * Complete GIS inventory: automatically returns ALL OLTs, Splitters (with connected customers/ports),
 * Customers/ONTs (with coordinates & linked splitter/port), live topology connections,
 * custom GIS nodes, and defined Fiber GIS routes.
 */
async function getGisInventory(req, res, next) {
    try {
        const ispId = req.ispId;
        const [olts, splitters, customers, totalCustomersInDb, totalOntsInDb, customNodes, routes] = await Promise.all([
            req.prisma.oLT.findMany({
                where: { ispId, isDeleted: false },
                select: {
                    id: true, name: true, ipAddress: true, vendor: true, model: true, status: true,
                    latitude: true, longitude: true, site: true, region: true,
                    totalPorts: true, usedPorts: true, totalSubscribers: true, activeSubscribers: true,
                    serialNumber: true, firmwareVersion: true
                }
            }),
            req.prisma.splitter.findMany({
                where: { ispId, isDeleted: false },
                select: {
                    id: true, name: true, splitterId: true, splitRatio: true, splitterType: true,
                    portCount: true, usedPorts: true, availablePorts: true, status: true,
                    isMaster: true, masterSplitterId: true, location: true, upstreamFiber: true,
                    oltId: true,
                    olt: { select: { id: true, name: true } }
                }
            }),
            // Only load customers relevant to GIS (linked to a splitter OR having coordinates in lead.metadata)
            // so large ISPs (25k+ subscribers) respond in ~200ms instead of loading all unmapped customers
            req.prisma.customer.findMany({
                where: {
                    ispId,
                    isDeleted: false,
                    OR: [
                        { splitterId: { not: null } },
                        { serviceDetails: { some: { splitterId: { not: null } } } },
                        { lead: { is: { metadata: { path: ['latitude'], not: Prisma.AnyNull } } } },
                        { lead: { is: { metadata: { path: ['lat'], not: Prisma.AnyNull } } } }
                    ]
                },
                select: {
                    id: true, customerUniqueId: true, status: true, oltId: true, splitterId: true,
                    lead: {
                        select: {
                            firstName: true, middleName: true, lastName: true,
                            phoneNumber: true, address: true, street: true, district: true,
                            metadata: true
                        }
                    },
                    devices: {
                        select: {
                            id: true, deviceType: true, brand: true, model: true,
                            serialNumber: true, ponSerial: true, macAddress: true,
                            provisioningStatus: true
                        }
                    },
                    serviceDetails: {
                        select: {
                            id: true, oltId: true, splitterId: true, oltPort: true, splitterPort: true,
                            vlanId: true, connectionType: true, status: true,
                            splitter: { select: { id: true, name: true, splitterId: true } },
                            olt: { select: { id: true, name: true } }
                        }
                    }
                }
            }),
            req.prisma.customer.count({ where: { ispId, isDeleted: false } }),
            req.prisma.oNT.count({ where: { ispId, isDeleted: false } }),
            req.prisma.fiberGisNode.findMany({
                where: { ispId },
                orderBy: { createdAt: 'desc' }
            }).catch((e) => { console.warn('[FiberGIS] fiberGisNode query failed:', e?.message); return []; }),
            req.prisma.fiberGisRoute.findMany({
                where: { ispId },
                orderBy: { createdAt: 'desc' }
            }).catch((e) => { console.warn('[FiberGIS] fiberGisRoute query failed:', e?.message); return []; })
        ]);

        // Fetch only the ONT records matching the GIS-mapped customers' serials/MACs
        const ontLookupSerials = new Set();
        const ontLookupMacs = new Set();
        for (const c of customers) {
            for (const d of (c.devices || [])) {
                for (const k of expandOntKeys(d.ponSerial)) ontLookupSerials.add(k);
                for (const k of expandOntKeys(d.serialNumber)) ontLookupSerials.add(k);
                if (d.macAddress) {
                    ontLookupMacs.add(String(d.macAddress).trim());
                    ontLookupMacs.add(String(d.macAddress).trim().toUpperCase());
                    ontLookupMacs.add(String(d.macAddress).trim().toLowerCase());
                }
            }
        }
        const ontOrFilters = [];
        if (ontLookupSerials.size > 0) ontOrFilters.push({ serialNumber: { in: Array.from(ontLookupSerials) } });
        if (ontLookupMacs.size > 0) ontOrFilters.push({ macAddress: { in: Array.from(ontLookupMacs) } });

        const onts = ontOrFilters.length > 0
            ? await req.prisma.oNT.findMany({
                where: { ispId, isDeleted: false, OR: ontOrFilters },
                select: {
                    id: true, ontId: true, serialNumber: true, macAddress: true, vendor: true, model: true,
                    status: true, rxPower: true, txPower: true, servicePort: true, oltId: true,
                    ipAddress: true, description: true,
                    olt: { select: { name: true } }
                }
            })
            : [];

        const ontByKey = new Map();
        for (const o of onts) {
            for (const k of [...expandOntKeys(o.serialNumber), ...expandOntKeys(o.macAddress)]) {
                if (!ontByKey.has(k)) ontByKey.set(k, o);
            }
        }

        const oltById = new Map(olts.map((o) => [o.id, o]));
        const oltCoords = new Map();
        const splitterById = new Map(splitters.map((s) => [s.id, s]));
        const splitterByCode = new Map();
        const splitterCoords = new Map();
        const splitterCustomersMap = new Map();

        // Map every customer's splitter + port assignment so splitters display live port occupancy
        const customerMetaList = customers.map((cust) => {
            const coord = extractCoordFromObject(cust);
            const ontDev = (cust.devices || []).find((d) => String(d.deviceType || '').toUpperCase() === 'ONT') || (cust.devices || [])[0] || null;
            const lookupKeys = [
                ...expandOntKeys(ontDev?.ponSerial),
                ...expandOntKeys(ontDev?.serialNumber),
                ...expandOntKeys(ontDev?.macAddress)
            ];
            const linkedOnt = lookupKeys.map((k) => ontByKey.get(k)).find(Boolean) || null;
            const primaryService = (cust.serviceDetails || []).find((s) => String(s.status || '').toLowerCase() === 'active') || (cust.serviceDetails || [])[0] || null;
            const splitterId = primaryService?.splitterId || cust.splitterId || null;
            const oltId = primaryService?.oltId || cust.oltId || linkedOnt?.oltId || null;
            const splitterPort = primaryService?.splitterPort || null;
            const oltPort = primaryService?.oltPort || linkedOnt?.servicePort || null;
            const displayName = buildCustomerDisplayName(cust);

            const entry = {
                cust,
                coord,
                ontDev,
                linkedOnt,
                primaryService,
                splitterId,
                oltId,
                splitterPort,
                oltPort,
                displayName
            };

            if (splitterId) {
                if (!splitterCustomersMap.has(splitterId)) splitterCustomersMap.set(splitterId, []);
                splitterCustomersMap.get(splitterId).push({
                    customerId: cust.id,
                    customerUniqueId: cust.customerUniqueId,
                    name: displayName,
                    phoneNumber: cust.lead?.phoneNumber || null,
                    splitterPort: splitterPort || '—',
                    oltPort: oltPort || null,
                    status: linkedOnt?.status || cust.status || 'active',
                    serialNumber: linkedOnt?.serialNumber || ontDev?.ponSerial || ontDev?.serialNumber || null,
                    rxPower: linkedOnt?.rxPower ?? null,
                    hasCoords: Boolean(coord),
                    latitude: coord?.latitude ?? null,
                    longitude: coord?.longitude ?? null
                });
            }
            return entry;
        });

        const autoDevices = [];
        const autoConnections = [];

        for (const olt of olts) {
            const coord = extractCoordFromObject(olt);
            if (!coord) continue;
            oltCoords.set(olt.id, coord);
            autoDevices.push({
                id: `olt-${olt.id}`,
                dbId: olt.id,
                source: 'OLT',
                nodeType: 'OLT',
                subKind: 'OLT',
                name: olt.name,
                latitude: coord.latitude,
                longitude: coord.longitude,
                status: olt.status || 'online',
                details: {
                    ipAddress: olt.ipAddress,
                    vendor: olt.vendor,
                    model: olt.model,
                    serialNumber: olt.serialNumber,
                    firmwareVersion: olt.firmwareVersion,
                    ports: `${olt.usedPorts || 0}/${olt.totalPorts || 0}`,
                    subscribers: `${olt.activeSubscribers || 0}/${olt.totalSubscribers || 0}`,
                    site: olt.site || olt.region || null
                }
            });
        }

        for (const sp of splitters) {
            if (sp.splitterId) splitterByCode.set(String(sp.splitterId).trim().toUpperCase(), sp);
            if (sp.name) {
                const nmKey = String(sp.name).trim().toUpperCase();
                if (!splitterByCode.has(nmKey)) splitterByCode.set(nmKey, sp);
            }
            const coord = extractCoordFromObject(sp);
            if (!coord) continue;
            splitterCoords.set(sp.id, coord);
            const isMdb = Boolean(sp.isMaster || !sp.masterSplitterId);
            const connectedCustomers = (splitterCustomersMap.get(sp.id) || []).sort((a, b) => {
                const pa = Number(a.splitterPort);
                const pb = Number(b.splitterPort);
                if (Number.isFinite(pa) && Number.isFinite(pb)) return pa - pb;
                return String(a.splitterPort).localeCompare(String(b.splitterPort));
            });
            const effectiveUsedPorts = Math.max(Number(sp.usedPorts || 0), connectedCustomers.length);
            const locObj = sp.location && typeof sp.location === 'object' ? sp.location : null;
            autoDevices.push({
                id: `splitter-${sp.id}`,
                dbId: sp.id,
                source: 'SPLITTER',
                nodeType: 'SPLITTER',
                subKind: isMdb ? 'MDB' : 'FDB',
                name: sp.name || sp.splitterId || `Splitter #${sp.id}`,
                latitude: coord.latitude,
                longitude: coord.longitude,
                status: sp.status || 'active',
                connectedCustomers,
                details: {
                    splitterId: sp.splitterId,
                    tier: isMdb ? 'Master (MDB)' : 'Slave (FDB)',
                    splitRatio: sp.splitRatio || `1:${sp.portCount || 8}`,
                    splitterType: sp.splitterType || 'PLC',
                    ports: `${effectiveUsedPorts}/${sp.portCount || 8}`,
                    connectedCustomers: connectedCustomers.length,
                    masterSplitter: sp.masterSplitterId || (sp.upstreamFiber?.connectedTo === 'splitter' ? sp.upstreamFiber?.connectionId : null) || null,
                    upstreamCoreColor: sp.upstreamFiber?.coreColor || null,
                    upstreamPort: sp.upstreamFiber?.port || null,
                    oltName: sp.olt?.name || (sp.oltId ? oltById.get(sp.oltId)?.name : null) || null,
                    site: locObj?.site || (typeof sp.location === 'string' ? sp.location : null) || null,
                    description: locObj?.description || null
                }
            });
        }

        // Build OLT -> Master Splitter (backbone) and Master Splitter -> Slave Splitter (distribution) links
        for (const sp of splitters) {
            const target = splitterCoords.get(sp.id);
            if (!target) continue;
            let masterSp = null;
            const parentRef = sp.masterSplitterId
                || (sp.upstreamFiber && sp.upstreamFiber.connectedTo === 'splitter' ? sp.upstreamFiber.connectionId : null);
            if (parentRef) {
                masterSp = splitterByCode.get(String(parentRef).trim().toUpperCase())
                    || splitterById.get(Number(parentRef))
                    || null;
                if (masterSp && masterSp.id === sp.id) masterSp = null;
            }
            if (masterSp && splitterCoords.has(masterSp.id)) {
                const src = splitterCoords.get(masterSp.id);
                autoConnections.push({
                    id: `link-sp-${masterSp.id}-${sp.id}`,
                    tier: 'distribution',
                    from: [src.latitude, src.longitude],
                    to: [target.latitude, target.longitude],
                    fromName: masterSp.name || masterSp.splitterId,
                    toName: sp.name || sp.splitterId,
                    label: `${masterSp.name || masterSp.splitterId} → ${sp.name || sp.splitterId}`,
                    splitterId: sp.id,
                    coreColor: sp.upstreamFiber?.coreColor || null,
                    upstreamPort: sp.upstreamFiber?.port || null
                });
            } else if (sp.oltId && oltCoords.has(sp.oltId)) {
                const src = oltCoords.get(sp.oltId);
                const olt = oltById.get(sp.oltId);
                autoConnections.push({
                    id: `link-olt-${sp.oltId}-sp-${sp.id}`,
                    tier: 'backbone',
                    from: [src.latitude, src.longitude],
                    to: [target.latitude, target.longitude],
                    fromName: olt?.name || `OLT #${sp.oltId}`,
                    toName: sp.name || sp.splitterId,
                    label: `${olt?.name || 'OLT'} → ${sp.name || sp.splitterId}`,
                    oltId: sp.oltId,
                    splitterId: sp.id,
                    coreColor: sp.upstreamFiber?.coreColor || null,
                    oltPort: sp.upstreamFiber?.port || null
                });
            }
        }

        // Build Customer/ONT markers and Splitter Port -> Customer drop fiber connections
        for (const item of customerMetaList) {
            const { cust, coord, ontDev, linkedOnt, primaryService, splitterId, oltId, splitterPort, oltPort, displayName } = item;
            if (!coord) continue;
            const splitter = splitterId ? splitterById.get(splitterId) : null;
            const olt = oltId ? oltById.get(oltId) : null;
            const lead = cust.lead || {};
            const metaAddr = lead.metadata && typeof lead.metadata === 'object' ? lead.metadata.fullAddress : null;
            const address = metaAddr || [lead.address, lead.street, lead.district].filter(Boolean).join(', ') || null;
            const serial = linkedOnt?.serialNumber || ontDev?.ponSerial || ontDev?.serialNumber || null;

            autoDevices.push({
                id: `customer-${cust.id}`,
                dbId: cust.id,
                source: 'CUSTOMER_ONT',
                nodeType: 'ONT',
                subKind: 'ONT',
                name: displayName,
                latitude: coord.latitude,
                longitude: coord.longitude,
                status: linkedOnt?.status || cust.status || 'active',
                customerId: cust.id,
                customerUniqueId: cust.customerUniqueId,
                splitterId: splitterId || null,
                splitterName: splitter?.name || primaryService?.splitter?.name || null,
                splitterPort: splitterPort || null,
                oltId: oltId || null,
                oltName: linkedOnt?.olt?.name || olt?.name || primaryService?.olt?.name || null,
                oltPort: oltPort || null,
                details: {
                    customerUniqueId: cust.customerUniqueId,
                    phoneNumber: lead.phoneNumber || null,
                    address,
                    splitter: splitter ? `${splitter.name || splitter.splitterId}${splitterPort ? ` (Port ${splitterPort})` : ''}` : (splitterPort ? `Port ${splitterPort}` : null),
                    olt: (linkedOnt?.olt?.name || olt?.name) ? `${linkedOnt?.olt?.name || olt?.name}${oltPort ? ` (${oltPort})` : ''}` : (oltPort || null),
                    serialNumber: serial,
                    macAddress: ontDev?.macAddress || linkedOnt?.macAddress || null,
                    model: linkedOnt?.model || [ontDev?.brand, ontDev?.model].filter(Boolean).join(' ') || null,
                    rxPower: linkedOnt?.rxPower != null ? `${linkedOnt.rxPower} dBm` : null,
                    txPower: linkedOnt?.txPower != null ? `${linkedOnt.txPower} dBm` : null
                }
            });

            if (splitter && splitterCoords.has(splitter.id)) {
                const src = splitterCoords.get(splitter.id);
                autoConnections.push({
                    id: `link-sp-${splitter.id}-cust-${cust.id}`,
                    tier: 'drop',
                    from: [src.latitude, src.longitude],
                    to: [coord.latitude, coord.longitude],
                    fromName: splitter.name || splitter.splitterId,
                    toName: displayName,
                    label: `${splitter.name || splitter.splitterId}${splitterPort ? ` [Port ${splitterPort}]` : ''} → ${displayName}`,
                    splitterId: splitter.id,
                    splitterName: splitter.name || splitter.splitterId,
                    splitterPort: splitterPort || null,
                    oltPort: oltPort || null,
                    customerId: cust.id,
                    customerUniqueId: cust.customerUniqueId,
                    serialNumber: serial,
                    rxPower: linkedOnt?.rxPower ?? null,
                    status: linkedOnt?.status || cust.status || 'active'
                });
            } else if (olt && oltCoords.has(olt.id)) {
                const src = oltCoords.get(olt.id);
                autoConnections.push({
                    id: `link-olt-${olt.id}-cust-${cust.id}`,
                    tier: 'drop',
                    from: [src.latitude, src.longitude],
                    to: [coord.latitude, coord.longitude],
                    fromName: olt.name,
                    toName: displayName,
                    label: `${olt.name}${oltPort ? ` [${oltPort}]` : ''} → ${displayName}`,
                    oltId: olt.id,
                    oltPort: oltPort || null,
                    customerId: cust.id,
                    customerUniqueId: cust.customerUniqueId,
                    serialNumber: serial,
                    rxPower: linkedOnt?.rxPower ?? null,
                    status: linkedOnt?.status || cust.status || 'active'
                });
            }
        }

        const totalCableMeters = routes.reduce((s, r) => s + Number(r.lengthMeters || 0), 0);

        res.json({
            success: true,
            summary: {
                autoDevicesCount: autoDevices.length,
                oltsPlaced: autoDevices.filter((d) => d.nodeType === 'OLT').length,
                splittersPlaced: autoDevices.filter((d) => d.nodeType === 'SPLITTER').length,
                ontsPlaced: autoDevices.filter((d) => d.nodeType === 'ONT').length,
                connectionsCount: autoConnections.length,
                dropConnectionsCount: autoConnections.filter((c) => c.tier === 'drop').length,
                customNodesCount: customNodes.length,
                routesCount: routes.length,
                totalCableKm: Number((totalCableMeters / 1000).toFixed(2)),
                totalOltsInDb: olts.length,
                totalSplittersInDb: splitters.length,
                totalCustomersInDb,
                totalOntsInDb
            },
            autoDevices,
            autoConnections,
            customNodes,
            routes
        });
    } catch (err) {
        next(err);
    }
}

async function createGisNode(req, res, next) {
    try {
        const { name, nodeType, latitude, longitude, splitterRatio, portCount, usedPorts, address, notes, metadata } = req.body || {};
        if (!name || !validCoord(latitude, longitude)) {
            return res.status(400).json({ success: false, error: 'Valid name, latitude, and longitude are required.' });
        }
        const created = await req.prisma.fiberGisNode.create({
            data: {
                ispId: req.ispId,
                name: String(name).trim().slice(0, 191),
                nodeType: String(nodeType || 'SPLITTER').toUpperCase().slice(0, 32),
                latitude: Number(latitude),
                longitude: Number(longitude),
                splitterRatio: splitterRatio ? String(splitterRatio).slice(0, 32) : null,
                portCount: portCount ? Number(portCount) : null,
                usedPorts: usedPorts ? Number(usedPorts) : 0,
                address: address ? String(address).slice(0, 255) : null,
                notes: notes ? String(notes) : null,
                metadata: metadata && typeof metadata === 'object' ? metadata : undefined
            }
        });
        res.status(201).json({ success: true, data: created });
    } catch (err) {
        next(err);
    }
}

async function deleteGisNode(req, res, next) {
    try {
        const id = Number(req.params.id);
        const existing = await req.prisma.fiberGisNode.findFirst({ where: { id, ispId: req.ispId } });
        if (!existing) return res.status(404).json({ success: false, error: 'GIS node not found.' });
        await req.prisma.fiberGisNode.delete({ where: { id } });
        res.json({ success: true, message: 'GIS node deleted.' });
    } catch (err) {
        next(err);
    }
}

async function createGisRoute(req, res, next) {
    try {
        const { name, cableType, coreCount, usedCores, color, oltPort, pathJson, notes } = req.body || {};
        if (!name || !Array.isArray(pathJson) || pathJson.length < 2) {
            return res.status(400).json({ success: false, error: 'Route name and at least 2 path coordinates are required.' });
        }
        const lengthMeters = calculatePathMeters(pathJson);
        const created = await req.prisma.fiberGisRoute.create({
            data: {
                ispId: req.ispId,
                name: String(name).trim().slice(0, 191),
                cableType: String(cableType || 'DISTRIBUTION').toUpperCase().slice(0, 32),
                coreCount: Number(coreCount) || 12,
                usedCores: Number(usedCores) || 0,
                lengthMeters,
                color: color ? String(color).slice(0, 32) : null,
                oltPort: oltPort ? String(oltPort).slice(0, 120) : null,
                pathJson,
                notes: notes ? String(notes) : null
            }
        });
        res.status(201).json({ success: true, data: created });
    } catch (err) {
        next(err);
    }
}

async function deleteGisRoute(req, res, next) {
    try {
        const id = Number(req.params.id);
        const existing = await req.prisma.fiberGisRoute.findFirst({ where: { id, ispId: req.ispId } });
        if (!existing) return res.status(404).json({ success: false, error: 'GIS route not found.' });
        await req.prisma.fiberGisRoute.delete({ where: { id } });
        res.json({ success: true, message: 'GIS route deleted.' });
    } catch (err) {
        next(err);
    }
}

/**
 * Real-time AI Field Staff status & sector assignments backed by actual AI Agents,
 * open Tickets, active AI Agent Tasks, and live OLT/Splitter/ONT optical/status health.
 */
async function getAiFieldStaffStatus(req, res, next) {
    try {
        const ispId = req.ispId;
        const [agents, olts, splitters, openTickets, faultOnts, activeTasks, mappedCustomers] = await Promise.all([
            req.prisma.$queryRaw`
                SELECT id, name, slug, role, department, status, "voipExtension", "voiceName",
                       "fieldLevel", "fieldArea", "fieldTeam", "liveAction", "liveActionDetail", "updatedAt"
                FROM ai_agents
                WHERE "ispId" = ${Number(ispId)}
                  AND status = 'ACTIVE'
                  AND (LOWER(department) LIKE '%field%' OR slug LIKE 'field-%' OR "fieldArea" IS NOT NULL)
                ORDER BY id ASC
            `,
            req.prisma.oLT.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, status: true, latitude: true, longitude: true, usedPorts: true, totalPorts: true }
            }),
            req.prisma.splitter.findMany({
                where: { ispId, isDeleted: false },
                select: { id: true, name: true, splitterId: true, isMaster: true, masterSplitterId: true, status: true, portCount: true, usedPorts: true, location: true }
            }),
            req.prisma.ticket.findMany({
                where: { ispId, status: { notIn: ['CLOSED', 'RESOLVED'] } },
                orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
                take: 40,
                select: {
                    id: true,
                    ticketNumber: true,
                    title: true,
                    priority: true,
                    status: true,
                    customerId: true,
                    createdAt: true,
                    customer: {
                        select: {
                            id: true,
                            customerUniqueId: true,
                            lead: { select: { firstName: true, middleName: true, lastName: true, phoneNumber: true, metadata: true } }
                        }
                    }
                }
            }),
            req.prisma.oNT.findMany({
                where: {
                    ispId,
                    isDeleted: false,
                    OR: [{ status: 'offline' }, { rxPower: { lte: -27 } }]
                },
                take: 60,
                orderBy: { updatedAt: 'desc' },
                select: {
                    id: true, serialNumber: true, macAddress: true, status: true, rxPower: true,
                    txPower: true, servicePort: true, oltId: true, description: true,
                    olt: { select: { name: true, latitude: true, longitude: true } }
                }
            }),
            req.prisma.aiAgentTask.findMany({
                where: { ispId, status: { in: ['PENDING', 'IN_PROGRESS', 'COMPLETED'] } },
                orderBy: { updatedAt: 'desc' },
                take: 30,
                select: { id: true, agentId: true, title: true, taskType: true, status: true, description: true, output: true, updatedAt: true }
            }),
            req.prisma.customer.findMany({
                where: {
                    ispId,
                    isDeleted: false,
                    OR: [
                        { lead: { is: { metadata: { path: ['latitude'], not: Prisma.AnyNull } } } },
                        { lead: { is: { metadata: { path: ['lat'], not: Prisma.AnyNull } } } }
                    ]
                },
                take: 180,
                select: {
                    id: true,
                    customerUniqueId: true,
                    status: true,
                    splitterId: true,
                    lead: { select: { firstName: true, middleName: true, lastName: true, metadata: true } },
                    devices: { select: { serialNumber: true, ponSerial: true, macAddress: true } }
                }
            })
        ]);

        // Show strictly Field Staff / Field Operations virtual agents (NO NOC/Support/Provisioning on the map)
        const selectedAgents = Array.isArray(agents) ? agents.slice(0, 25) : [];

        // Fetch recent VoIP call logs for these field agents so UI & 3D scene show live call activity
        const fieldAgentIds = selectedAgents.map((a) => Number(a.id));
        const recentFieldCalls = fieldAgentIds.length > 0 && req.prisma.aiAgentCallLog
            ? await req.prisma.aiAgentCallLog.findMany({
                where: { ispId: Number(ispId), targetAgentId: { in: fieldAgentIds } },
                orderBy: { createdAt: 'desc' },
                take: 40
            }).catch(() => [])
            : [];

        // Collect real geographical points across OLT, Splitters, and Customers
        const oltPts = olts
            .map((o) => ({ ...o, coord: extractCoordFromObject(o) }))
            .filter((o) => o.coord);
        const splitterPts = splitters
            .map((s) => ({ ...s, coord: extractCoordFromObject(s) }))
            .filter((s) => s.coord);
        const custPts = mappedCustomers
            .map((c) => ({ ...c, name: buildCustomerDisplayName(c), coord: extractCoordFromObject(c) }))
            .filter((c) => c.coord);

        // Compute median center of mapped assets
        const allCoords = [
            ...oltPts.map((x) => x.coord),
            ...splitterPts.map((x) => x.coord),
            ...custPts.map((x) => x.coord)
        ];
        const sortedLats = allCoords.map((c) => c.latitude).sort((a, b) => a - b);
        const sortedLngs = allCoords.map((c) => c.longitude).sort((a, b) => a - b);
        const centerLat = sortedLats.length ? sortedLats[Math.floor(sortedLats.length / 2)] : 27.6905;
        const centerLng = sortedLngs.length ? sortedLngs[Math.floor(sortedLngs.length / 2)] : 85.255;

        // Build real issue list with coordinates where available
        const customerById = new Map(custPts.map((c) => [c.id, c]));
        const ontByKey = new Map();
        for (const o of faultOnts) {
            for (const k of [...expandOntKeys(o.serialNumber), ...expandOntKeys(o.macAddress)]) {
                if (!ontByKey.has(k)) ontByKey.set(k, o);
            }
        }

        const realIssues = [];
        for (const t of openTickets) {
            const custCoord = t.customer ? extractCoordFromObject(t.customer) : null;
            const cName = t.customer ? buildCustomerDisplayName(t.customer) : null;
            realIssues.push({
                id: `ticket-${t.id}`,
                kind: 'TICKET',
                ticketId: t.id,
                customerId: t.customerId || null,
                title: `${t.ticketNumber}: ${t.title}`,
                severity: String(t.priority || 'MEDIUM').toUpperCase(),
                status: t.status,
                customerName: cName,
                latitude: custCoord?.latitude ?? centerLat,
                longitude: custCoord?.longitude ?? centerLng,
                hasExactCoord: Boolean(custCoord)
            });
        }
        for (const c of custPts) {
            const devKeys = (c.devices || []).flatMap((d) => [
                ...expandOntKeys(d.ponSerial),
                ...expandOntKeys(d.serialNumber),
                ...expandOntKeys(d.macAddress)
            ]);
            const fault = devKeys.map((k) => ontByKey.get(k)).find(Boolean);
            if (fault) {
                const isWeak = fault.rxPower != null && Number(fault.rxPower) <= -27;
                realIssues.push({
                    id: `ont-${fault.id}`,
                    kind: isWeak ? 'WEAK_OPTICAL' : 'OFFLINE_ONT',
                    ontId: fault.id,
                    customerId: c.id,
                    serialNumber: fault.serialNumber,
                    rxPower: fault.rxPower,
                    oltName: fault.olt?.name || null,
                    title: isWeak
                        ? `Weak Optical RX (${fault.rxPower} dBm) · ${c.name}`
                        : `ONT Offline (${fault.serialNumber}) · ${c.name}`,
                    severity: isWeak ? 'HIGH' : 'MEDIUM',
                    status: fault.status,
                    customerName: c.name,
                    latitude: c.coord.latitude,
                    longitude: c.coord.longitude,
                    hasExactCoord: true
                });
            }
        }
        // Also include unmapped critical optical/OLT faults anchored at their OLT coordinate
        for (const o of faultOnts.slice(0, 15)) {
            if (realIssues.some((r) => r.ontId === o.id)) continue;
            const oLat = Number(o.olt?.latitude);
            const oLng = Number(o.olt?.longitude);
            const hasOltCoord = validCoord(oLat, oLng);
            const isWeak = o.rxPower != null && Number(o.rxPower) <= -27;
            realIssues.push({
                id: `ont-${o.id}`,
                kind: isWeak ? 'WEAK_OPTICAL' : 'OFFLINE_ONT',
                ontId: o.id,
                serialNumber: o.serialNumber,
                rxPower: o.rxPower,
                oltName: o.olt?.name || null,
                title: isWeak
                    ? `Weak Optical RX (${o.rxPower} dBm) · ${o.description || o.serialNumber}`
                    : `ONT Offline · ${o.description || o.serialNumber}`,
                severity: isWeak ? 'HIGH' : 'MEDIUM',
                status: o.status,
                latitude: hasOltCoord ? oLat : centerLat,
                longitude: hasOltCoord ? oLng : centerLng,
                hasExactCoord: hasOltCoord
            });
        }

        const sectorTemplates = [
            { key: 'CORE_OLT', name: 'Sector A · Core OLT & Backbone Ring', vestColor: '#4f46e5', accentColor: '#818cf8' },
            { key: 'NORTH_MDB', name: 'Sector B · North MDB & Distribution', vestColor: '#7c3aed', accentColor: '#a78bfa' },
            { key: 'EAST_FDB', name: 'Sector C · East FDB & Splitter Plant', vestColor: '#0891b2', accentColor: '#22d3ee' },
            { key: 'WEST_DROP', name: 'Sector D · West Subscriber Drop Zone', vestColor: '#059669', accentColor: '#34d399' },
            { key: 'SOUTH_OPTIC', name: 'Sector E · Optical & ACS Diagnostics', vestColor: '#d97706', accentColor: '#fbbf24' },
            { key: 'FAULT_RAPID', name: 'Sector F · Rapid Ticket & Fault Dispatch', vestColor: '#e11d48', accentColor: '#fb7185' }
        ];

        // Partition real mapped assets across sectors so each AI Field Staff patrols real assets in their zone
        const splittersSorted = [...splitterPts].sort((a, b) => a.coord.longitude - b.coord.longitude);
        const custsSorted = [...custPts].sort((a, b) => a.coord.latitude - b.coord.latitude);

        const usedStartKeys = new Set();
        const staff = selectedAgents.map((agent, idx) => {
            const tpl = sectorTemplates[idx % sectorTemplates.length];
            const areaLabel = agent.fieldArea || tpl.name.split('·')[1]?.trim() || 'Field Zone';
            const teamLabel = agent.fieldTeam || `Field Team · ${areaLabel}`;
            const levelLabel = agent.fieldLevel || (/junior/i.test(agent.role) ? 'JUNIOR' : /support/i.test(agent.role) ? 'SUPPORTER' : 'SENIOR');
            const sectorWaypoints = [];

            if (idx === 0 && oltPts.length > 0) {
                oltPts.forEach((o) => sectorWaypoints.push([o.coord.latitude, o.coord.longitude]));
            }
            // Slice splitters & customers belonging to this agent's area/sector
            const spSlice = splittersSorted.filter((_, i) => i % Math.max(1, selectedAgents.length) === idx).slice(0, 6);
            const cuSlice = custsSorted.filter((_, i) => i % Math.max(1, selectedAgents.length) === idx).slice(0, 6);
            spSlice.forEach((s) => sectorWaypoints.push([s.coord.latitude, s.coord.longitude]));
            cuSlice.forEach((c) => sectorWaypoints.push([c.coord.latitude, c.coord.longitude]));

            if (sectorWaypoints.length < 2) {
                const angle = (idx / Math.max(1, selectedAgents.length)) * Math.PI * 2;
                const radiusDeg = 0.0016 + (idx % 3) * 0.0009;
                const dLat = Math.sin(angle) * radiusDeg;
                const dLng = Math.cos(angle) * radiusDeg;
                sectorWaypoints.push(
                    [centerLat + dLat, centerLng + dLng],
                    [centerLat + dLat * 1.35 + 0.0006, centerLng + dLng * 0.75],
                    [centerLat + dLat * 0.75, centerLng + dLng * 1.35 - 0.0006]
                );
            }

            // Assign real issues matching this field agent's area or round-robin sector
            const areaUpper = areaLabel.toUpperCase();
            const areaMatchedIssues = realIssues.filter((iss) =>
                `${iss.title} ${iss.customerName || ''} ${iss.oltName || ''}`.toUpperCase().includes(areaUpper)
            );
            const sectorIssues = realIssues.filter((_, iIdx) => iIdx % Math.max(1, selectedAgents.length) === idx);
            const agentIssues = (areaMatchedIssues.length > 0 ? areaMatchedIssues : sectorIssues).slice(0, 6);

            const agentTasks = activeTasks.filter((t) => t.agentId === agent.id).slice(0, 5);
            const agentCalls = recentFieldCalls.filter((c) => c.targetAgentId === agent.id).slice(0, 8);
            const activeFault = agentIssues.find((i) => i.hasExactCoord) || agentIssues[0] || null;
            const hasInProgressTask = agentTasks.some((t) => t.status === 'IN_PROGRESS' || t.status === 'PENDING');

            const isDispatched = Boolean(activeFault && (activeFault.severity === 'CRITICAL' || activeFault.severity === 'HIGH' || hasInProgressTask));

            let currentPos = isDispatched && activeFault && activeFault.hasExactCoord
                ? [activeFault.latitude, activeFault.longitude]
                : sectorWaypoints[0];

            const posKey = `${Number(currentPos[0]).toFixed(4)},${Number(currentPos[1]).toFixed(4)}`;
            if (usedStartKeys.has(posKey)) {
                const altWp = sectorWaypoints.find((w) => !usedStartKeys.has(`${Number(w[0]).toFixed(4)},${Number(w[1]).toFixed(4)}`));
                if (altWp) {
                    currentPos = altWp;
                } else {
                    const ang = ((idx * 37) * Math.PI) / 180;
                    currentPos = [Number(currentPos[0]) + Math.sin(ang) * 0.00055, Number(currentPos[1]) + Math.cos(ang) * 0.00055];
                }
            }
            usedStartKeys.add(`${Number(currentPos[0]).toFixed(4)},${Number(currentPos[1]).toFixed(4)}`);

            if (activeFault?.hasExactCoord) {
                sectorWaypoints.unshift([activeFault.latitude, activeFault.longitude]);
            }

            const levelColor = levelLabel === 'SENIOR' ? '#4f46e5' : levelLabel === 'JUNIOR' ? '#0891b2' : '#059669';

            const rawLiveAction = String(agent.liveAction || '');
            const isTransientAction = rawLiveAction === 'MESSAGING_CHAT' || rawLiveAction === 'CHECKING_EMAIL' || rawLiveAction === 'ON_CALL';
            const actionAgeMs = agent.updatedAt ? Date.now() - new Date(agent.updatedAt).getTime() : 999999;
            const effectiveLiveAction =
                isTransientAction && actionAgeMs > 15000
                    ? (isDispatched ? 'WORKING_SPLICING' : 'PATROLLING')
                    : (rawLiveAction || (isDispatched ? 'WORKING_SPLICING' : 'PATROLLING'));

            if (isTransientAction && actionAgeMs > 15000) {
                req.prisma.$executeRaw`
                    UPDATE ai_agents SET "liveAction" = ${isDispatched ? 'WORKING_SPLICING' : 'PATROLLING'}, "liveActionDetail" = ${`Monitoring ${areaLabel}`} WHERE id = ${agent.id}
                `.catch(() => { });
            }

            return {
                agentId: agent.id,
                name: agent.name,
                slug: agent.slug,
                role: agent.role,
                department: agent.department,
                voipExtension: agent.voipExtension || null,
                voiceName: agent.voiceName || 'Aoede',
                fieldLevel: levelLabel,
                fieldArea: areaLabel,
                fieldTeam: teamLabel,
                liveAction: effectiveLiveAction,
                liveActionDetail:
                    isTransientAction && actionAgeMs > 15000
                        ? (isDispatched && activeFault ? activeFault.title : `Monitoring ${areaLabel}`)
                        : (agent.liveActionDetail || (isDispatched && activeFault ? activeFault.title : `Monitoring ${areaLabel}`)),
                sectorKey: tpl.key,
                sectorName: `${teamLabel} (${areaLabel})`,
                vestColor: levelColor,
                accentColor: tpl.accentColor,
                state: isDispatched ? 'DISPATCHED_FAULT' : 'PATROLLING_MONITORING',
                currentTaskLabel: isDispatched && activeFault
                    ? `Inspecting: ${activeFault.title}`
                    : `Monitoring ${spSlice.length} Splitters · ${cuSlice.length} ONTs (${areaLabel})`,
                latitude: currentPos[0],
                longitude: currentPos[1],
                patrolWaypoints: sectorWaypoints,
                monitoredCounts: {
                    splitters: spSlice.length || Math.max(1, Math.round(splitters.length / Math.max(1, selectedAgents.length))),
                    onts: cuSlice.length || Math.max(1, Math.round(custPts.length / Math.max(1, selectedAgents.length))),
                    olts: idx === 0 ? olts.length : Math.min(1, olts.length),
                    issuesCount: agentIssues.length
                },
                activeIssues: agentIssues,
                recentTasks: agentTasks,
                recentCalls: agentCalls
            };
        });

        res.json({
            success: true,
            summary: {
                totalStaff: staff.length,
                dispatchedCount: staff.filter((s) => s.state === 'DISPATCHED_FAULT').length,
                monitoringCount: staff.filter((s) => s.state === 'PATROLLING_MONITORING').length,
                totalOpenTickets: openTickets.length,
                totalFaultOnts: faultOnts.length
            },
            staff
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Dispatch an AI Field Staff agent to inspect a specific GIS sector / ONT / Splitter / Ticket.
 * Persists a real AiAgentTask + AiAgentActivity record and returns live DB diagnostic findings.
 */
async function dispatchAiFieldStaff(req, res, next) {
    try {
        const ispId = req.ispId;
        const { agentId, sectorName, targetType, customerId, ticketId, serialNumber, issueSummary, latitude, longitude } = req.body || {};

        const agent = await req.prisma.aiAgent.findFirst({
            where: { id: Number(agentId), ispId }
        });
        if (!agent) {
            return res.status(404).json({ success: false, error: 'AI Field Agent not found for this ISP.' });
        }

        // Run real live DB checks for the target (ONT optical + Ticket + Splitter + Customer)
        const findings = [];
        let inspectedOnt = null;
        let inspectedTicket = null;

        if (serialNumber) {
            inspectedOnt = await req.prisma.oNT.findFirst({
                where: { ispId, isDeleted: false, serialNumber: String(serialNumber) },
                include: { olt: { select: { name: true, ipAddress: true } } }
            });
            if (inspectedOnt) {
                findings.push(
                    `ONT ${inspectedOnt.serialNumber} on ${inspectedOnt.olt?.name || 'OLT'} (${inspectedOnt.servicePort || 'N/A'}): status=${inspectedOnt.status}, RX=${inspectedOnt.rxPower ?? 'N/A'} dBm, TX=${inspectedOnt.txPower ?? 'N/A'} dBm.`
                );
            }
        }
        if (customerId) {
            const cust = await req.prisma.customer.findFirst({
                where: { id: Number(customerId), ispId, isDeleted: false },
                include: {
                    lead: { select: { firstName: true, lastName: true, phoneNumber: true } },
                    serviceDetails: { include: { splitter: { select: { name: true, usedPorts: true, portCount: true } }, olt: { select: { name: true } } } }
                }
            });
            if (cust) {
                const svc = cust.serviceDetails?.[0];
                findings.push(
                    `Customer ${cust.customerUniqueId} (${buildCustomerDisplayName(cust)}): account=${cust.status}, Splitter=${svc?.splitter?.name || 'Unassigned'} (Port ${svc?.splitterPort || '—'}), OLT=${svc?.olt?.name || 'N/A'}.`
                );
            }
        }
        if (ticketId) {
            inspectedTicket = await req.prisma.ticket.findFirst({
                where: { id: Number(ticketId), ispId },
                select: { id: true, ticketNumber: true, title: true, priority: true, status: true }
            });
            if (inspectedTicket) {
                findings.push(
                    `Ticket ${inspectedTicket.ticketNumber} [${inspectedTicket.priority}/${inspectedTicket.status}]: "${inspectedTicket.title}".`
                );
            }
        }
        if (findings.length === 0) {
            const [offlineCnt, weakCnt, openTicketCnt] = await Promise.all([
                req.prisma.oNT.count({ where: { ispId, isDeleted: false, status: 'offline' } }),
                req.prisma.oNT.count({ where: { ispId, isDeleted: false, rxPower: { lte: -27 } } }),
                req.prisma.ticket.count({ where: { ispId, status: { notIn: ['CLOSED', 'RESOLVED'] } } })
            ]);
            findings.push(
                `Sector sweep (${sectorName || 'Field GIS'}): ${openTicketCnt} open ticket(s), ${weakCnt} weak optical RX ONT(s) (≤ -27 dBm), ${offlineCnt} offline ONT(s) in ISP.`
            );
        }

        const resultSummary = findings.join(' | ');
        const title = issueSummary
            ? `[3D GIS Field Check] ${String(issueSummary).slice(0, 140)}`
            : `[3D GIS Sector Inspection] ${sectorName || agent.name}`;

        let requesterId = Number(req.user?.id || req.userId || 0) || null;
        if (!requesterId) {
            const firstUser = await req.prisma.user.findFirst({ where: { ispId, isDeleted: false }, select: { id: true } });
            requesterId = firstUser?.id || 1;
        }

        const task = await req.prisma.aiAgentTask.create({
            data: {
                ispId,
                agentId: agent.id,
                requestedBy: requesterId,
                title,
                description: resultSummary,
                taskType: 'FIELD_GIS_INSPECTION',
                status: 'COMPLETED',
                priority: inspectedTicket?.priority === 'CRITICAL' ? 'CRITICAL' : 'HIGH',
                input: {
                    source: '3D_FIBER_GIS',
                    sectorName: sectorName || null,
                    targetType: targetType || 'SECTOR',
                    customerId: customerId || null,
                    ticketId: ticketId || null,
                    serialNumber: serialNumber || null,
                    latitude: latitude || null,
                    longitude: longitude || null
                },
                output: {
                    resultSummary,
                    findings
                },
                startedAt: new Date(),
                completedAt: new Date()
            }
        });

        if (req.prisma.aiAgentActivityLog) {
            await req.prisma.aiAgentActivityLog.create({
                data: {
                    ispId,
                    agentId: agent.id,
                    userId: requesterId,
                    eventType: 'FIELD_GIS_INSPECTION',
                    description: `${agent.name} completed live 3D GIS field inspection: ${resultSummary}`,
                    metadata: { taskId: task.id, sectorName, ticketId, customerId, serialNumber }
                }
            }).catch(() => { });
        }

        // Auto-escalate critical/high field issues to CEO AI Agent for executive visibility & decision
        let escalatedToCeo = false;
        let ceoApprovalId = null;
        const hasSevereIssue =
            inspectedTicket?.priority === 'CRITICAL' ||
            inspectedTicket?.priority === 'HIGH' ||
            (inspectedOnt && (inspectedOnt.status === 'offline' || (inspectedOnt.rxPower != null && Number(inspectedOnt.rxPower) <= -27))) ||
            /los|offline|weak|critical|cut|down/i.test(resultSummary);

        if (hasSevereIssue) {
            const ceoAgent = await req.prisma.aiAgent.findFirst({
                where: { ispId, slug: 'ceo' },
                select: { id: true, name: true }
            });
            if (ceoAgent && req.prisma.aiAgentApproval) {
                const approval = await req.prisma.aiAgentApproval.create({
                    data: {
                        ispId,
                        agentId: ceoAgent.id,
                        taskId: task.id,
                        requestedBy: requesterId,
                        approvalType: 'FIELD_TO_CEO_ESCALATION',
                        status: 'PENDING',
                        reason: `[${agent.name} → ${ceoAgent.name}] ${title}: ${resultSummary}`
                    }
                }).catch(() => null);
                if (approval) {
                    escalatedToCeo = true;
                    ceoApprovalId = approval.id;
                    if (req.prisma.aiAgentActivityLog) {
                        await req.prisma.aiAgentActivityLog.create({
                            data: {
                                ispId,
                                agentId: ceoAgent.id,
                                userId: requesterId,
                                eventType: 'FIELD_TO_CEO_ESCALATION',
                                description: `${agent.name} escalated field issue #${approval.id} to ${ceoAgent.name}: ${resultSummary}`,
                                metadata: { taskId: task.id, approvalId: approval.id, fromAgentId: agent.id }
                            }
                        }).catch(() => { });
                    }
                }
            }
        }

        res.json({
            success: true,
            message: escalatedToCeo
                ? `${agent.name} completed live inspection and escalated findings to CEO AI Agent.`
                : `${agent.name} completed live field inspection.`,
            data: {
                taskId: task.id,
                agentName: agent.name,
                resultSummary,
                findings,
                escalatedToCeo,
                ceoApprovalId
            }
        });
    } catch (err) {
        next(err);
    }
}

/**
 * Create a new Virtual Field Staff agent (supports multiple agents of same role across different areas/levels).
 */
async function createFieldStaffAgent(req, res, next) {
    try {
        const ispId = req.ispId;
        const { name, fieldLevel = 'JUNIOR', fieldArea, fieldTeam, voipExtension } = req.body || {};
        if (!name || !fieldArea) {
            return res.status(400).json({ success: false, error: 'Agent name and assigned area are required.' });
        }
        const level = ['SENIOR', 'JUNIOR', 'SUPPORTER'].includes(String(fieldLevel).toUpperCase())
            ? String(fieldLevel).toUpperCase()
            : 'JUNIOR';
        const roleTitle =
            level === 'SENIOR' ? 'Senior Field Engineer' : level === 'SUPPORTER' ? 'Field Fiber Supporter' : 'Junior Field Technician';
        const area = String(fieldArea).trim().slice(0, 120);
        const team = String(fieldTeam || `Field Team - ${area}`).trim().slice(0, 120);
        const ext = voipExtension ? String(voipExtension).trim().slice(0, 32) : null;

        if (ext) {
            const conflict = await req.prisma.aiAgent.findFirst({ where: { ispId, voipExtension: ext }, select: { id: true, name: true } });
            if (conflict) {
                return res.status(409).json({ success: false, error: `VoIP Extension ${ext} is already assigned to ${conflict.name}.` });
            }
        }

        const slug = `field-${area.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${level.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
        const created = await req.prisma.aiAgent.create({
            data: {
                ispId,
                name: String(name).trim().slice(0, 160),
                slug,
                role: roleTitle,
                department: 'Field Operations',
                description: `${roleTitle} assigned to ${team} (${area}) for fiber plant patrol, ONT/splitter monitoring, and fault dispatch.`,
                instructions: `Monitor and patrol splitters, ONTs, and drop cables in ${area}.`,
                systemPrompt: `You are ${String(name).trim()}, ${roleTitle} in ${team} (${area} Area${ext ? `, Ext ${ext}` : ''}).`,
                status: 'ACTIVE',
                voipExtension: ext,
                voiceName: level === 'SUPPORTER' ? 'Aoede' : level === 'JUNIOR' ? 'Puck' : 'Charon',
                allowInboundCalls: true,
                allowAgentCalls: true,
                isPublished: true,
                createdBy: req.user?.id || null
            }
        });

        await req.prisma.$executeRaw`
            UPDATE ai_agents
            SET "fieldLevel" = ${level},
                "fieldArea" = ${area},
                "fieldTeam" = ${team},
                "liveAction" = 'PATROLLING',
                "liveActionDetail" = ${`Assigned to ${area}`}
            WHERE id = ${created.id}
        `;

        const tools = ['inspectFiberSplitterHierarchy', 'getSplitterDetails', 'getMyIncomingCalls', 'callVirtualAgent', 'getCustomer', 'getTicket', 'getONTStatus', 'getOLTStatus', 'consultAgent', 'requestAgentApproval'];
        for (const tk of tools) {
            await req.prisma.aiAgentTool.create({
                data: { agentId: created.id, toolKey: tk, toolName: tk, description: tk, enabled: true, requiresApproval: false, riskLevel: 'LOW' }
            }).catch(() => { });
        }

        res.status(201).json({ success: true, message: `${created.name} created and deployed to ${area}.`, data: created });
    } catch (err) {
        next(err);
    }
}

/**
 * Reassign area, team, level, name, or VoIP extension for an existing Virtual Field Staff agent.
 */
async function assignFieldStaffArea(req, res, next) {
    try {
        const ispId = req.ispId;
        const agentId = Number(req.params.agentId);
        const existing = await req.prisma.aiAgent.findFirst({ where: { id: agentId, ispId } });
        if (!existing) return res.status(404).json({ success: false, error: 'Field agent not found.' });

        const { name, fieldLevel, fieldArea, fieldTeam, voipExtension } = req.body || {};
        const ext = voipExtension !== undefined ? (String(voipExtension || '').trim() || null) : undefined;
        if (ext) {
            const conflict = await req.prisma.aiAgent.findFirst({ where: { ispId, voipExtension: ext, id: { not: agentId } }, select: { id: true, name: true } });
            if (conflict) return res.status(409).json({ success: false, error: `VoIP Extension ${ext} is already assigned to ${conflict.name}.` });
        }

        const level = fieldLevel && ['SENIOR', 'JUNIOR', 'SUPPORTER'].includes(String(fieldLevel).toUpperCase())
            ? String(fieldLevel).toUpperCase()
            : null;
        const roleTitle = level === 'SENIOR' ? 'Senior Field Engineer' : level === 'JUNIOR' ? 'Junior Field Technician' : level === 'SUPPORTER' ? 'Field Fiber Supporter' : undefined;

        if (name || roleTitle || ext !== undefined) {
            await req.prisma.aiAgent.update({
                where: { id: agentId },
                data: {
                    ...(name ? { name: String(name).trim().slice(0, 160) } : {}),
                    ...(roleTitle ? { role: roleTitle } : {}),
                    ...(ext !== undefined ? { voipExtension: ext } : {})
                }
            });
        }

        await req.prisma.$executeRaw`
            UPDATE ai_agents
            SET "fieldLevel" = COALESCE(${level}, "fieldLevel"),
                "fieldArea" = COALESCE(${fieldArea ? String(fieldArea).trim() : null}, "fieldArea"),
                "fieldTeam" = COALESCE(${fieldTeam ? String(fieldTeam).trim() : null}, "fieldTeam")
            WHERE id = ${agentId}
        `;

        res.json({ success: true, message: 'Field staff assignment updated.' });
    } catch (err) {
        next(err);
    }
}

/**
 * Build a live database-backed field status summary for a Virtual Field Staff agent's area.
 */
async function buildLiveAreaFieldReport(prisma, ispId, agent, areaName, queryText) {
    const area = String(areaName || '').trim();
    const areaLower = area.toLowerCase();

    const [customers, splitters, onts, openTickets] = await Promise.all([
        prisma.customer.findMany({
            where: {
                ispId,
                isDeleted: false,
                ...(area
                    ? {
                          OR: [
                              { customerUniqueId: { contains: area, mode: 'insensitive' } },
                              { splitter: { name: { contains: area, mode: 'insensitive' } } },
                              { splitter: { splitterId: { contains: area, mode: 'insensitive' } } },
                              { lead: { address: { contains: area, mode: 'insensitive' } } },
                              { lead: { street: { contains: area, mode: 'insensitive' } } },
                              { lead: { district: { contains: area, mode: 'insensitive' } } },
                              { lead: { firstName: { contains: area, mode: 'insensitive' } } },
                              { lead: { lastName: { contains: area, mode: 'insensitive' } } }
                          ]
                      }
                    : {})
            },
            select: {
                id: true,
                customerUniqueId: true,
                status: true,
                lead: { select: { firstName: true, lastName: true, address: true } },
                devices: {
                    select: { serialNumber: true, ponSerial: true },
                    take: 3
                }
            },
            take: 150
        }),
        prisma.splitter.findMany({
            where: {
                ispId,
                isDeleted: false,
                ...(area
                    ? {
                          OR: [
                              { name: { contains: area, mode: 'insensitive' } },
                              { splitterId: { contains: area, mode: 'insensitive' } }
                          ]
                      }
                    : {})
            },
            select: { id: true, splitterId: true, name: true, splitRatio: true, usedPorts: true, portCount: true },
            take: 100
        }),
        prisma.oNT.findMany({
            where: {
                ispId,
                isDeleted: false,
                ...(area
                    ? {
                          OR: [
                              { description: { contains: area, mode: 'insensitive' } },
                              { serialNumber: { contains: area, mode: 'insensitive' } }
                          ]
                      }
                    : {})
            },
            select: {
                serialNumber: true,
                status: true,
                rxPower: true,
                description: true
            },
            take: 200
        }),
        prisma.ticket.findMany({
            where: {
                ispId,
                status: { notIn: ['CLOSED', 'RESOLVED'] },
                ...(area
                    ? {
                          OR: [
                              { title: { contains: area, mode: 'insensitive' } },
                              { description: { contains: area, mode: 'insensitive' } },
                              { customer: { lead: { address: { contains: area, mode: 'insensitive' } } } },
                              { customer: { splitter: { name: { contains: area, mode: 'insensitive' } } } }
                          ]
                      }
                    : {})
            },
            select: { id: true, ticketNumber: true, title: true, priority: true, status: true },
            take: 20
        })
    ]);

    const custSerials = [];
    const serialToCust = new Map();
    for (const c of customers) {
        const custLabel = [c.lead?.firstName, c.lead?.lastName].filter(Boolean).join(' ') || c.customerUniqueId || `Customer #${c.id}`;
        for (const d of c.devices || []) {
            for (const sn of [d.serialNumber, d.ponSerial]) {
                if (sn) {
                    custSerials.push(sn);
                    serialToCust.set(sn, custLabel);
                }
            }
        }
    }
    const custOnts = custSerials.length > 0
        ? await prisma.oNT.findMany({
              where: { ispId, isDeleted: false, serialNumber: { in: custSerials.slice(0, 300) } },
              select: { serialNumber: true, status: true, rxPower: true, description: true }
          })
        : [];

    const ontMap = new Map();
    for (const o of [...onts, ...custOnts]) {
        ontMap.set(o.serialNumber, {
            ...o,
            label: serialToCust.get(o.serialNumber) || o.description || o.serialNumber
        });
    }
    const mergedOnts = Array.from(ontMap.values());

    const activeCustomers = customers.filter((c) => String(c.status || '').toLowerCase() === 'active').length;
    const onlineOnts = mergedOnts.filter((o) => String(o.status || '').toLowerCase() === 'online').length;
    const offlineOnts = mergedOnts.filter((o) => String(o.status || '').toLowerCase() === 'offline');
    const weakOnts = mergedOnts.filter((o) => o.rxPower != null && Number(o.rxPower) <= -27);

    const totalSplitterPorts = splitters.reduce((s, sp) => s + Number(sp.portCount || 0), 0);
    const usedSplitterPorts = splitters.reduce((s, sp) => s + Number(sp.usedPorts || 0), 0);

    const offlinePreview = offlineOnts
        .slice(0, 5)
        .map((o) => `${o.label} (${o.serialNumber})`)
        .join(', ');
    const weakPreview = weakOnts
        .slice(0, 4)
        .map((o) => `${o.label}: ${Number(o.rxPower).toFixed(2)} dBm`)
        .join(', ');
    const ticketPreview = openTickets
        .slice(0, 4)
        .map((t) => `${t.ticketNumber} [${t.priority}]: ${t.title}`)
        .join(' | ');

    const lines = [
        `[${agent.name} — ${area || 'All Sectors'} Live Field Report]`,
        `Customers in ${area || 'sector'}: ${customers.length} total (${activeCustomers} active).`,
        `ONT Status: ${onlineOnts} online, ${offlineOnts.length} offline, ${weakOnts.length} weak optical RX (≤ -27 dBm) out of ${onts.length} matched ONTs.`,
        `Splitters: ${splitters.length} splitter(s), ${usedSplitterPorts}/${totalSplitterPorts} ports used (${Math.max(0, totalSplitterPorts - usedSplitterPorts)} free).`,
        `Open Tickets: ${openTickets.length}${ticketPreview ? ` — ${ticketPreview}` : ''}.`
    ];
    if (offlinePreview) lines.push(`Offline ONTs: ${offlinePreview}.`);
    if (weakPreview) lines.push(`Weak Signal ONTs: ${weakPreview}.`);
    if (areaLower && customers.length === 0 && onts.length === 0) {
        lines.push(`Note: No customers matched "${area}" in address/city fields; check splitter/ONT naming or reassign area.`);
    }

    return {
        reply: lines.join('\n'),
        summary: {
            area: area || 'All',
            totalCustomers: customers.length,
            activeCustomers,
            totalOnts: onts.length,
            onlineOnts,
            offlineOnts: offlineOnts.length,
            weakOnts: weakOnts.length,
            splitters: splitters.length,
            usedPorts: usedSplitterPorts,
            totalPorts: totalSplitterPorts,
            openTickets: openTickets.length
        }
    };
}

/**
 * Interact with a Virtual Field Staff agent in real time (Call, Chat/Message, or Email/Ticket instruction).
 * Updates liveAction state for 3D character animation and persists real call/task/activity logs.
 */
async function interactWithFieldStaff(req, res, next) {
    try {
        const ispId = req.ispId;
        const { agentId, mode = 'message', message = '', subject = '' } = req.body || {};
        const agent = await req.prisma.aiAgent.findFirst({ where: { id: Number(agentId), ispId } });
        if (!agent) return res.status(404).json({ success: false, error: 'Field agent not found.' });

        const metaRows = await req.prisma.$queryRaw`
            SELECT "fieldArea", "fieldLevel", "fieldTeam" FROM ai_agents WHERE id = ${agent.id} LIMIT 1
        `.catch(() => []);
        const agentArea = metaRows?.[0]?.fieldArea || '';

        const cleanMsg = String(message || subject || 'Status check').trim();
        const requesterId = Number(req.user?.id || req.userId || 0) || 1;
        const callerName = req.user?.name || req.user?.email || 'NOC / Admin';

        // Auto-return field agent from transient interaction back to patrol after brief animation window
        const schedulePatrolResume = (delayMs) => {
            setTimeout(() => {
                req.prisma.$executeRaw`
                    UPDATE ai_agents
                    SET "liveAction" = 'PATROLLING',
                        "liveActionDetail" = ${`Monitoring ${agentArea || 'sector'}`},
                        "updatedAt" = NOW()
                    WHERE id = ${agent.id}
                `.catch(() => { });
            }, delayMs);
        };

        if (mode === 'call') {
            await req.prisma.$executeRaw`
                UPDATE ai_agents SET "liveAction" = 'ON_CALL', "liveActionDetail" = ${cleanMsg.slice(0, 180)}, "updatedAt" = NOW() WHERE id = ${agent.id}
            `;
            schedulePatrolResume(15000);
            const [areaIntel, callRes] = await Promise.all([
                buildLiveAreaFieldReport(req.prisma, ispId, agent, agentArea, cleanMsg),
                (async () => {
                    try {
                        const { callVirtualAgentService } = require('../services/ai-fiber-field-intel.service');
                        return await callVirtualAgentService({
                            prisma: req.prisma,
                            ispId,
                            callerAgent: null,
                            callerNumber: req.user?.yeastarExt || 'Admin',
                            callerName,
                            targetQuery: agent.voipExtension || String(agent.id),
                            topic: cleanMsg,
                            direction: 'inbound',
                            callerType: 'STAFF'
                        });
                    } catch {
                        return null;
                    }
                })()
            ]);
            const spokenReply = callRes?.reply || callRes?.transcript || areaIntel.reply;
            return res.json({
                success: true,
                mode: 'call',
                liveAction: 'ON_CALL',
                reply: `${spokenReply}\n\n${areaIntel.reply}`,
                transcript: callRes?.transcript || spokenReply,
                callLogId: callRes?.callLogId || null,
                areaSummary: areaIntel.summary
            });
        }

        if (mode === 'email') {
            await req.prisma.$executeRaw`
                UPDATE ai_agents SET "liveAction" = 'CHECKING_EMAIL', "liveActionDetail" = ${cleanMsg.slice(0, 180)}, "updatedAt" = NOW() WHERE id = ${agent.id}
            `;
            schedulePatrolResume(10000);
            const [areaIntel, task] = await Promise.all([
                buildLiveAreaFieldReport(req.prisma, ispId, agent, agentArea, cleanMsg),
                req.prisma.aiAgentTask.create({
                    data: {
                        ispId,
                        agentId: agent.id,
                        requestedBy: requesterId,
                        title: `[Field Email] ${String(subject || cleanMsg).slice(0, 140)}`,
                        description: cleanMsg,
                        taskType: 'FIELD_EMAIL_INSTRUCTION',
                        status: 'IN_PROGRESS',
                        priority: 'HIGH',
                        input: { source: '3D_GIS_EMAIL', sender: callerName, subject, message: cleanMsg },
                        startedAt: new Date()
                    }
                })
            ]);
            if (req.prisma.aiAgentActivityLog) {
                await req.prisma.aiAgentActivityLog.create({
                    data: {
                        ispId,
                        agentId: agent.id,
                        userId: requesterId,
                        eventType: 'FIELD_EMAIL_RECEIVED',
                        description: `${agent.name} received email instruction from ${callerName}: ${cleanMsg}`,
                        metadata: { taskId: task.id }
                    }
                }).catch(() => { });
            }
            return res.json({
                success: true,
                mode: 'email',
                liveAction: 'CHECKING_EMAIL',
                taskId: task.id,
                reply: `Email acknowledged (Task #${task.id}).\n\n${areaIntel.reply}`,
                areaSummary: areaIntel.summary
            });
        }

        // Default: 'message' / chat
        await req.prisma.$executeRaw`
            UPDATE ai_agents SET "liveAction" = 'MESSAGING_CHAT', "liveActionDetail" = ${cleanMsg.slice(0, 180)}, "updatedAt" = NOW() WHERE id = ${agent.id}
        `;
        schedulePatrolResume(10000);
        const areaIntel = await buildLiveAreaFieldReport(req.prisma, ispId, agent, agentArea, cleanMsg);

        if (req.prisma.aiAgentActivityLog) {
            await req.prisma.aiAgentActivityLog.create({
                data: {
                    ispId,
                    agentId: agent.id,
                    userId: requesterId,
                    eventType: 'FIELD_CHAT_MESSAGE',
                    description: `${callerName} messaged ${agent.name}: ${cleanMsg}`,
                    metadata: { reply: areaIntel.reply.slice(0, 500) }
                }
            }).catch(() => { });
        }

        return res.json({
            success: true,
            mode: 'message',
            liveAction: 'MESSAGING_CHAT',
            reply: areaIntel.reply,
            areaSummary: areaIntel.summary
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    listMapFolders,
    createFolder,
    uploadMapFile,
    getFileContent,
    deleteMapFile,
    getGisInventory,
    getAiFieldStaffStatus,
    dispatchAiFieldStaff,
    createFieldStaffAgent,
    assignFieldStaffArea,
    interactWithFieldStaff,
    createGisNode,
    deleteGisNode,
    createGisRoute,
    deleteGisRoute
};

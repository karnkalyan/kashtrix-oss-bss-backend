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
        } catch {}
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

module.exports = {
    listMapFolders,
    createFolder,
    uploadMapFile,
    getFileContent,
    deleteMapFile,
    getGisInventory,
    createGisNode,
    deleteGisNode,
    createGisRoute,
    deleteGisRoute
};

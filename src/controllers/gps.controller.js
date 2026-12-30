// src/controllers/gps.controller.js

async function updateLocation(req, res, next) {
    try {
        const userId = req.user?.id;
        if (!userId) {
            return res.status(401).json({ success: false, error: 'Unauthorized' });
        }

        const { latitude, longitude, accuracy, altitude, speed, heading, battery, deviceTimestamp, permissionStatus = 'GRANTED' } = req.body;

        if (latitude === undefined || longitude === undefined) {
            return res.status(400).json({ success: false, error: 'latitude and longitude are required' });
        }

        const lat = Number(latitude);
        const lng = Number(longitude);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, error: 'Invalid latitude or longitude' });
        }
        const retentionDays = Math.min(365, Math.max(1, Number(process.env.GPS_RETENTION_DAYS || 30)));
        const location = await req.prisma.$transaction(async tx => {
          const created = await tx.userGPSLocation.create({
            data: {
                userId,
                latitude: lat,
                longitude: lng,
                accuracy: accuracy !== undefined ? Number(accuracy) : null,
                altitude: altitude !== undefined ? Number(altitude) : null,
                speed: speed !== undefined ? Number(speed) : null,
                heading: heading !== undefined ? Number(heading) : null,
                battery: battery !== undefined ? Number(battery) : null,
                deviceTimestamp: deviceTimestamp ? new Date(deviceTimestamp) : null,
                receivedAt: new Date(),
                permissionStatus: String(permissionStatus).slice(0, 32),
                timestamp: new Date()
            }
          });
          await tx.userGPSLocation.deleteMany({ where: {
            userId,
            timestamp: { lt: new Date(Date.now() - retentionDays * 86_400_000) },
          } });
          return created;
        });

        const wsManager = req.app.get('webSocketManager');
        if (wsManager) {
            wsManager.emitEvent('gps.location.updated', {
                ispId: req.user.ispId,
                branchId: req.user.branchId,
                resellerId: req.user.resellerId,
                userId,
                latestLocation: location
            });
        }

        return res.json({ success: true, data: location });
    } catch (err) {
        return next(err);
    }
}

async function getFieldStaffLocations(req, res, next) {
    try {
        const ispId = Number(req.ispId);

        // Get latest location for each active user in this ISP
        const users = await req.prisma.user.findMany({
            where: {
                ispId, isDeleted: false, status: 'active',
                ...(req.branchId ? { branchId: req.branchId } : {}),
                ...(req.user?.resellerId ? { resellerId: req.user.resellerId } : {}),
                role: {
                    is: {
                        OR: [
                            { name: { contains: 'Field Staff' } },
                            { name: { contains: 'field_staff' } },
                            { permissions: { some: { name: 'gps_submit_own' } } }
                        ]
                    }
                }
            },
            select: {
                id: true,
                name: true,
                email: true,
                role: { select: { name: true } },
                department: { select: { name: true } },
                user_gps_locations: {
                    take: 1,
                    orderBy: { timestamp: 'desc' }
                }
            }
        });

        const staleAfterMs = Math.max(60_000, Number(process.env.GPS_STALE_AFTER_MS || 300_000));
        const activeStaff = users.map(u => {
            const latest = u.user_gps_locations[0] || null;
            const ageMs = latest ? Date.now() - new Date(latest.receivedAt || latest.timestamp).getTime() : null;
            return {
                userId: u.id,
                name: u.name,
                email: u.email,
                role: u.role?.name || 'Staff',
                department: u.department?.name || 'N/A',
                latestLocation: latest,
                locationStatus: !latest ? 'unavailable' : latest.permissionStatus === 'DENIED' ? 'permission_denied' : ageMs > staleAfterMs ? 'stale' : 'current',
                ageSeconds: ageMs === null ? null : Math.max(0, Math.floor(ageMs / 1000)),
            };
        });

        return res.json({
            success: true,
            data: activeStaff,
            totalStaff: activeStaff.length,
            totalStaffWithLocation: activeStaff.filter(staff => staff.latestLocation).length
        });
    } catch (err) {
        return next(err);
    }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function summarizeGpsRoute(points = []) {
    if (!Array.isArray(points) || points.length === 0) {
        return {
            totalPoints: 0,
            totalDistanceMeters: 0,
            totalDistanceKm: 0,
            durationMinutes: 0,
            stops: [],
            gaps: []
        };
    }

    let totalDistanceMeters = 0;
    const stops = [];
    const gaps = [];

    let stopStartIdx = 0;
    for (let i = 1; i < points.length; i += 1) {
        const prev = points[i - 1];
        const curr = points[i];
        const dist = haversineMeters(prev.latitude, prev.longitude, curr.latitude, curr.longitude);
        const dtMs = new Date(curr.timestamp).getTime() - new Date(prev.timestamp).getTime();

        // Filter wild GPS teleport jitter (> 50km jump in < 60s)
        if (!(dist > 50000 && dtMs < 60000)) {
            totalDistanceMeters += dist;
        }

        if (dtMs >= 15 * 60 * 1000) {
            gaps.push({
                from: prev.timestamp,
                to: curr.timestamp,
                durationMinutes: Math.round(dtMs / 60000)
            });
        }

        const anchor = points[stopStartIdx];
        const driftFromAnchor = haversineMeters(anchor.latitude, anchor.longitude, curr.latitude, curr.longitude);
        if (driftFromAnchor > 50) {
            const dwellMs = new Date(prev.timestamp).getTime() - new Date(anchor.timestamp).getTime();
            if (dwellMs >= 4 * 60 * 1000) {
                stops.push({
                    latitude: anchor.latitude,
                    longitude: anchor.longitude,
                    arrivedAt: anchor.timestamp,
                    departedAt: prev.timestamp,
                    durationMinutes: Math.round(dwellMs / 60000),
                    pointIndex: stopStartIdx
                });
            }
            stopStartIdx = i;
        }
    }

    // Check trailing stop
    if (points.length > 1) {
        const anchor = points[stopStartIdx];
        const last = points[points.length - 1];
        const dwellMs = new Date(last.timestamp).getTime() - new Date(anchor.timestamp).getTime();
        if (dwellMs >= 4 * 60 * 1000 && stopStartIdx < points.length - 1) {
            stops.push({
                latitude: anchor.latitude,
                longitude: anchor.longitude,
                arrivedAt: anchor.timestamp,
                departedAt: last.timestamp,
                durationMinutes: Math.round(dwellMs / 60000),
                pointIndex: stopStartIdx
            });
        }
    }

    const firstMs = new Date(points[0].timestamp).getTime();
    const lastMs = new Date(points[points.length - 1].timestamp).getTime();
    const durationMinutes = Math.max(0, Math.round((lastMs - firstMs) / 60000));

    return {
        totalPoints: points.length,
        totalDistanceMeters: Math.round(totalDistanceMeters),
        totalDistanceKm: Number((totalDistanceMeters / 1000).toFixed(2)),
        durationMinutes,
        stops,
        gaps
    };
}

async function getLocationHistory(req, res, next) {
    try {
        const userId = Number(req.params.userId);
        const { limit = 1000, date, from, to } = req.query;

        const target = await req.prisma.user.findFirst({ where: {
            id: userId, ispId: Number(req.ispId), isDeleted: false,
            ...(req.branchId ? { branchId: req.branchId } : {}),
            ...(req.user?.resellerId ? { resellerId: req.user.resellerId } : {}),
        }, select: { id: true, name: true } });
        if (!target) return res.status(404).json({ success: false, error: 'Field staff user not found' });

        const where = { userId: target.id };
        if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
            const start = new Date(`${String(date).trim()}T00:00:00.000Z`);
            const end = new Date(`${String(date).trim()}T23:59:59.999Z`);
            // Broaden window slightly (+/- 6h) to cover local timezone offsets (e.g. UTC+05:45)
            where.timestamp = {
                gte: new Date(start.getTime() - 6 * 3600 * 1000),
                lte: new Date(end.getTime() + 6 * 3600 * 1000)
            };
        } else if (from || to) {
            where.timestamp = {};
            if (from) where.timestamp.gte = new Date(String(from));
            if (to) where.timestamp.lte = new Date(String(to));
        }

        const rawHistory = await req.prisma.userGPSLocation.findMany({
            where,
            take: Math.min(2000, Math.max(1, Number(limit) || 1000)),
            orderBy: { timestamp: 'asc' }
        });

        const summary = summarizeGpsRoute(rawHistory);

        await req.prisma.auditLog.create({ data: {
            ispId: Number(req.ispId), branchId: req.branchId || null, userId: req.user.id,
            action: 'GPS_LOCATION_HISTORY_VIEWED', details: JSON.stringify({ targetUserId: target.id, date: date || null, records: rawHistory.length }), ip: req.ip,
        } }).catch(() => {});

        return res.json({ success: true, data: rawHistory, summary });
    } catch (err) {
        return next(err);
    }
}

module.exports = {
    updateLocation,
    getFieldStaffLocations,
    getLocationHistory
};

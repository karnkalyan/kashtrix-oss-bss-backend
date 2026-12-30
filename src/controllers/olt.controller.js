const getDriver = require('../drivers');
const { getBranchFilter } = require('../utils/branchHelper');

function parseServicePort(servicePort) {
  if (!servicePort) return null;
  const cleanPort = String(servicePort).split(':')[0].trim();
  const parts = cleanPort.split('/').map(p => Number(p.trim()));
  if (parts.some(n => Number.isNaN(n))) return null;
  if (parts.length === 3) {
    return { frame: parts[0], slot: parts[1], port: parts[2] };
  }
  if (parts.length === 2) {
    return { frame: 0, slot: parts[0], port: parts[1] };
  }
  return null;
}

/**
 * Recompute OLT & serviceBoard physical PON port usage from unique PON ports (NOT ONT/subscriber count).
 */
async function recalculateOltPortUsage(prisma, oltId) {
  const numericOltId = Number(oltId);
  if (!numericOltId) return null;

  const [oltRecord, onts] = await Promise.all([
    prisma.oLT.findUnique({
      where: { id: numericOltId },
      include: { serviceBoards: { where: { status: 'active' } } }
    }),
    prisma.oNT.findMany({
      where: { oltId: numericOltId, isDeleted: false },
      select: { servicePort: true, status: true, ontDetails: { select: { fsp: true } } }
    })
  ]);
  if (!oltRecord) return null;

  const uniqueOltPorts = new Set();
  const slotPortSets = new Map();
  let activeOntsCount = 0;

  for (const o of onts) {
    if (String(o.status || '').toLowerCase() === 'online') activeOntsCount++;
    const rawPort = o.ontDetails?.fsp || o.servicePort || '';
    const parsed = parseServicePort(rawPort);
    if (!parsed) continue;
    uniqueOltPorts.add(`${parsed.frame}/${parsed.slot}/${parsed.port}`);
    if (!slotPortSets.has(parsed.slot)) slotPortSets.set(parsed.slot, new Set());
    slotPortSets.get(parsed.slot).add(`${parsed.slot}/${parsed.port}`);
  }

  for (const board of (oltRecord.serviceBoards || [])) {
    const usedBoardPorts = Math.min(board.portCount || 0, (slotPortSets.get(board.slot) || new Set()).size);
    const availBoardPorts = Math.max(0, (board.portCount || 0) - usedBoardPorts);
    await prisma.serviceBoard.update({
      where: { id: board.id },
      data: { usedPorts: usedBoardPorts, availablePorts: availBoardPorts }
    }).catch(() => {});
  }

  const totalPorts = Number(oltRecord.totalPorts || 0) ||
    (oltRecord.serviceBoards || []).reduce((s, b) => s + Number(b.portCount || 0), 0);
  const usedPorts = totalPorts > 0 ? Math.min(totalPorts, uniqueOltPorts.size) : uniqueOltPorts.size;
  const availablePorts = Math.max(0, totalPorts - usedPorts);

  await prisma.oLT.update({
    where: { id: numericOltId },
    data: {
      usedPorts,
      availablePorts,
      totalSubscribers: onts.length,
      activeSubscribers: activeOntsCount,
      lastSeen: new Date(),
      status: 'online',
      updatedAt: new Date()
    }
  });

  return { usedPorts, availablePorts, totalPorts, totalSubscribers: onts.length, activeSubscribers: activeOntsCount };
}


/**
 * List OLTs with pagination and search
 */
async function listOlts(req, res, next) {
  try {
    const {
      search,
      status,
      vendor,
      model,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    const branchFilter = await getBranchFilter(req);
    const where = {
      isDeleted: false,
      ispId: req.ispId,
      ...branchFilter
    };

    if (status && status !== 'all') where.status = status;
    if (vendor && vendor !== 'all') where.vendor = vendor;
    if (model) where.model = { contains: model };

    if (search) {
      where.OR = [
        { name: { contains: search } },
        { ipAddress: { contains: search } },
        { model: { contains: search } },
        { vendor: { contains: search } },
        { serialNumber: { contains: search } },
        { region: { contains: search } },
        { site: { contains: search } }
      ];
    }

    const skip = (page - 1) * limit;

    const [olts, total] = await Promise.all([
      req.prisma.oLT.findMany({
        where,
        include: {
          serviceBoards: {
            orderBy: { slot: 'asc' }
          },
          onts: {
            where: { isDeleted: false },
            select: {
              id: true,
              status: true,
              servicePort: true
            }
          },
          oltVlans: {
            where: {
              status: 'active'
            }
          },
          oltProfiles: true,
          oltLoadFiles: { orderBy: { createdAt: 'asc' } },
          _count: {
            select: {
              onts: { where: { isDeleted: false } }
            }
          }
        },
        orderBy: { [sortBy]: sortOrder },
        skip,
        take: Number(limit)
      }),
      req.prisma.oLT.count({ where })
    ]);

    const data = olts.map(olt => {
      // ---- PARSE ALL USED PHYSICAL PORTS (OLT LEVEL)
      const allPorts = olt.onts
        .map(o => parseServicePort(o.servicePort))
        .filter(Boolean)
        .map(p => `${p.slot}/${p.port}`);

      const uniqueOltPorts = new Set(allPorts);
      const oltUsedPorts = uniqueOltPorts.size;

      // ---- SERVICE BOARD LEVEL
      const serviceBoards = olt.serviceBoards.map(board => {
        const boardPorts = olt.onts
          .map(o => parseServicePort(o.servicePort))
          .filter(p => p && p.slot === board.slot)
          .map(p => `${p.slot}/${p.port}`);

        const usedPorts = new Set(boardPorts).size;
        const availablePorts = board.portCount - usedPorts;

        return {
          id: board.id.toString(),
          slot: board.slot,
          type: board.type,
          portCount: board.portCount,
          usedPorts,
          availablePorts,
          status: board.status,
          temperature: board.temperature,
          powerConsumption: board.powerConsumption,
          firmwareVersion: board.firmwareVersion,
          serialNumber: board.serialNumber
        };
      });

      const totalPorts = serviceBoards.reduce((s, b) => s + b.portCount, 0);

      // ---- VLANs (OLT‑level)
      const vlans = olt.oltVlans.map(vlan => ({
        id: vlan.id.toString(),
        vlanId: vlan.vlanId,
        name: vlan.name,
        description: vlan.description,
        gemIndex: vlan.gemIndex,
        vlanType: vlan.vlanType,
        priority: vlan.priority,
        status: vlan.status
      }));

      // ---- Profiles (OLT‑level)
      const profiles = olt.oltProfiles.map(profile => ({
        id: profile.id.toString(),
        profileId: profile.profileId,
        name: profile.name,
        type: profile.type,
        description: profile.description,
        upstreamBandwidth: profile.upstreamBandwidth,
        downstreamBandwidth: profile.downstreamBandwidth,
        tcontType: profile.tcontType,
        services: profile.services ? JSON.parse(profile.services) : [],
        vlans: profile.vlans ? JSON.parse(profile.vlans) : [],
        qosProfile: profile.qosProfile
      }));

      const loadFiles = olt.oltLoadFiles.map(file => ({
        id: file.id.toString(), tftpHost: file.tftpHost, filename: file.filename
      }));

      return {
        id: olt.id.toString(),
        name: olt.name,
        ipAddress: olt.ipAddress,
        model: olt.model,
        vendor: olt.vendor,
        serialNumber: olt.serialNumber || '',
        firmwareVersion: olt.firmwareVersion || '',
        defaultTransport: olt.defaultTransport || 'ssh',
        status: olt.status,
        lastSeen: olt.lastSeen?.toISOString(),
        totalPorts,
        usedPorts: oltUsedPorts,
        availablePorts: totalPorts - oltUsedPorts,
        totalSubscribers: olt._count.onts,
        activeSubscribers: olt.onts.filter(o => o.status === 'online').length,
        serviceBoards,
        vlans,      // 👈 Added
        profiles,
        loadFiles
      };
    });

    const totalPages = Math.max(1, Math.ceil(total / Number(limit || 10)));
    return res.json({
      success: true,
      data,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages,
        hasNextPage: Number(page) < totalPages,
        hasPreviousPage: Number(page) > 1
      }
    });

  } catch (err) {
    console.error('listOlts error:', err);
    next(err);
  }
}


/**
 * Get OLT by ID with details
 */
async function getOltById(req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid OLT ID" });

    const branchFilter = await getBranchFilter(req);
    const olt = await req.prisma.oLT.findFirst({
      where: {
        id,
        isDeleted: false,
        ispId: req.ispId,
        ...branchFilter
      },
      include: {
        serviceBoards: {
          orderBy: { slot: 'asc' },
          select: {
            id: true,
            slot: true,
            type: true,
            portCount: true,
            usedPorts: true,
            availablePorts: true,
            status: true,
            temperature: true,
            powerConsumption: true,
            firmwareVersion: true,
            serialNumber: true,
            createdAt: true,
            updatedAt: true
          }
        },
        splitters: {
          where: { isDeleted: false },
          select: {
            id: true,
            name: true,
            splitterId: true,
            splitRatio: true,
            splitterType: true,
            portCount: true,
            usedPorts: true,
            availablePorts: true,
            isMaster: true,
            masterSplitterId: true,
            location: true,
            upstreamFiber: true,
            connectedServiceBoard: true,
            status: true,
            notes: true,
            createdAt: true,
            updatedAt: true
          },
          take: 10,
          orderBy: { createdAt: 'desc' }
        },
        // ✅ FIXED: include related lead and service connection for customer details
        customers: {
          where: { isDeleted: false },
          select: {
            id: true,
            customerUniqueId: true,
            status: true,
            createdAt: true,
            lead: {  // get personal details from the related lead
              select: {
                firstName: true,
                lastName: true,
                phoneNumber: true,
                email: true
              }
            },
            serviceDetails: {  // get OLT port from the active service connection
              where: { status: 'active' },
              select: {
                oltPort: true
              },
              take: 1
            }
          },
          take: 10,
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Calculate port statistics
    const totalPorts = olt.serviceBoards.reduce((sum, board) => sum + board.portCount, 0);
    const usedPorts = olt.serviceBoards.reduce((sum, board) => sum + board.usedPorts, 0);
    const availablePorts = totalPorts - usedPorts;

    // Parse JSON fields
    const capabilities = olt.capabilities ? JSON.parse(olt.capabilities) : [];

    // ✅ Format customer data to match frontend expectations
    const formattedCustomers = olt.customers.map(customer => ({
      id: customer.id.toString(),
      customerUniqueId: customer.customerUniqueId,
      firstName: customer.lead?.firstName || '',
      lastName: customer.lead?.lastName || '',
      phoneNumber: customer.lead?.phoneNumber || '',
      email: customer.lead?.email || '',
      oltPort: customer.serviceDetails[0]?.oltPort || null,
      status: customer.status,
      createdAt: customer.createdAt.toISOString()
    }));

    return res.json({
      success: true,
      data: {
        id: olt.id.toString(),
        name: olt.name,
        ipAddress: olt.ipAddress,
        model: olt.model,
        vendor: olt.vendor,
        serialNumber: olt.serialNumber || '',
        firmwareVersion: olt.firmwareVersion || '',
        status: olt.status,
        lastSeen: olt.lastSeen?.toISOString() || new Date().toISOString(),
        totalPorts,
        usedPorts,
        availablePorts,
        totalSubscribers: olt.totalSubscribers || 0,
        activeSubscribers: olt.activeSubscribers || 0,
        serviceBoards: olt.serviceBoards.map(board => ({
          id: board.id.toString(),
          slot: board.slot,
          type: board.type,
          portCount: board.portCount,
          usedPorts: board.usedPorts,
          availablePorts: board.availablePorts,
          status: board.status,
          temperature: board.temperature,
          powerConsumption: board.powerConsumption,
          firmwareVersion: board.firmwareVersion,
          serialNumber: board.serialNumber
        })),
        sshConfig: {
          host: olt.sshHost || olt.ipAddress,
          port: olt.sshPort || 22,
          username: olt.sshUsername || 'admin',
          password: olt.sshPassword || '',
          enablePassword: olt.sshEnablePassword || '',
          sshKey: olt.sshKey || ''
        },
        telnetConfig: {
          enabled: olt.telnetEnabled || false,
          port: olt.telnetPort || 23
        },
        management: {
          snmpEnabled: olt.snmpEnabled || false,
          snmpCommunity: olt.snmpCommunity || 'public',
          snmpVersion: olt.snmpVersion || 'v2c',
          webInterface: olt.webInterface || false,
          webPort: olt.webPort || 80,
          webSSL: olt.webSSL || false,
          apiEnabled: olt.apiEnabled || false,
          apiPort: olt.apiPort || 8080
        },
        location: {
          region: olt.region || '',
          site: olt.site || '',
          rack: olt.rack || 1,
          position: olt.position || 1,
          latitude: olt.latitude || 0,
          longitude: olt.longitude || 0,
          notes: olt.locationNotes || ''
        },
        capabilities: olt.capabilities ? JSON.parse(olt.capabilities) : [],
        createdAt: olt.createdAt.toISOString(),
        updatedAt: olt.updatedAt.toISOString(),
        lastBackup: olt.lastBackup ? olt.lastBackup.toISOString() : undefined,
        backupSchedule: olt.backupSchedule || 'none',
        autoProvisioning: olt.autoProvisioning || false,
        redundancy: olt.redundancy || false,
        powerSupply: olt.powerSupply || 1,
        cooling: olt.cooling || 'active',
        notes: olt.notes || '',
        splitters: olt.splitters,
        customers: formattedCustomers
      }
    });
  } catch (err) {
    console.error("getOltById error:", err);
    return next(err);
  }
}


/**
 * Get OLT by ID with details
 */
async function getOltById(req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid OLT ID" });

    const branchFilter = await getBranchFilter(req);
    const olt = await req.prisma.oLT.findFirst({
      where: {
        id,
        isDeleted: false,
        ispId: req.ispId,
        ...branchFilter
      },
      include: {
        serviceBoards: {
          orderBy: { slot: 'asc' },
          select: {
            id: true,
            slot: true,
            type: true,
            portCount: true,
            usedPorts: true,
            availablePorts: true,
            status: true,
            temperature: true,
            powerConsumption: true,
            firmwareVersion: true,
            serialNumber: true,
            createdAt: true,
            updatedAt: true
          }
        },
        splitters: {
          where: { isDeleted: false },
          select: {
            id: true,
            name: true,
            splitterId: true,
            splitRatio: true,
            splitterType: true,
            portCount: true,
            usedPorts: true,
            availablePorts: true,
            isMaster: true,
            masterSplitterId: true,
            location: true,
            upstreamFiber: true,
            connectedServiceBoard: true,
            status: true,
            notes: true,
            createdAt: true,
            updatedAt: true
          },
          take: 10,
          orderBy: { createdAt: 'desc' }
        },
        customers: {
          where: { isDeleted: false },
          select: {
            id: true,
            customerUniqueId: true,
            status: true,
            createdAt: true,
            lead: {
              select: {
                firstName: true,
                lastName: true,
                phoneNumber: true,
                email: true
              }
            },
            serviceDetails: {
              where: { status: 'active' },
              select: {
                oltPort: true
              },
              take: 1
            }
          },
          take: 10,
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const totalPorts = olt.serviceBoards.reduce((sum, board) => sum + board.portCount, 0);
    const usedPorts = olt.serviceBoards.reduce((sum, board) => sum + board.usedPorts, 0);
    const availablePorts = totalPorts - usedPorts;

    const capabilities = olt.capabilities ? JSON.parse(olt.capabilities) : [];

    const formattedCustomers = olt.customers.map(customer => ({
      id: customer.id.toString(),
      customerUniqueId: customer.customerUniqueId,
      firstName: customer.lead?.firstName || '',
      lastName: customer.lead?.lastName || '',
      phoneNumber: customer.lead?.phoneNumber || '',
      email: customer.lead?.email || '',
      oltPort: customer.serviceDetails[0]?.oltPort || null,
      status: customer.status,
      createdAt: customer.createdAt.toISOString()
    }));

    return res.json({
      success: true,
      data: {
        id: olt.id.toString(),
        name: olt.name,
        ipAddress: olt.ipAddress,
        model: olt.model,
        vendor: olt.vendor,
        serialNumber: olt.serialNumber || '',
        firmwareVersion: olt.firmwareVersion || '',
        status: olt.status,
        lastSeen: olt.lastSeen?.toISOString() || new Date().toISOString(),
        totalPorts,
        usedPorts,
        availablePorts,
        totalSubscribers: olt.totalSubscribers || 0,
        activeSubscribers: olt.activeSubscribers || 0,
        serviceBoards: olt.serviceBoards.map(board => ({
          id: board.id.toString(),
          slot: board.slot,
          type: board.type,
          portCount: board.portCount,
          usedPorts: board.usedPorts,
          availablePorts: board.availablePorts,
          status: board.status,
          temperature: board.temperature,
          powerConsumption: board.powerConsumption,
          firmwareVersion: board.firmwareVersion,
          serialNumber: board.serialNumber
        })),
        sshConfig: {
          host: olt.sshHost || olt.ipAddress,
          port: olt.sshPort || 22,
          username: olt.sshUsername || 'admin',
          password: olt.sshPassword || '',
          enablePassword: olt.sshEnablePassword || '',
          sshKey: olt.sshKey || ''
        },
        telnetConfig: {
          enabled: olt.telnetEnabled || false,
          port: olt.telnetPort || 23
        },
        management: {
          snmpEnabled: olt.snmpEnabled || false,
          snmpCommunity: olt.snmpCommunity || 'public',
          snmpVersion: olt.snmpVersion || 'v2c',
          webInterface: olt.webInterface || false,
          webPort: olt.webPort || 80,
          webSSL: olt.webSSL || false,
          apiEnabled: olt.apiEnabled || false,
          apiPort: olt.apiPort || 8080
        },
        location: {
          region: olt.region || '',
          site: olt.site || '',
          rack: olt.rack || 1,
          position: olt.position || 1,
          latitude: olt.latitude || 0,
          longitude: olt.longitude || 0,
          notes: olt.locationNotes || ''
        },
        capabilities,
        createdAt: olt.createdAt.toISOString(),
        updatedAt: olt.updatedAt.toISOString(),
        lastBackup: olt.lastBackup ? olt.lastBackup.toISOString() : undefined,
        backupSchedule: olt.backupSchedule || 'none',
        autoProvisioning: olt.autoProvisioning || false,
        redundancy: olt.redundancy || false,
        powerSupply: olt.powerSupply || 1,
        cooling: olt.cooling || 'active',
        notes: olt.notes || '',
        splitters: olt.splitters,
        customers: formattedCustomers
      }
    });
  } catch (err) {
    console.error("getOltById error:", err);
    return next(err);
  }
}

/**
 * Create OLT
 */
async function createOlt(req, res, next) {
  try {
    const {
      name,
      ipAddress,
      model,
      vendor = "Huawei",
      serialNumber,
      firmwareVersion,
      status = "online",
      sshConfig = {},
      telnetConfig = {},
      management = {},
      location = {},
      serviceBoards = [],
      capabilities = [],
      autoProvisioning = false,
      redundancy = false,
      powerSupply = 1,
      cooling = "active",
      backupSchedule = "none",
      notes,
      defaultTransport = "ssh",
      branchId
    } = req.body;

    if (!name || !ipAddress || !model) {
      return res.status(400).json({
        error: "Missing required fields: name, ipAddress, model"
      });
    }

    const ipRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
    if (!ipRegex.test(ipAddress)) {
      return res.status(400).json({ error: "Invalid IP address format" });
    }

    const existingOlt = await req.prisma.oLT.findFirst({
      where: {
        ipAddress,
        ispId: req.ispId
      }
    });

    if (existingOlt && !existingOlt.isDeleted) {
      return res.status(409).json({ error: "OLT with this IP address already exists" });
    }

    const totalPorts = serviceBoards.reduce((sum, board) => sum + (board.portCount || 0), 0);
    const usedPorts = serviceBoards.reduce((sum, board) => sum + (board.usedPorts || 0), 0);
    const availablePorts = totalPorts - usedPorts;
    
    const roleName = (req.user?.role || '').toLowerCase();
    const isGlobalAdmin = roleName === 'administrator' || 
                          roleName === 'admin' || 
                          roleName === 'isp_admin' || 
                          roleName === 'super admin' || 
                          roleName.startsWith('global ');
    
    const finalBranchId = isGlobalAdmin 
      ? (branchId ? Number(branchId) : null) 
      : (req.user?.branchId || null);

    const oltDataPayload = {
      name,
      ipAddress,
      model,
      vendor,
      serialNumber: serialNumber || null,
      firmwareVersion: firmwareVersion || null,
      status,
      totalPorts,
      usedPorts,
      availablePorts,
      sshHost: sshConfig.host || ipAddress,
      sshPort: sshConfig.port || 22,
      sshUsername: sshConfig.username || 'admin',
      sshPassword: sshConfig.password || '',
      sshEnablePassword: sshConfig.enablePassword || '',
      sshKey: sshConfig.sshKey || '',
      telnetEnabled: telnetConfig.enabled || false,
      telnetPort: telnetConfig.port || 23,
      snmpEnabled: management.snmpEnabled ?? true,
      snmpCommunity: management.snmpCommunity || 'public',
      snmpVersion: management.snmpVersion || 'v2c',
      webInterface: management.webInterface ?? true,
      webPort: management.webPort || 80,
      webSSL: management.webSSL || false,
      apiEnabled: management.apiEnabled || false,
      apiPort: management.apiPort || 8080,
      region: location.region || '',
      site: location.site || '',
      rack: location.rack || 1,
      position: location.position || 1,
      latitude: location.latitude || 0,
      longitude: location.longitude || 0,
      locationNotes: location.notes || '',
      capabilities: JSON.stringify(capabilities || []),
      autoProvisioning,
      redundancy,
      powerSupply,
      cooling,
      backupSchedule,
      notes: notes || '',
      defaultTransport,
      ispId: req.ispId,
      branchId: finalBranchId,
      isDeleted: false,
      updatedAt: new Date(),
      serviceBoards: serviceBoards.length > 0 ? {
        create: serviceBoards.map(board => ({
          slot: board.slot,
          type: board.type || 'GPON',
          portCount: board.portCount || 16,
          usedPorts: board.usedPorts || 0,
          availablePorts: (board.portCount || 16) - (board.usedPorts || 0),
          status: board.status || 'active',
          temperature: board.temperature || null,
          powerConsumption: board.powerConsumption || null,
          firmwareVersion: board.firmwareVersion || null,
          serialNumber: board.serialNumber || null
        }))
      } : undefined
    };

    // If a soft-deleted OLT with the same IP exists for this ISP, restore & overwrite it instead of hitting OLT_ispId_ipAddress_key
    const result = existingOlt && existingOlt.isDeleted
      ? await req.prisma.$transaction(async (tx) => {
          await tx.serviceBoard.deleteMany({ where: { oltId: existingOlt.id } });
          return tx.oLT.update({
            where: { id: existingOlt.id },
            data: oltDataPayload,
            include: { serviceBoards: true }
          });
        })
      : await req.prisma.oLT.create({
          data: oltDataPayload,
          include: {
            serviceBoards: true
          }
        });

    return res.status(201).json({
      success: true,
      message: "OLT created successfully",
      data: {
        id: result.id.toString(),
        name: result.name,
        ipAddress: result.ipAddress,
        model: result.model,
        vendor: result.vendor,
        serialNumber: result.serialNumber || '',
        firmwareVersion: result.firmwareVersion || '',
        status: result.status,
        lastSeen: result.lastSeen?.toISOString() || new Date().toISOString(),
        totalPorts: result.totalPorts,
        usedPorts: result.usedPorts,
        availablePorts: result.availablePorts,
        defaultTransport: result.defaultTransport || 'ssh',
        serviceBoards: result.serviceBoards.map(board => ({
          id: board.id.toString(),
          slot: board.slot,
          type: board.type,
          portCount: board.portCount,
          usedPorts: board.usedPorts,
          availablePorts: board.availablePorts,
          status: board.status
        })),
        createdAt: result.createdAt.toISOString(),
        updatedAt: result.updatedAt.toISOString()
      }
    });
  } catch (err) {
    console.error("createOlt error:", err);
    return next(err);
  }
}

/**
 * Update OLT
 */
async function updateOlt(req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid OLT ID" });

    const branchFilter = await getBranchFilter(req);
    const existing = await req.prisma.oLT.findFirst({
      where: {
        id,
        isDeleted: false,
        ispId: req.ispId,
        ...branchFilter
      }
    });

    if (!existing) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const {
      name,
      ipAddress,
      model,
      vendor,
      serialNumber,
      firmwareVersion,
      status,
      sshConfig = {},
      telnetConfig = {},
      management = {},
      location = {},
      serviceBoards,
      capabilities,
      autoProvisioning,
      redundancy,
      powerSupply,
      cooling,
      backupSchedule,
      notes,
      defaultTransport,
      branchId
    } = req.body;

    if (ipAddress && ipAddress !== existing.ipAddress) {
      const ipRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
      if (!ipRegex.test(ipAddress)) {
        return res.status(400).json({ error: "Invalid IP address format" });
      }

      const duplicate = await req.prisma.oLT.findFirst({
        where: {
          ipAddress,
          ispId: req.ispId,
          isDeleted: false,
          NOT: { id }
        }
      });
      if (duplicate) {
        return res.status(409).json({ error: "Another OLT with this IP address already exists" });
      }
    }

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (ipAddress !== undefined) updateData.ipAddress = ipAddress;
    if (model !== undefined) updateData.model = model;
    if (vendor !== undefined) updateData.vendor = vendor;
    if (serialNumber !== undefined) updateData.serialNumber = serialNumber;
    if (firmwareVersion !== undefined) updateData.firmwareVersion = firmwareVersion;
    if (status !== undefined) updateData.status = status;
    if (defaultTransport !== undefined) updateData.defaultTransport = defaultTransport;
    if (notes !== undefined) updateData.notes = notes;
    if (backupSchedule !== undefined) updateData.backupSchedule = backupSchedule;
    if (autoProvisioning !== undefined) updateData.autoProvisioning = autoProvisioning;
    if (redundancy !== undefined) updateData.redundancy = redundancy;
    if (powerSupply !== undefined) updateData.powerSupply = powerSupply;
    if (cooling !== undefined) updateData.cooling = cooling;

    if (sshConfig) {
      if (sshConfig.host !== undefined) updateData.sshHost = sshConfig.host;
      if (sshConfig.port !== undefined) updateData.sshPort = sshConfig.port;
      if (sshConfig.username !== undefined) updateData.sshUsername = sshConfig.username;
      if (sshConfig.password !== undefined) updateData.sshPassword = sshConfig.password;
      if (sshConfig.enablePassword !== undefined) updateData.sshEnablePassword = sshConfig.enablePassword;
      if (sshConfig.sshKey !== undefined) updateData.sshKey = sshConfig.sshKey;
    }

    if (telnetConfig) {
      if (telnetConfig.enabled !== undefined) updateData.telnetEnabled = telnetConfig.enabled;
      if (telnetConfig.port !== undefined) updateData.telnetPort = telnetConfig.port;
    }

    if (management) {
      if (management.snmpEnabled !== undefined) updateData.snmpEnabled = management.snmpEnabled;
      if (management.snmpCommunity !== undefined) updateData.snmpCommunity = management.snmpCommunity;
      if (management.snmpVersion !== undefined) updateData.snmpVersion = management.snmpVersion;
      if (management.webInterface !== undefined) updateData.webInterface = management.webInterface;
      if (management.webPort !== undefined) updateData.webPort = management.webPort;
      if (management.webSSL !== undefined) updateData.webSSL = management.webSSL;
      if (management.apiEnabled !== undefined) updateData.apiEnabled = management.apiEnabled;
      if (management.apiPort !== undefined) updateData.apiPort = management.apiPort;
    }

    if (location) {
      if (location.region !== undefined) updateData.region = location.region;
      if (location.site !== undefined) updateData.site = location.site;
      if (location.rack !== undefined) updateData.rack = location.rack;
      if (location.position !== undefined) updateData.position = location.position;
      if (location.latitude !== undefined) updateData.latitude = location.latitude;
      if (location.longitude !== undefined) updateData.longitude = location.longitude;
      if (location.notes !== undefined) updateData.locationNotes = location.notes;
    }

    if (capabilities !== undefined) {
      updateData.capabilities = JSON.stringify(capabilities);
    }

    if (branchId !== undefined) {
      const roleName = (req.user?.role || '').toLowerCase();
      const isGlobalAdmin = roleName === 'administrator' || 
                            roleName === 'admin' || 
                            roleName === 'isp_admin' || 
                            roleName === 'super admin' || 
                            roleName.startsWith('global ');
      updateData.branchId = isGlobalAdmin ? (branchId ? Number(branchId) : null) : (req.user?.branchId || null);
    }

    if (Array.isArray(serviceBoards)) {
      const totalPorts = serviceBoards.reduce((sum, board) => sum + (board.portCount || 0), 0);
      const usedPorts = serviceBoards.reduce((sum, board) => sum + (board.usedPorts || 0), 0);
      updateData.totalPorts = totalPorts;
      updateData.usedPorts = usedPorts;
      updateData.availablePorts = totalPorts - usedPorts;
    }

    const result = await req.prisma.$transaction(async (prisma) => {
      if (Array.isArray(serviceBoards)) {
        await prisma.serviceBoard.deleteMany({ where: { oltId: id } });
        if (serviceBoards.length > 0) {
          await prisma.serviceBoard.createMany({
            data: serviceBoards.map(board => ({
              oltId: id,
              slot: board.slot,
              type: board.type || 'GPON',
              portCount: board.portCount || 16,
              usedPorts: board.usedPorts || 0,
              availablePorts: (board.portCount || 16) - (board.usedPorts || 0),
              status: board.status || 'active',
              temperature: board.temperature || null,
              powerConsumption: board.powerConsumption || null,
              firmwareVersion: board.firmwareVersion || null,
              serialNumber: board.serialNumber || null
            }))
          });
        }
      }

      return await prisma.oLT.update({
        where: { id },
        data: updateData,
        include: { serviceBoards: true }
      });
    });

    return res.json({
      success: true,
      message: "OLT updated successfully",
      data: {
        id: result.id.toString(),
        name: result.name,
        ipAddress: result.ipAddress,
        model: result.model,
        vendor: result.vendor,
        serialNumber: result.serialNumber || '',
        firmwareVersion: result.firmwareVersion || '',
        status: result.status,
        lastSeen: result.lastSeen?.toISOString() || new Date().toISOString(),
        totalPorts: result.totalPorts,
        usedPorts: result.usedPorts,
        availablePorts: result.availablePorts,
        defaultTransport: result.defaultTransport || 'ssh',
        serviceBoards: result.serviceBoards.map(board => ({
          id: board.id.toString(),
          slot: board.slot,
          type: board.type,
          portCount: board.portCount,
          usedPorts: board.usedPorts,
          availablePorts: board.availablePorts,
          status: board.status
        })),
        createdAt: result.createdAt.toISOString(),
        updatedAt: result.updatedAt.toISOString()
      }
    });
  } catch (err) {
    console.error("updateOlt error:", err);
    return next(err);
  }
}

/**
 * Delete OLT (soft delete)
 */
async function deleteOlt(req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid OLT ID" });

    const branchFilter = await getBranchFilter(req);
    const existing = await req.prisma.oLT.findFirst({
      where: {
        id,
        isDeleted: false,
        ispId: req.ispId,
        ...branchFilter
      },
      include: {
        _count: {
          select: {
            customers: {
              where: { isDeleted: false, status: 'active' }
            },
            splitters: {
              where: { isDeleted: false }
            },
            serviceBoards: true
          }
        }
      }
    });

    if (!existing) {
      return res.status(404).json({ error: "OLT not found" });
    }

    if (existing._count.customers > 0) {
      return res.status(400).json({
        error: "Cannot delete OLT with active customers. Reassign customers first."
      });
    }

    if (existing._count.splitters > 0) {
      return res.status(400).json({
        error: "Cannot delete OLT with assigned splitters. Reassign splitters first."
      });
    }

    await req.prisma.$transaction(async (prisma) => {
      await prisma.serviceBoard.deleteMany({
        where: { oltId: id }
      });

      await prisma.oLT.update({
        where: { id },
        data: {
          isDeleted: true,
          updatedAt: new Date()
        }
      });
    });

    return res.json({
      success: true,
      message: "OLT deleted successfully"
    });
  } catch (err) {
    console.error("deleteOlt error:", err);
    return next(err);
  }
}

/**
 * Get OLT statistics
 */
async function getOltStats(req, res, next) {
  try {
    const ispId = req.ispId;

    const branchFilter = await getBranchFilter(req);
    const whereBase = { ispId, isDeleted: false, ...branchFilter };

    const [
      total,
      online,
      offline,
      maintenance,
      oltsWithCustomers
    ] = await Promise.all([
      req.prisma.oLT.count({ where: whereBase }),
      req.prisma.oLT.count({ where: { ...whereBase, status: 'online' } }),
      req.prisma.oLT.count({ where: { ...whereBase, status: 'offline' } }),
      req.prisma.oLT.count({ where: { ...whereBase, status: 'maintenance' } }),
      req.prisma.oLT.count({
        where: {
          ...whereBase,
          customers: {
            some: { isDeleted: false, status: 'active' }
          }
        }
      })
    ]);

    // ---- FETCH DATA REQUIRED FOR REAL PORT STATS
    const olts = await req.prisma.oLT.findMany({
      where: whereBase,
      include: {
        serviceBoards: {
          select: {
            slot: true,
            portCount: true
          }
        },
        onts: {
          where: { isDeleted: false },
          select: {
            servicePort: true
          }
        }
      }
    });

    let totalPorts = 0;
    const usedPhysicalPorts = new Set();

    olts.forEach(olt => {
      // Sum total capacity
      olt.serviceBoards.forEach(board => {
        totalPorts += board.portCount;
      });

      // Collect used physical ports
      olt.onts.forEach(ont => {
        const p = parseServicePort(ont.servicePort);
        if (!p) return;

        // key = oltId/slot/port (oltId added for safety)
        usedPhysicalPorts.add(`${olt.id}/${p.slot}/${p.port}`);
      });
    });

    const usedPorts = usedPhysicalPorts.size;
    const availablePorts = totalPorts - usedPorts;
    const usagePercentage =
      totalPorts > 0 ? Math.round((usedPorts / totalPorts) * 10000) / 100 : 0;

    // ---- VENDOR DISTRIBUTION
    const vendorStats = await req.prisma.oLT.groupBy({
      by: ['vendor'],
      where: { ispId, isDeleted: false },
      _count: { id: true }
    });

    return res.json({
      success: true,
      data: {
        total,
        active: online,
        inactive: offline + maintenance,
        oltsWithCustomers,
        portStatistics: {
          total: totalPorts,
          used: usedPorts,
          available: availablePorts,
          usagePercentage
        },
        vendorDistribution: vendorStats.map(v => ({
          vendor: v.vendor,
          count: v._count.id
        }))
      }
    });

  } catch (err) {
    console.error('getOltStats error:', err);
    next(err);
  }
}


/**
 * Get OLT ports status
 */
async function getOltPortsStatus(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      },
      include: {
        serviceBoards: {
          orderBy: { slot: 'asc' },
          select: {
            slot: true,
            type: true,
            portCount: true,
            usedPorts: true,
            availablePorts: true,
            status: true
          }
        },
        customers: {
          where: { isDeleted: false },
          select: {
            id: true,
            customerUniqueId: true,
            firstName: true,
            lastName: true,
            oltPort: true,
            status: true,
            createdAt: true
          }
        },
        splitters: {
          where: { isDeleted: false },
          select: {
            id: true,
            name: true,
            splitterId: true,
            oltPort: true,
            splitRatio: true,
            createdAt: true
          }
        }
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Create detailed port status array
    const portStatus = [];
    const usedPorts = new Map();

    // Mark used ports from customers
    olt.customers.forEach(customer => {
      if (customer.oltPort) {
        const portNum = parseInt(customer.oltPort);
        if (!isNaN(portNum) && portNum <= olt.totalPorts) {
          usedPorts.set(portNum, {
            type: 'customer',
            data: customer
          });
        }
      }
    });

    // Mark used ports from splitters
    olt.splitters.forEach(splitter => {
      if (splitter.oltPort) {
        const portNum = parseInt(splitter.oltPort);
        if (!isNaN(portNum) && portNum <= olt.totalPorts) {
          usedPorts.set(portNum, {
            type: 'splitter',
            data: splitter
          });
        }
      }
    });

    // Calculate per-board port status
    const boardPortStatus = olt.serviceBoards.map(board => {
      const boardPorts = [];
      for (let i = 1; i <= board.portCount; i++) {
        const globalPortNum = board.portCount * (board.slot - 1) + i;
        const usedPort = usedPorts.get(globalPortNum);

        boardPorts.push({
          port: i,
          globalPort: globalPortNum,
          type: usedPort ? usedPort.type : 'available',
          status: usedPort ? 'occupied' : 'available',
          customer: usedPort?.type === 'customer' ? usedPort.data : null,
          splitter: usedPort?.type === 'splitter' ? usedPort.data : null
        });
      }

      return {
        board: {
          slot: board.slot,
          type: board.type,
          status: board.status
        },
        ports: boardPorts
      };
    });

    // Fill in global port status
    for (let i = 1; i <= olt.totalPorts; i++) {
      const usedPort = usedPorts.get(i);

      portStatus[i - 1] = {
        port: i,
        type: usedPort ? usedPort.type : 'available',
        status: usedPort ? 'occupied' : 'available',
        customer: usedPort?.type === 'customer' ? usedPort.data : null,
        splitter: usedPort?.type === 'splitter' ? usedPort.data : null
      };
    }

    return res.json({
      success: true,
      data: {
        olt: {
          id: olt.id.toString(),
          name: olt.name,
          totalPorts: olt.totalPorts,
          usedPorts: olt.usedPorts,
          availablePorts: olt.availablePorts,
          usagePercentage: olt.totalPorts > 0 ? Math.round((olt.usedPorts / olt.totalPorts) * 10000) / 100 : 0
        },
        serviceBoards: olt.serviceBoards,
        boardPortStatus,
        portStatus: portStatus.filter(Boolean),
        usedPorts: Array.from(usedPorts.keys()).sort((a, b) => a - b)
      }
    });
  } catch (err) {
    console.error("getOltPortsStatus error:", err);
    return next(err);
  }
}

/**
 * Update OLT status
 */
async function updateOltStatus(req, res, next) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid OLT ID" });

    const { status } = req.body;

    if (!status || !['online', 'offline', 'maintenance'].includes(status)) {
      return res.status(400).json({
        error: "Invalid status. Must be 'online', 'offline', or 'maintenance'"
      });
    }

    const existing = await req.prisma.oLT.findFirst({
      where: {
        id,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!existing) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const updated = await req.prisma.oLT.update({
      where: { id },
      data: {
        status,
        lastSeen: new Date()
      }
    });

    return res.json({
      success: true,
      message: `OLT status updated to ${status}`,
      data: {
        id: updated.id.toString(),
        name: updated.name,
        status: updated.status,
        lastSeen: updated.lastSeen
      }
    });
  } catch (err) {
    console.error("updateOltStatus error:", err);
    return next(err);
  }
}

/**
 * Get OLT vendors list
 */
async function getVendors(req, res, next) {
  try {
    const vendors = await req.prisma.oLT.groupBy({
      by: ['vendor'],
      where: {
        ispId: req.ispId,
        isDeleted: false
      },
      _count: {
        id: true
      },
      orderBy: {
        vendor: 'asc'
      }
    });

    return res.json({
      success: true,
      data: vendors.map(v => ({
        value: v.vendor,
        label: v.vendor,
        count: v._count.id
      }))
    });
  } catch (err) {
    console.error("getVendors error:", err);
    return next(err);
  }
}

/**
 * Get OLT models by vendor
 */
async function getModelsByVendor(req, res, next) {
  try {
    const { vendor } = req.params;

    const models = await req.prisma.oLT.groupBy({
      by: ['model'],
      where: {
        ispId: req.ispId,
        vendor,
        isDeleted: false
      },
      _count: {
        id: true
      },
      orderBy: {
        model: 'asc'
      }
    });

    return res.json({
      success: true,
      data: models.map(m => ({
        value: m.model,
        label: m.model,
        count: m._count.id
      }))
    });
  } catch (err) {
    console.error("getModelsByVendor error:", err);
    return next(err);
  }
}

/**
 * Get ONTs for OLT (from database)
 */
// Update getOntsForOlt function in olt.controller.js
async function getOntsForOlt(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    // Get pagination parameters
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    // Get filters
    const status = req.query.status;
    const search = req.query.search;

    const where = {
      oltId: oltId,
      isDeleted: false
    };

    // Apply status filter
    if (status && status !== 'all') {
      where.status = status;
    }

    // Apply search filter
    if (search) {
      where.OR = [
        { serialNumber: { contains: search } },
        { description: { contains: search } },
        { servicePort: { contains: search } },
        { ontId: { contains: search } }
      ];
    }

    // Get total count
    const total = await req.prisma.oNT.count({ where });

    // Get paginated ONTs
    const onts = await req.prisma.oNT.findMany({
      where,
      include: {
        ontDetails: true,
        olt: {
          select: {
            id: true,
            name: true,
            ipAddress: true
          }
        },
        isp: {
          select: {
            id: true,
            companyName: true
          }
        }
      },
      orderBy: {
        ontId: 'asc'
      },
      skip,
      take: limit
    });

    // Format response
    const response = onts.map(ont => ({
      ...ont,
      id: ont.id.toString(),
      lastOnline: ont.lastOnline?.toISOString(),
      lastSync: ont.lastSync?.toISOString(),
      createdAt: ont.createdAt?.toISOString(),
      updatedAt: ont.updatedAt?.toISOString(),
      ontDetails: ont.ontDetails ? {
        ...ont.ontDetails,
        id: ont.ontDetails.id.toString(),
        lastSync: ont.ontDetails.lastSync?.toISOString(),
        createdAt: ont.ontDetails.createdAt?.toISOString(),
        updatedAt: ont.ontDetails.updatedAt?.toISOString(),
        tconts: ont.ontDetails.tconts,
        gems: ont.ontDetails.gems,
        vlanTranslations: ont.ontDetails.vlanTranslations,
        servicePorts: ont.ontDetails.servicePorts,
        opticalDiagnostics: ont.ontDetails.opticalDiagnostics
      } : null
    }));

    return res.json({
      success: true,
      data: response,
      count: response.length,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      oltId: oltId
    });

  } catch (err) {
    console.error("getOntsForOlt error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to get ONTs for OLT"
    });
  }
}

/**
 * Sync ONTs from OLT via Driver
 */
async function syncOntsFromOlt(req, res, next) {
  console.log("Starting ONT sync process...");
  let driver;

  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) {
      return res.status(400).json({ error: "Invalid OLT ID" });
    }

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      },
      include: {
        serviceBoards: true
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const requestedProtocol = String(req.body?.protocol || req.query?.protocol || '').toLowerCase();
    const snmpEnabled = Boolean(olt.snmpConfig && typeof olt.snmpConfig === 'object' && olt.snmpConfig.enabled);
    if (
      requestedProtocol === 'snmp' ||
      (requestedProtocol !== 'ssh' &&
        requestedProtocol !== 'telnet' &&
        (String(olt.defaultTransport || '').toLowerCase() === 'snmp' || snmpEnabled))
    ) {
      console.log(`[OLT SYNC] Using SNMP as default sync transport for ${olt.name}`);
      return syncOntsViaSnmp(req, res, next);
    }

    console.log(`Starting ONT sync for OLT ID: ${oltId}, Name: ${olt?.name}`);

    driver = getDriver(olt);
    console.log(`Connecting to OLT ${olt.name} at ${olt.ipAddress} using ${driver.constructor.name}`);
    await driver.connect();

    const serviceBoards = olt.serviceBoards || [];
    const allOnts = [];

    console.log(`Found ${serviceBoards.length} service boards`);

    for (const board of serviceBoards) {
      const frame = 0;
      const slot = board.slot;

      console.log(`Processing board slot ${slot} of type ${board.type}`);

      try {
        const ontData = await driver.getOntInfoWithOptical(frame, slot, null);

        if (ontData && Array.isArray(ontData)) {
          console.log(`Found ${ontData.length} ONTs on board ${slot}`);
          allOnts.push(...ontData);
        }
      } catch (boardError) {
        console.error(`Error getting ONTs for board ${board.slot}:`, boardError);
      }
    }

    if (driver && driver.ssh) {
      try {
        driver.ssh.close();
      } catch (e) { }
    }

    if (allOnts.length === 0) {
      return res.json({
        success: true,
        message: "No ONTs found on any board",
        data: []
      });
    }

    console.log(`Total ONTs found: ${allOnts.length}`);

    const parsePower = (powerValue) => {
      if (powerValue === null || powerValue === undefined) return null;
      if (typeof powerValue === 'number') return powerValue;
      if (typeof powerValue === 'string') {
        if (
          powerValue === 'offline/NA' ||
          powerValue === 'N/A' ||
          powerValue.includes('offline')
        ) {
          return null;
        }
        const match = powerValue.match(/(-?\d+\.?\d*)/);
        return match ? parseFloat(match[1]) : null;
      }
      return null;
    };

    const parseTemperature = (tempValue) => {
      if (tempValue === null || tempValue === undefined) return null;
      if (typeof tempValue === 'number') return tempValue;
      if (typeof tempValue === 'string') {
        if (
          tempValue === 'offline/NA' ||
          tempValue === 'N/A' ||
          tempValue.includes('offline')
        ) {
          return null;
        }
        const match = tempValue.match(/(-?\d+\.?\d*)/);
        return match ? parseFloat(match[1]) : null;
      }
      return null;
    };

    const parseDistance = (distValue) => {
      if (distValue === null || distValue === undefined) return null;
      if (typeof distValue === 'number') return distValue;
      if (typeof distValue === 'string') {
        if (distValue === 'offline/NA' || distValue === 'N/A') return null;
        const match = distValue.match(/(\d+)/);
        return match ? parseInt(match[1], 10) : null;
      }
      return null;
    };

    const result = await req.prisma.$transaction(async (prisma) => {
      const updatedOnts = [];
      const updatedOntDetails = [];

      const serials = allOnts.map(o => o.sn).filter(Boolean);
      const servicePorts = allOnts.map(o => o.fsp).filter(Boolean);
      const ontIds = allOnts.map(o => String(o.ont_id)).filter(Boolean);

      const existingOnts = await prisma.oNT.findMany({
        where: {
          oltId,
          OR: [
            {
              serialNumber: {
                in: serials.length ? serials : ['__NONE__']
              }
            },
            {
              servicePort: {
                in: servicePorts.length ? servicePorts : ['__NONE__']
              }
            },
            {
              ontId: {
                in: ontIds.length ? ontIds : ['__NONE__']
              }
            }
          ]
        }
      });

      const existingDetails = await prisma.oNTDetails.findMany({
        where: {
          OR: [
            {
              serialNumber: {
                in: serials.length ? serials : ['__NONE__']
              }
            },
            {
              ontIdRef: {
                in: existingOnts.map(o => o.id).filter(Boolean)
              }
            }
          ]
        }
      });

      const existingOntBySerial = new Map();
      const existingOntByOntIdAndPort = new Map();

      for (const ont of existingOnts) {
        if (ont.serialNumber) {
          existingOntBySerial.set(ont.serialNumber, ont);
        }
        existingOntByOntIdAndPort.set(`${ont.ontId}-${ont.servicePort}`, ont);
      }

      const existingDetailsBySerial = new Map();
      const existingDetailsByRef = new Map();

      for (const detail of existingDetails) {
        if (detail.serialNumber) {
          existingDetailsBySerial.set(detail.serialNumber, detail);
        }
        if (detail.ontIdRef) {
          existingDetailsByRef.set(detail.ontIdRef, detail);
        }
      }

      for (const ontData of allOnts) {
        if (ontData.ont_id === undefined || ontData.ont_id === null || !ontData.fsp) {
          console.warn('Skipping invalid ONT data:', ontData);
          continue;
        }

        const diagnostics = ontData.diagnostics || ontData.optical_diagnostics || {};
        const isOnline =
          ontData.run_state === 'online' ||
          ontData.run_state === 'online normal' ||
          ontData.status === 'online' ||
          ontData.status === 'auto-configured';

        const uptimeValue =
          ontData.online_duration ||
          ontData.alive_time ||
          "0";

        const ontRecord = {
          ontId: String(ontData.ont_id),
          serialNumber: ontData.sn || ontData.serialNumber || '',
          vendor: ontData.vendor_id || olt.vendor || 'Unknown',
          model: ontData.model_id || ontData.model || 'Unknown',
          status: isOnline ? 'online' : 'offline',
          distance: parseDistance(ontData.distance || diagnostics.distance),
          rxPower: parsePower(ontData.rx_power || diagnostics.rx_power),
          txPower: parsePower(ontData.tx_power || diagnostics.tx_power),
          temperature: parseTemperature(ontData.temperature || diagnostics.temperature),
          uptime: String(uptimeValue || "0"),
          lastOnline: isOnline ? new Date() : null,
          serviceState: ontData.control_flag || 'active',
          servicePort: ontData.fsp,
          vlan: ontData.vlan || null,
          macAddress: ontData.mac_address || ontData.macAddress || '',
          ipAddress: ontData.ipAddress || null,
          description: ontData.description || '',
          capabilities: JSON.stringify(ontData.capabilities || []),
          rawData: ontData,
          oltId,
          ispId: req.ispId,
          branchId: olt.branchId || null,
          lastSync: new Date(),
          isDeleted: false
        };

        const pairKey = `${ontRecord.ontId}-${ontRecord.servicePort}`;

        const existingByPair = existingOntByOntIdAndPort.get(pairKey) || null;
        const existingBySerial = ontRecord.serialNumber
          ? (existingOntBySerial.get(ontRecord.serialNumber) || null)
          : null;

        let ontIdRef;

        if (existingByPair && existingBySerial && existingByPair.id === existingBySerial.id) {
          const updated = await prisma.oNT.update({
            where: { id: existingByPair.id },
            data: ontRecord
          });

          updatedOnts.push(updated);
          ontIdRef = updated.id;

          if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
          existingOntByOntIdAndPort.set(pairKey, updated);
        } else if (existingByPair && !existingBySerial) {
          const updated = await prisma.oNT.update({
            where: { id: existingByPair.id },
            data: ontRecord
          });

          updatedOnts.push(updated);
          ontIdRef = updated.id;

          if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
          existingOntByOntIdAndPort.set(pairKey, updated);
        } else if (!existingByPair && existingBySerial) {
          const currentPairKeyOfSerialRow = `${existingBySerial.ontId}-${existingBySerial.servicePort}`;

          if (currentPairKeyOfSerialRow !== pairKey) {
            const conflictingPairRow = existingOntByOntIdAndPort.get(pairKey);

            if (conflictingPairRow && conflictingPairRow.id !== existingBySerial.id) {
              await prisma.oNT.update({
                where: { id: existingBySerial.id },
                data: {
                  isDeleted: true,
                  updatedAt: new Date()
                }
              }).catch(err => {
                console.error('Failed to soft delete duplicate serial row:', err.message);
              });

              const updated = await prisma.oNT.update({
                where: { id: conflictingPairRow.id },
                data: ontRecord
              });

              updatedOnts.push(updated);
              ontIdRef = updated.id;

              if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
              existingOntByOntIdAndPort.set(pairKey, updated);
            } else {
              const updated = await prisma.oNT.update({
                where: { id: existingBySerial.id },
                data: ontRecord
              });

              updatedOnts.push(updated);
              ontIdRef = updated.id;

              if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
              existingOntByOntIdAndPort.delete(currentPairKeyOfSerialRow);
              existingOntByOntIdAndPort.set(pairKey, updated);
            }
          } else {
            const updated = await prisma.oNT.update({
              where: { id: existingBySerial.id },
              data: ontRecord
            });

            updatedOnts.push(updated);
            ontIdRef = updated.id;

            if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
            existingOntByOntIdAndPort.set(pairKey, updated);
          }
        } else if (existingByPair && existingBySerial && existingByPair.id !== existingBySerial.id) {
          await prisma.oNT.update({
            where: { id: existingBySerial.id },
            data: {
              isDeleted: true,
              updatedAt: new Date()
            }
          }).catch(err => {
            console.error('Failed to soft-delete duplicate ONT row:', err.message);
          });

          const updated = await prisma.oNT.update({
            where: { id: existingByPair.id },
            data: ontRecord
          });

          updatedOnts.push(updated);
          ontIdRef = updated.id;

          if (updated.serialNumber) existingOntBySerial.set(updated.serialNumber, updated);
          existingOntByOntIdAndPort.set(pairKey, updated);
        } else {
          const created = await prisma.oNT.create({
            data: ontRecord
          });

          updatedOnts.push(created);
          ontIdRef = created.id;

          if (created.serialNumber) existingOntBySerial.set(created.serialNumber, created);
          existingOntByOntIdAndPort.set(pairKey, created);
        }

        const ontDetailsRecord = {
          ontId: ontData.ont_id?.toString() || ontRecord.ontId,
          fsp: ontData.fsp || ontRecord.servicePort,
          serialNumber: ontData.sn || ontRecord.serialNumber,
          description: ontData.description || ontRecord.description,
          controlFlag: ontData.control_flag || ontRecord.serviceState,
          runState: ontData.run_state || (ontRecord.status === 'online' ? 'online' : 'offline'),
          configState: ontData.config_state || 'unknown',
          matchState: ontData.match_state || 'unknown',
          isolationState: ontData.isolation_state || null,
          distance: parseDistance(ontData.distance || diagnostics.distance),
          batteryState: ontData.battery_state || null,
          lastUpTime: ontData.last_up_time || ontData.last_reg_time || null,
          lastDownTime: ontData.last_down_time || ontData.last_dereg_time || null,
          lastDownCause: ontData.last_down_cause || ontData.last_dereg_reason || ontData.offline_reason || null,
          lastDyingGaspTime: ontData.last_dying_gasp_time || null,
          onlineDuration: ontData.online_duration || ontData.alive_time || null,
          systemUptime: ontData.system_uptime || ontData.alive_time || null,
          lineProfileId: ontData.line_profile_id || null,
          lineProfileName: ontData.line_profile_name || null,
          serviceProfileId: ontData.service_profile_id || null,
          serviceProfileName: ontData.service_profile_name || null,
          mappingMode: ontData.mapping_mode || null,
          qosMode: ontData.qos_mode || null,
          tr069: ontData.tr069 || null,
          protectSide: ontData.protect_side || null,
          tconts: ontData.tconts ? JSON.parse(JSON.stringify(ontData.tconts)) : null,
          gems: ontData.gems ? JSON.parse(JSON.stringify(ontData.gems)) : null,
          vlanTranslations: ontData.vlan_translations ? JSON.parse(JSON.stringify(ontData.vlan_translations)) : null,
          servicePorts: ontData.service_ports ? JSON.parse(JSON.stringify(ontData.service_ports)) : null,
          opticalDiagnostics: diagnostics ? JSON.parse(JSON.stringify(diagnostics)) : null,
          ontIdRef,
          lastSync: new Date()
        };

        const existingDetailByRef = ontIdRef ? (existingDetailsByRef.get(ontIdRef) || null) : null;
        const existingDetailBySerial = ontDetailsRecord.serialNumber
          ? (existingDetailsBySerial.get(ontDetailsRecord.serialNumber) || null)
          : null;

        let updatedDetails;

        const safeUpdateOrCreate = async (targetId, data) => {
          if (targetId) {
            try {
              return await prisma.oNTDetails.update({
                where: { id: targetId },
                data
              });
            } catch (err) {
              if (err.code !== 'P2025') throw err;
            }
          }
          return await prisma.oNTDetails.create({ data });
        };

        if (
          existingDetailByRef &&
          existingDetailBySerial &&
          existingDetailByRef.id !== existingDetailBySerial.id
        ) {
          try {
            await prisma.oNTDetails.delete({
              where: { id: existingDetailBySerial.id }
            });
          } catch (e) {
            console.warn("Could not delete duplicate ONTDetails row:", e.message);
          }
          if (ontDetailsRecord.serialNumber) {
            existingDetailsBySerial.delete(ontDetailsRecord.serialNumber);
          }

          updatedDetails = await safeUpdateOrCreate(existingDetailByRef.id, ontDetailsRecord);
        } else if (existingDetailByRef) {
          updatedDetails = await safeUpdateOrCreate(existingDetailByRef.id, ontDetailsRecord);
        } else if (existingDetailBySerial) {
          updatedDetails = await safeUpdateOrCreate(existingDetailBySerial.id, ontDetailsRecord);
        } else {
          updatedDetails = await prisma.oNTDetails.create({
            data: ontDetailsRecord
          });
        }

        updatedOntDetails.push(updatedDetails);

        if (updatedDetails.serialNumber) {
          existingDetailsBySerial.set(updatedDetails.serialNumber, updatedDetails);
        }
        if (updatedDetails.ontIdRef) {
          existingDetailsByRef.set(updatedDetails.ontIdRef, updatedDetails);
        }
      }

      await recalculateOltPortUsage(prisma, oltId);

      return {
        onts: updatedOnts,
        ontDetails: updatedOntDetails
      };
    });

    return res.json({
      success: true,
      message: `Synced ${result.onts.length} ONTs and ${result.ontDetails.length} ONT details from OLT`,
      data: {
        onts: result.onts.map(ont => ({
          id: ont.id.toString(),
          ontId: ont.ontId,
          serialNumber: ont.serialNumber,
          vendor: ont.vendor,
          model: ont.model,
          status: ont.status,
          distance: ont.distance,
          rxPower: ont.rxPower,
          txPower: ont.txPower,
          temperature: ont.temperature,
          uptime: ont.uptime,
          lastOnline: ont.lastOnline?.toISOString(),
          serviceState: ont.serviceState,
          servicePort: ont.servicePort,
          vlan: ont.vlan,
          macAddress: ont.macAddress,
          ipAddress: ont.ipAddress,
          description: ont.description,
          rawData: ont.rawData,
          lastSync: ont.lastSync?.toISOString(),
          hasDetails: result.ontDetails.some(detail => detail.serialNumber === ont.serialNumber)
        })),
        ontDetailsCount: result.ontDetails.length
      }
    });

  } catch (err) {
    console.error("syncOntsFromOlt error:", err);

    if (driver && driver.ssh) {
      try {
        driver.ssh.close();
      } catch (e) { }
    }

    return res.status(500).json({
      success: false,
      error: err.message || "Failed to sync ONTs from OLT"
    });
  }
}

async function syncOntsBasicFromOlt(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      },
      include: {
        serviceBoards: true
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const requestedProtocol = String(req.body?.protocol || req.query?.protocol || '').toLowerCase();
    const snmpEnabled = Boolean(olt.snmpConfig && typeof olt.snmpConfig === 'object' && olt.snmpConfig.enabled);
    if (
      requestedProtocol === 'snmp' ||
      (requestedProtocol !== 'ssh' &&
        requestedProtocol !== 'telnet' &&
        (String(olt.defaultTransport || '').toLowerCase() === 'snmp' || snmpEnabled))
    ) {
      console.log(`[OLT SYNC] Using SNMP as default sync transport for ${olt.name}`);
      return syncOntsViaSnmp(req, res, next);
    }

    let driver;
    try {
      // Get the appropriate driver
      driver = getDriver(olt);

      // Connect to the OLT
      await driver.connect();

      // Get service boards first to know which ports to check
      const serviceBoards = olt.serviceBoards;
      const allOnts = [];

      // For each service board, get ONTs
      for (const board of serviceBoards) {
        const frame = 0; // Huawei typically uses frame 0
        const slot = board.slot;

        try {
          console.log(`Getting ONTs for board: frame=${frame}, slot=${slot}`);

          // Get basic ONT info for all ONTs on this board
          const ontData = await driver.getOntInfoWithOptical(frame, slot, null);

          if (ontData && Array.isArray(ontData)) {
            console.log(`Found ${ontData.length} ONTs on board ${slot}`);
            allOnts.push(...ontData);
          }
        } catch (boardError) {
          console.error(`Error getting ONTs for board ${board.slot}:`, boardError);
          // Continue with other boards
        }

      }

      // Close driver connection
      if (driver && driver.ssh) {
        driver.ssh.close();
      }

      // If no ONTs found, return empty array
      if (allOnts.length === 0) {
        return res.json({
          success: true,
          message: "No ONTs found on any board",
          data: []
        });
      }

      console.log(`Total ONTs found: ${allOnts.length}`);

      // Update or create ONTs in database within a transaction
      const result = await req.prisma.$transaction(async (prisma) => {
        const updatedOnts = [];

        for (const ontData of allOnts) {
          // Skip invalid ONT data
          if (ontData.ont_id === undefined || ontData.ont_id === null || !ontData.fsp) {
            console.warn('Skipping invalid ONT data:', ontData);
            continue;
          }

          // Extract values safely
          const diagnostics = ontData.diagnostics || ontData.optical_diagnostics || {};

          // Parse power values from strings like "-18.57 dBm"
          const parsePower = (powerStr) => {
            if (!powerStr || powerStr === 'offline/NA' || powerStr === 'N/A' || powerStr.includes('offline')) {
              return null;
            }
            const match = powerStr.match(/(-?\d+\.?\d*)/);
            return match ? parseFloat(match[1]) : null;
          };

          // Parse temperature from strings like "41 C"
          const parseTemperature = (tempStr) => {
            if (!tempStr || tempStr === 'offline/NA' || tempStr === 'N/A' || tempStr.includes('offline')) {
              return null;
            }
            const match = tempStr.match(/(\d+\.?\d*)/);
            return match ? parseFloat(match[1]) : null;
          };

          // Parse distance from string or number
          const parseDistance = (distValue) => {
            if (!distValue) return null;
            if (typeof distValue === 'number') return distValue;
            if (typeof distValue === 'string') {
              if (distValue === 'offline/NA' || distValue === 'N/A') return null;
              const match = distValue.match(/(\d+)/);
              return match ? parseInt(match[1]) : null;
            }
            return null;
          };

          const isOnline = ontData.run_state === 'online';

          // Convert uptime to string - no detailed info, just use defaults
          let uptimeValue = "0";
          if (ontData.online_duration) {
            uptimeValue = String(ontData.online_duration);
          } else if (isOnline) {
            uptimeValue = "3600";
          } else {
            uptimeValue = "0";
          }

          // Get model and vendor - try to get from ontData if available, else use defaults
          const vendor = ontData.vendor_id || olt.vendor;
          const model = ontData.model_id || 'Unknown';

          const ontRecord = {
            ontId: ontData.ont_id.toString(),
            serialNumber: ontData.sn || ontData.serialNumber || '',
            vendor: vendor,
            model: model,
            status: isOnline ? 'online' : 'offline',
            distance: parseDistance(ontData.distance), // ontData may not have distance
            rxPower: parsePower(diagnostics.rx_power),
            txPower: parsePower(diagnostics.tx_power),
            temperature: parseTemperature(diagnostics.temperature),
            uptime: uptimeValue,
            lastOnline: isOnline ? new Date() : null,
            serviceState: ontData.control_flag || 'active',
            servicePort: ontData.fsp,
            vlan: ontData.vlan || null,
            macAddress: ontData.macAddress || '',
            ipAddress: ontData.ipAddress || null,
            description: ontData.description || '',
            capabilities: JSON.stringify(ontData.capabilities || []),
            rawData: ontData,
            oltId,
            ispId: req.ispId,
            lastSync: new Date(),
            isDeleted: false
          };
          // Try to find existing ONT by serial number first, then by ontId+fsp
          let existing = await prisma.oNT.findFirst({
            where: {
              oltId,
              OR: [
                { serialNumber: ontRecord.serialNumber },
                {
                  AND: [
                    { ontId: ontRecord.ontId },
                    { servicePort: ontRecord.servicePort }
                  ]
                }
              ]
            }
          });

          if (existing) {
            console.log(`Updating existing ONT: ${existing.id}`);
            const updated = await prisma.oNT.update({
              where: { id: existing.id },
              data: ontRecord
            });
            updatedOnts.push(updated);
          } else {
            console.log(`Creating new ONT: ${ontRecord.serialNumber}`);
            const created = await prisma.oNT.create({
              data: ontRecord
            });
            updatedOnts.push(created);
          }
        }

        // Recompute OLT physical PON port usage and subscriber counters cleanly
        const summary = await recalculateOltPortUsage(prisma, oltId);

        console.log(`Updated ${updatedOnts.length} ONTs, ${summary?.activeSubscribers ?? 0} active, usedPorts=${summary?.usedPorts ?? 0}`);
        return {
          onts: updatedOnts
        };
      });

      return res.json({
        success: true,
        message: `Synced ${result.onts.length} ONTs from OLT`,
        data: {
          onts: result.onts.map(ont => ({
            id: ont.id.toString(),
            ontId: ont.ontId,
            serialNumber: ont.serialNumber,
            vendor: ont.vendor,
            model: ont.model,
            status: ont.status,
            distance: ont.distance,
            rxPower: ont.rxPower,
            txPower: ont.txPower,
            temperature: ont.temperature,
            uptime: ont.uptime,
            lastOnline: ont.lastOnline?.toISOString(),
            serviceState: ont.serviceState,
            servicePort: ont.servicePort,
            vlan: ont.vlan,
            macAddress: ont.macAddress,
            ipAddress: ont.ipAddress,
            description: ont.description,
            rawData: ont.rawData,
            lastSync: ont.lastSync?.toISOString()
          }))
        }
      });

    } catch (driverError) {
      console.error('Driver error:', driverError);
      return res.status(500).json({
        success: false,
        error: `Failed to sync ONTs: ${driverError.message}`
      });
    } finally {
      if (driver && driver.ssh) {
        try {
          driver.ssh.close();
        } catch (e) {
          console.error('Error closing SSH:', e);
        }
      }
    }

  } catch (err) {
    console.error("syncOntsBasicFromOlt error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to sync ONTs from OLT"
    });
  }
}

/**
 * Sync ONT detailed info from OLT via Driver
 */
async function syncOntDetailsFromOlt(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const ontId = req.params.ontId;

    if (isNaN(oltId)) {
      return res.status(400).json({ error: "Invalid OLT ID" });
    }

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const existingOnt = await req.prisma.oNT.findFirst({
      where: {
        oltId,
        isDeleted: false,
        OR: [
          { ontId: ontId },
          { serialNumber: ontId }
        ]
      }
    });

    if (!existingOnt) {
      return res.status(404).json({
        error: "ONT not found in database. Please sync basic ONT info first."
      });
    }

    const requestedProtocol = String(req.body?.protocol || olt.defaultTransport || '').trim().toLowerCase();
    if (requestedProtocol === 'snmp') {
      const { fetchOntDetailsViaSnmp } = require("../services/snmpService");
      const snmpInfo = await fetchOntDetailsViaSnmp(olt, existingOnt.serialNumber, existingOnt.ontId);
      if (!snmpInfo) {
        return res.status(404).json({ error: `ONT ${existingOnt.serialNumber} was not found via SNMP` });
      }
      const now = new Date();
      const updatedOnt = await req.prisma.oNT.update({
        where: { id: existingOnt.id },
        data: {
          distance: snmpInfo.distance ?? existingOnt.distance,
          rxPower: snmpInfo.rxPower ?? existingOnt.rxPower,
          txPower: snmpInfo.txPower ?? existingOnt.txPower,
          temperature: snmpInfo.temperature ?? existingOnt.temperature,
          macAddress: snmpInfo.macAddress || existingOnt.macAddress,
          vendor: snmpInfo.vendor || existingOnt.vendor,
          description: snmpInfo.description || existingOnt.description,
          status: snmpInfo.status || existingOnt.status,
          serviceState: snmpInfo.controlFlag || existingOnt.serviceState,
          lastOnline: snmpInfo.status === 'online' ? now : existingOnt.lastOnline,
          lastSync: now
        }
      });

      const ontDetailsRecord = {
        ontId: String(snmpInfo.ontId || existingOnt.ontId),
        fsp: String(snmpInfo.servicePort || existingOnt.servicePort || '0/0/0'),
        serialNumber: String(snmpInfo.serialNumber || existingOnt.serialNumber),
        description: snmpInfo.description || existingOnt.description,
        controlFlag: snmpInfo.controlFlag || existingOnt.serviceState || 'active',
        runState: snmpInfo.status || existingOnt.status || 'offline',
        configState: 'normal',
        matchState: 'match',
        distance: snmpInfo.distance ?? existingOnt.distance,
        lastUpTime: snmpInfo.lastUpTime || null,
        lastDownTime: snmpInfo.lastDownTime || null,
        lastDownCause: snmpInfo.lastDownCause || null,
        lineProfileName: snmpInfo.lineProfileName || null,
        serviceProfileName: snmpInfo.serviceProfileName || null,
        opticalDiagnostics: snmpInfo.opticalDiagnostics ? JSON.parse(JSON.stringify(snmpInfo.opticalDiagnostics)) : null,
        ontIdRef: existingOnt.id,
        lastSync: now
      };

      const existingDetails = await req.prisma.oNTDetails.findFirst({
        where: {
          OR: [
            { ontIdRef: existingOnt.id },
            { serialNumber: ontDetailsRecord.serialNumber }
          ]
        }
      });

      const updatedDetails = existingDetails
        ? await req.prisma.oNTDetails.update({ where: { id: existingDetails.id }, data: ontDetailsRecord })
        : await req.prisma.oNTDetails.create({ data: ontDetailsRecord });

      return res.json({
        success: true,
        protocol: 'snmp',
        message: `Synced ONT ${existingOnt.serialNumber} details via SNMP`,
        data: { ont: updatedOnt, details: updatedDetails }
      });
    }

    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      console.log(`Fetching detailed info for ONT: ${existingOnt.serialNumber}`);
      const detailedInfo = await driver.getOntInfoBySN(existingOnt.serialNumber);

      if (!detailedInfo) {
        throw new Error("Failed to get detailed ONT information");
      }

      if (driver && driver.ssh) {
        driver.ssh.close();
      }

      console.log(`Got detailed info for ${existingOnt.serialNumber}`);

      const parsePower = (value) => {
        if (value === null || value === undefined) return null;
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
          if (
            value === 'offline/NA' ||
            value === 'N/A' ||
            value.toLowerCase().includes('offline')
          ) {
            return null;
          }
          const match = value.match(/(-?\d+\.?\d*)/);
          return match ? parseFloat(match[1]) : null;
        }
        return null;
      };

      const parseTemperature = (value) => {
        if (value === null || value === undefined) return null;
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
          if (
            value === 'offline/NA' ||
            value === 'N/A' ||
            value.toLowerCase().includes('offline')
          ) {
            return null;
          }
          const match = value.match(/(-?\d+\.?\d*)/);
          return match ? parseFloat(match[1]) : null;
        }
        return null;
      };

      const parseDistance = (value) => {
        if (value === null || value === undefined) return null;
        if (typeof value === 'number') return value;
        if (typeof value === 'string') {
          if (
            value === 'offline/NA' ||
            value === 'N/A' ||
            value.toLowerCase().includes('offline')
          ) {
            return null;
          }
          const match = value.match(/(\d+)/);
          return match ? parseInt(match[1], 10) : null;
        }
        return null;
      };

      const optical = detailedInfo.optical_diagnostics || {};

      const ontRecord = {
        distance: parseDistance(detailedInfo.distance),
        rxPower: parsePower(detailedInfo.rx_power ?? optical.rx_power),
        txPower: parsePower(detailedInfo.tx_power ?? optical.tx_power),
        temperature: parseTemperature(detailedInfo.temperature ?? optical.temperature),
        description: detailedInfo.description || existingOnt.description,
        serviceState: detailedInfo.control_flag || existingOnt.serviceState,
        lastSync: new Date()
      };

      const updatedOnt = await req.prisma.oNT.update({
        where: { id: existingOnt.id },
        data: ontRecord
      });

      const ontDetailsRecord = {
        ontId: detailedInfo.ont_id?.toString() || existingOnt.ontId,
        fsp: detailedInfo.fsp || existingOnt.servicePort,
        serialNumber: detailedInfo.sn || existingOnt.serialNumber,
        description: detailedInfo.description || existingOnt.description,
        controlFlag: detailedInfo.control_flag || existingOnt.serviceState,
        runState: detailedInfo.run_state || (existingOnt.status === 'online' ? 'online' : 'offline'),
        configState: detailedInfo.config_state || 'unknown',
        matchState: detailedInfo.match_state || 'unknown',
        isolationState: detailedInfo.isolation_state || null,
        distance: parseDistance(detailedInfo.distance),
        batteryState: detailedInfo.battery_state || null,
        lastUpTime: detailedInfo.last_up_time || detailedInfo.last_reg_time || null,
        lastDownTime: detailedInfo.last_down_time || detailedInfo.last_dereg_time || null,
        lastDownCause: detailedInfo.last_down_cause || detailedInfo.last_dereg_reason || detailedInfo.offline_reason || null,
        lastDyingGaspTime: detailedInfo.last_dying_gasp_time || null,
        onlineDuration: detailedInfo.online_duration || detailedInfo.alive_time || null,
        systemUptime: detailedInfo.system_uptime || detailedInfo.alive_time || null,
        lineProfileId: detailedInfo.line_profile_id || null,
        lineProfileName: detailedInfo.line_profile_name || null,
        serviceProfileId: detailedInfo.service_profile_id || null,
        serviceProfileName: detailedInfo.service_profile_name || null,
        mappingMode: detailedInfo.mapping_mode || null,
        qosMode: detailedInfo.qos_mode || null,
        tr069: detailedInfo.tr069 || null,
        protectSide: detailedInfo.protect_side || null,
        tconts: detailedInfo.tconts ? JSON.parse(JSON.stringify(detailedInfo.tconts)) : null,
        gems: detailedInfo.gems ? JSON.parse(JSON.stringify(detailedInfo.gems)) : null,
        vlanTranslations: detailedInfo.vlan_translations ? JSON.parse(JSON.stringify(detailedInfo.vlan_translations)) : null,
        servicePorts: detailedInfo.service_ports ? JSON.parse(JSON.stringify(detailedInfo.service_ports)) : null,
        opticalDiagnostics: detailedInfo.optical_diagnostics ? JSON.parse(JSON.stringify(detailedInfo.optical_diagnostics)) : null,
        ontIdRef: existingOnt.id,
        lastSync: new Date()
      };

      const existingDetailsByRef = await req.prisma.oNTDetails.findFirst({
        where: { ontIdRef: existingOnt.id }
      });

      const existingDetailsBySerial = ontDetailsRecord.serialNumber
        ? await req.prisma.oNTDetails.findFirst({
          where: { serialNumber: ontDetailsRecord.serialNumber }
        })
        : null;

      let updatedDetails;

      if (
        existingDetailsByRef &&
        existingDetailsBySerial &&
        existingDetailsByRef.id !== existingDetailsBySerial.id
      ) {
        // Keep ontIdRef row as canonical, delete duplicate serial row
        await req.prisma.oNTDetails.delete({
          where: { id: existingDetailsBySerial.id }
        }).catch(() => { });

        updatedDetails = await req.prisma.oNTDetails.update({
          where: { id: existingDetailsByRef.id },
          data: ontDetailsRecord
        });
      } else if (existingDetailsByRef) {
        updatedDetails = await req.prisma.oNTDetails.update({
          where: { id: existingDetailsByRef.id },
          data: ontDetailsRecord
        });
      } else if (existingDetailsBySerial) {
        updatedDetails = await req.prisma.oNTDetails.update({
          where: { id: existingDetailsBySerial.id },
          data: ontDetailsRecord
        });
      } else {
        updatedDetails = await req.prisma.oNTDetails.create({
          data: ontDetailsRecord
        });
      }

      return res.json({
        success: true,
        message: "ONT details synced successfully",
        data: {
          ont: {
            id: updatedOnt.id.toString(),
            ontId: updatedOnt.ontId,
            serialNumber: updatedOnt.serialNumber,
            status: updatedOnt.status,
            distance: updatedOnt.distance,
            rxPower: updatedOnt.rxPower,
            txPower: updatedOnt.txPower,
            temperature: updatedOnt.temperature,
            serviceState: updatedOnt.serviceState,
            description: updatedOnt.description,
            lastSync: updatedOnt.lastSync?.toISOString()
          },
          ontDetails: {
            id: updatedDetails.id.toString(),
            ontId: updatedDetails.ontId,
            serialNumber: updatedDetails.serialNumber,
            controlFlag: updatedDetails.controlFlag,
            runState: updatedDetails.runState,
            configState: updatedDetails.configState,
            distance: updatedDetails.distance,
            lineProfileName: updatedDetails.lineProfileName,
            serviceProfileName: updatedDetails.serviceProfileName,
            mappingMode: updatedDetails.mappingMode,
            qosMode: updatedDetails.qosMode,
            tcontsCount: Array.isArray(updatedDetails.tconts) ? updatedDetails.tconts.length : 0,
            gemsCount: Array.isArray(updatedDetails.gems) ? updatedDetails.gems.length : 0,
            servicePortsCount: Array.isArray(updatedDetails.servicePorts) ? updatedDetails.servicePorts.length : 0,
            lastSync: updatedDetails.lastSync?.toISOString()
          }
        }
      });

    } catch (driverError) {
      console.error('Driver error:', driverError);
      return res.status(500).json({
        success: false,
        error: `Failed to sync ONT details: ${driverError.message}`
      });
    } finally {
      if (driver && driver.ssh) {
        try {
          driver.ssh.close();
        } catch (e) {
          console.error('Error closing SSH:', e);
        }
      }
    }

  } catch (err) {
    console.error("syncOntDetailsFromOlt error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to sync ONT details"
    });
  }
}

/**
 * Sync all ONT details from OLT (bulk operation)
 */
async function syncAllOntDetailsFromOlt(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Get all ONTs for this OLT
    const onts = await req.prisma.oNT.findMany({
      where: {
        oltId,
        isDeleted: false
      },
      take: 50 // Limit to 50 ONTs per bulk sync to avoid timeout
    });

    if (onts.length === 0) {
      return res.json({
        success: true,
        message: "No ONTs found to sync details for",
        data: { synced: 0, failed: 0, total: 0 }
      });
    }

    const requestedProtocol = String(req.body?.protocol || olt.defaultTransport || '').trim().toLowerCase();
    if (requestedProtocol === 'snmp') {
      const { fetchOntsViaSnmp } = require("../services/snmpService");
      const discovered = await fetchOntsViaSnmp(olt);
      const bySerial = new Map(discovered.map(d => [String(d.serialNumber || '').trim().toUpperCase(), d]));
      const byOntId = new Map(discovered.map(d => [String(d.ontId || '').trim(), d]));
      const now = new Date();
      const results = { synced: 0, failed: 0, details: [] };

      for (const ont of onts) {
        const snmpInfo =
          bySerial.get(String(ont.serialNumber || '').trim().toUpperCase()) ||
          byOntId.get(String(ont.ontId || '').trim()) ||
          null;
        if (!snmpInfo) {
          results.failed++;
          results.details.push({ serialNumber: ont.serialNumber, status: 'not_found' });
          continue;
        }
        await req.prisma.oNT.update({
          where: { id: ont.id },
          data: {
            distance: snmpInfo.distance ?? ont.distance,
            rxPower: snmpInfo.rxPower ?? ont.rxPower,
            txPower: snmpInfo.txPower ?? ont.txPower,
            temperature: snmpInfo.temperature ?? ont.temperature,
            macAddress: snmpInfo.macAddress || ont.macAddress,
            vendor: snmpInfo.vendor || ont.vendor,
            description: snmpInfo.description || ont.description,
            status: snmpInfo.status || ont.status,
            serviceState: snmpInfo.controlFlag || ont.serviceState,
            lastOnline: snmpInfo.status === 'online' ? now : ont.lastOnline,
            lastSync: now
          }
        });

        const ontDetailsRecord = {
          ontId: String(snmpInfo.ontId || ont.ontId),
          fsp: String(snmpInfo.servicePort || ont.servicePort || '0/0/0'),
          serialNumber: String(snmpInfo.serialNumber || ont.serialNumber),
          description: snmpInfo.description || ont.description,
          controlFlag: snmpInfo.controlFlag || ont.serviceState || 'active',
          runState: snmpInfo.status || ont.status || 'offline',
          configState: 'normal',
          matchState: 'match',
          distance: snmpInfo.distance ?? ont.distance,
          lastUpTime: snmpInfo.lastUpTime || null,
          lastDownTime: snmpInfo.lastDownTime || null,
          lastDownCause: snmpInfo.lastDownCause || null,
          lineProfileName: snmpInfo.lineProfileName || null,
          serviceProfileName: snmpInfo.serviceProfileName || null,
          opticalDiagnostics: snmpInfo.opticalDiagnostics ? JSON.parse(JSON.stringify(snmpInfo.opticalDiagnostics)) : null,
          ontIdRef: ont.id,
          lastSync: now
        };

        const existingDetails = await req.prisma.oNTDetails.findFirst({
          where: { OR: [{ ontIdRef: ont.id }, { serialNumber: ontDetailsRecord.serialNumber }] }
        });
        if (existingDetails) {
          await req.prisma.oNTDetails.update({ where: { id: existingDetails.id }, data: ontDetailsRecord });
        } else {
          await req.prisma.oNTDetails.create({ data: ontDetailsRecord });
        }
        results.synced++;
        results.details.push({ serialNumber: ont.serialNumber, status: 'success', ontId: ont.ontId });
      }

      return res.json({
        success: true,
        protocol: 'snmp',
        message: `Synced details for ${results.synced} ONT(s) via SNMP`,
        data: { ...results, total: onts.length }
      });
    }

    let driver;
    const results = {
      synced: 0,
      failed: 0,
      details: []
    };

    try {
      // Get the appropriate driver
      driver = getDriver(olt);

      // Connect to the OLT
      await driver.connect();

      // Sync details for each ONT
      for (const ont of onts) {
        try {
          console.log(`Fetching detailed info for ONT: ${ont.serialNumber}`);
          const detailedInfo = await driver.getOntInfoBySN(ont.serialNumber);

          if (detailedInfo) {
            // Update ONTDetails if we have detailed info
            const ontDetailsRecord = {
              ontId: detailedInfo.ont_id?.toString() || ont.ontId,
              fsp: detailedInfo.fsp || ont.servicePort,
              serialNumber: detailedInfo.sn || ont.serialNumber,
              description: detailedInfo.description || ont.description,
              controlFlag: detailedInfo.control_flag || ont.serviceState,
              runState: detailedInfo.run_state || (ont.status === 'online' ? 'online' : 'offline'),
              configState: detailedInfo.config_state || 'unknown',
              matchState: detailedInfo.match_state || 'unknown',
              isolationState: detailedInfo.isolation_state,
              distance: detailedInfo.distance ? parseInt(detailedInfo.distance) : null,
              batteryState: detailedInfo.battery_state,
              lastUpTime: detailedInfo.last_up_time,
              lastDownTime: detailedInfo.last_down_time,
              lastDownCause: detailedInfo.last_down_cause,
              lastDyingGaspTime: detailedInfo.last_dying_gasp_time,
              onlineDuration: detailedInfo.online_duration,
              systemUptime: detailedInfo.system_uptime,
              lineProfileId: detailedInfo.line_profile_id,
              lineProfileName: detailedInfo.line_profile_name,
              serviceProfileId: detailedInfo.service_profile_id,
              serviceProfileName: detailedInfo.service_profile_name,
              mappingMode: detailedInfo.mapping_mode,
              qosMode: detailedInfo.qos_mode,
              tr069: detailedInfo.tr069,
              protectSide: detailedInfo.protect_side,
              tconts: detailedInfo.tconts ? JSON.parse(JSON.stringify(detailedInfo.tconts)) : null,
              gems: detailedInfo.gems ? JSON.parse(JSON.stringify(detailedInfo.gems)) : null,
              vlanTranslations: detailedInfo.vlan_translations ? JSON.parse(JSON.stringify(detailedInfo.vlan_translations)) : null,
              servicePorts: detailedInfo.service_ports ? JSON.parse(JSON.stringify(detailedInfo.service_ports)) : null,
              opticalDiagnostics: detailedInfo.optical_diagnostics ? JSON.parse(JSON.stringify(detailedInfo.optical_diagnostics)) : null,
              ontIdRef: ont.id,
              lastSync: new Date()
            };

            // Check if ONTDetails already exists
            const existingDetails = await req.prisma.oNTDetails.findFirst({
              where: {
                OR: [
                  { serialNumber: ontDetailsRecord.serialNumber },
                  { ontIdRef: ont.id }
                ]
              }
            });

            if (existingDetails) {
              await req.prisma.oNTDetails.update({
                where: { id: existingDetails.id },
                data: ontDetailsRecord
              });
            } else {
              await req.prisma.oNTDetails.create({
                data: ontDetailsRecord
              });
            }

            results.synced++;
            results.details.push({
              serialNumber: ont.serialNumber,
              status: 'success',
              ontId: ont.ontId
            });
          } else {
            results.failed++;
            results.details.push({
              serialNumber: ont.serialNumber,
              status: 'failed',
              reason: 'No detailed info returned'
            });
          }
        } catch (ontError) {
          console.error(`Error syncing ONT ${ont.serialNumber}:`, ontError);
          results.failed++;
          results.details.push({
            serialNumber: ont.serialNumber,
            status: 'failed',
            reason: ontError.message
          });
        }
      }

      // Close driver connection
      if (driver && driver.ssh) {
        driver.ssh.close();
      }

      return res.json({
        success: true,
        message: `Synced details for ${results.synced} ONTs (${results.failed} failed)`,
        data: results
      });

    } catch (driverError) {
      console.error('Driver error:', driverError);
      return res.status(500).json({
        success: false,
        error: `Failed to sync ONT details: ${driverError.message}`
      });
    } finally {
      if (driver && driver.ssh) {
        try {
          driver.ssh.close();
        } catch (e) {
          console.error('Error closing SSH:', e);
        }
      }
    }

  } catch (err) {
    console.error("syncAllOntDetailsFromOlt error:", err);
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to sync all ONT details"
    });
  }
}

async function getOntDetails(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const ontId = req.params.ontId;

    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // First check if we have the ONT in database
    const ontInDb = await req.prisma.oNT.findFirst({
      where: {
        oltId,
        ontId: ontId,
        isDeleted: false
      }
    });

    if (ontInDb && ontInDb.rawData) {
      // Return from database
      const rawData = JSON.parse(ontInDb.rawData);
      return res.json({
        success: true,
        data: {
          fsp: ontInDb.servicePort || "0/0/0",
          ont_id: ontInDb.ontId,
          sn: ontInDb.serialNumber || "",
          description: ontInDb.description || "",
          control_flag: rawData.control_flag || ontInDb.serviceState || "unknown",
          run_state: ontInDb.status,
          config_state: rawData.config_state || "unknown",
          match_state: rawData.match_state || "unknown",
          isolation_state: rawData.isolation_state || "unknown",
          distance: ontInDb.distance?.toString() || "0",
          battery_state: rawData.battery_state || "unknown",
          last_up_time: ontInDb.lastOnline?.toISOString() || "",
          last_down_time: rawData.last_down_time || "",
          last_down_cause: rawData.last_down_cause || "",
          last_dying_gasp_time: rawData.last_dying_gasp_time || "",
          online_duration: rawData.online_duration || "",
          system_uptime: rawData.system_uptime || "",
          line_profile_id: rawData.line_profile_id || "",
          line_profile_name: rawData.line_profile_name || "",
          service_profile_id: rawData.service_profile_id || "",
          service_profile_name: rawData.service_profile_name || "",
          mapping_mode: rawData.mapping_mode || "VLAN",
          qos_mode: rawData.qos_mode || "PQ",
          tr069: rawData.tr069 || "Disable",
          tconts: rawData.tconts || [],
          gems: rawData.gems || [],
          vlan_translations: rawData.vlan_translations || [],
          service_ports: rawData.service_ports || [],
          optical_diagnostics: {
            rx_power: ontInDb.rxPower?.toString() + " dBm" || "N/A",
            tx_power: ontInDb.txPower?.toString() + " dBm" || "N/A",
            olt_rx_power: rawData.optical_diagnostics?.olt_rx_power || "N/A",
            temperature: ontInDb.temperature?.toString() + " C" || "N/A",
            voltage: rawData.optical_diagnostics?.voltage || "N/A",
            current: rawData.optical_diagnostics?.current || "N/A"
          }
        }
      });
    }

    // If not in database, try to fetch from OLT using driver
    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      // First we need to find the ONT by its serial number
      // We'll get all ONTs from the OLT and find the one with matching ID
      const allOnts = await driver.getOntInfoWithOptical({ frame: 0, slot: 0 });

      if (!allOnts || !Array.isArray(allOnts)) {
        throw new Error("Failed to fetch ONTs from OLT");
      }

      // Find the ONT with matching ID
      const ont = allOnts.find(o => o.ont_id?.toString() === ontId);

      if (!ont) {
        throw new Error("ONT not found on OLT");
      }

      // Now get detailed ONT info by SN
      const detailedOnt = await driver.getOntInfoBySN({ serial: ont.sn });

      if (!detailedOnt) {
        throw new Error("Failed to get detailed ONT information");
      }

      // Save to database for future reference
      await req.prisma.oNT.upsert({
        where: {
          oltId_ontId_servicePort: {
            oltId,
            ontId: detailedOnt.ont_id?.toString() || ontId,
            servicePort: detailedOnt.fsp || "0/0/0"
          }
        },
        update: {
          serialNumber: detailedOnt.sn,
          status: detailedOnt.run_state === 'online' ? 'online' : 'offline',
          distance: parseInt(detailedOnt.distance) || null,
          rxPower: parseFloat(detailedOnt.optical_diagnostics?.rx_power?.replace(' dBm', '')) || null,
          txPower: parseFloat(detailedOnt.optical_diagnostics?.tx_power?.replace(' dBm', '')) || null,
          temperature: parseFloat(detailedOnt.optical_diagnostics?.temperature?.replace(' C', '')) || null,
          serviceState: detailedOnt.control_flag,
          description: detailedOnt.description,
          rawData: JSON.stringify(detailedOnt),
          lastSync: new Date()
        },
        create: {
          ontId: detailedOnt.ont_id?.toString() || ontId,
          serialNumber: detailedOnt.sn,
          vendor: olt.vendor,
          model: "Unknown",
          status: detailedOnt.run_state === 'online' ? 'online' : 'offline',
          distance: parseInt(detailedOnt.distance) || null,
          rxPower: parseFloat(detailedOnt.optical_diagnostics?.rx_power?.replace(' dBm', '')) || null,
          txPower: parseFloat(detailedOnt.optical_diagnostics?.tx_power?.replace(' dBm', '')) || null,
          temperature: parseFloat(detailedOnt.optical_diagnostics?.temperature?.replace(' C', '')) || null,
          serviceState: detailedOnt.control_flag,
          servicePort: detailedOnt.fsp || "0/0/0",
          description: detailedOnt.description,
          capabilities: JSON.stringify([]),
          rawData: JSON.stringify(detailedOnt),
          oltId,
          ispId: req.ispId,
          lastSync: new Date()
        }
      });

      driver.ssh.close();

      return res.json({
        success: true,
        data: detailedOnt
      });

    } catch (driverError) {
      if (driver && driver.ssh) driver.ssh.close();
      console.error('Driver error:', driverError);

      // Return basic info from database if available
      if (ontInDb) {
        return res.json({
          success: true,
          data: {
            fsp: ontInDb.servicePort || "0/0/0",
            ont_id: ontInDb.ontId,
            sn: ontInDb.serialNumber || "",
            description: ontInDb.description || "",
            control_flag: ontInDb.serviceState || "unknown",
            run_state: ontInDb.status,
            config_state: "unknown",
            match_state: "unknown",
            distance: ontInDb.distance?.toString() || "0",
            rx_power: ontInDb.rxPower?.toString() + " dBm" || "N/A",
            tx_power: ontInDb.txPower?.toString() + " dBm" || "N/A",
            temperature: ontInDb.temperature?.toString() + " C" || "N/A",
            status: ontInDb.status
          }
        });
      }

      return res.status(404).json({
        success: false,
        error: `ONT not found: ${driverError.message}`
      });
    }

  } catch (err) {
    console.error("getOntDetails error:", err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  }
}

async function getServiceBoards(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      },
      include: {
        serviceBoards: {
          orderBy: { slot: 'asc' }
        }
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // If no service boards in database, try to fetch from OLT
    if (!olt.serviceBoards || olt.serviceBoards.length === 0) {
      let driver;
      try {
        driver = getDriver(olt);
        await driver.connect();

        // Try to get system info to understand OLT configuration
        const systemInfo = await driver.executeCommand("display board");

        // Parse the output to identify service boards
        const boards = [];
        const lines = systemInfo.split('\n');

        for (const line of lines) {
          const trimmed = line.trim();
          // Look for board information lines
          // Typical format: "0  GPON   normal   online   normal"
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 5 && !isNaN(parseInt(parts[0]))) {
            const slot = parseInt(parts[0]);
            const type = parts[1];

            // Check if it's a service board type
            if (['GPON', 'EPON', 'XG-PON', '10G-EPON', 'COMBO'].includes(type)) {
              boards.push({
                slot,
                type,
                workState: parts[2] || "normal",
                runState: parts[3] || "unknown",
                configState: parts[4] || "normal"
              });
            }
          }
        }

        driver.ssh.close();

        // Save discovered boards to database
        for (const board of boards) {
          await req.prisma.serviceBoard.upsert({
            where: {
              oltId_slot: {
                oltId,
                slot: board.slot
              }
            },
            update: {
              type: board.type,
              status: board.runState === 'online' ? 'active' : 'inactive'
            },
            create: {
              slot: board.slot,
              type: board.type,
              portCount: 8, // Default to 8 ports for GPON boards
              usedPorts: 0,
              availablePorts: 8,
              status: board.runState === 'online' ? 'active' : 'inactive',
              oltId
            }
          });
        }

        // Refresh data
        const updatedOlt = await req.prisma.oLT.findUnique({
          where: { id: oltId },
          include: {
            serviceBoards: {
              orderBy: { slot: 'asc' }
            }
          }
        });

        return res.json({
          success: true,
          data: updatedOlt.serviceBoards
        });

      } catch (driverError) {
        if (driver && driver.ssh) driver.ssh.close();
        console.error('Driver error:', driverError);

        // Return empty array if cannot fetch
        return res.json({
          success: true,
          data: []
        });
      }
    }

    return res.json({
      success: true,
      data: olt.serviceBoards
    });

  } catch (err) {
    console.error("getServiceBoards error:", err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  }
}


/**
 * Test SSH connection using Driver
 */
async function testSshConnection(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }
    let command;

    let driver;
    try {
      // Get the appropriate driver
      driver = getDriver(olt);


      console.log("olt model", olt)

      // Connect to the OLT
      await driver.connect();

      if (olt.vendor === 'BDCOM') {

        command = `show version`;

      } else {
        command = `display version`;
      }
      // Test connection by getting OLT version

      const version = await driver.executeCommand(command);

      // Extract version info
      const lines = version.split('\n');
      let versionInfo = '';
      for (const line of lines) {
        if (line.includes('Version') || line.includes('Software')) {
          versionInfo = line.trim();
          break;
        }
      }

      // Close connection
      driver.ssh.close();

      await req.prisma.oLT.update({
        where: { id: olt.id },
        data: {
          status: 'online',
          lastSeen: new Date(),
          ...(versionInfo ? { firmwareVersion: versionInfo.slice(0, 190) } : {})
        }
      }).catch(() => {});

      return res.json({
        success: true,
        message: "SSH connection successful",
        status: "online",
        version: versionInfo || 'Unknown',
        output: version.substring(0, 500) // First 500 chars
      });
    } catch (driverError) {
      console.error('Driver test failed:', driverError);

      // Provide helpful error message
      let errorMessage = driverError.message;
      if (errorMessage.includes('ECONNRESET')) {
        errorMessage = "Connection reset. Check if OLT is reachable and SSH is enabled.";
      } else if (errorMessage.includes('All configured authentication methods failed')) {
        errorMessage = "Authentication failed. Check username/password.";
      } else if (errorMessage.includes('timed out')) {
        errorMessage = "Connection timed out. Check network connectivity.";
      } else if (errorMessage.includes('ENOTFOUND')) {
        errorMessage = "Host not found. Check IP address/hostname.";
      }

      return res.status(500).json({
        success: false,
        error: `SSH connection failed: ${errorMessage}`,
        details: {
          host: olt.sshHost || olt.ipAddress,
          port: olt.sshPort || 22,
          username: olt.sshUsername || 'admin',
          vendor: olt.vendor
        }
      });
    } finally {
      if (driver && driver.ssh) {
        driver.ssh.close();
      }
    }
  } catch (err) {
    console.error("testSshConnection error:", err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  }
}




/**
 * Get OLT system information via Driver
 */
async function getOltSystemInfo(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const requestedProtocol = String(req.body?.protocol || req.query?.protocol || '').toLowerCase();
    const snmpEnabled = Boolean(olt.snmpConfig && typeof olt.snmpConfig === 'object' && olt.snmpConfig.enabled);
    if (
      requestedProtocol === 'snmp' ||
      (requestedProtocol !== 'ssh' &&
        requestedProtocol !== 'telnet' &&
        (String(olt.defaultTransport || '').toLowerCase() === 'snmp' || snmpEnabled))
    ) {
      console.log(`[OLT SYNC] Using SNMP as default sync transport for ${olt.name}`);
      return syncOntsViaSnmp(req, res, next);
    }

    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      // Execute system info commands
      const version = await driver.executeCommand("display version");
      const device = await driver.executeCommand("display device");
      const cpu = await driver.executeCommand("display cpu-usage");
      const memory = await driver.executeCommand("display memory-usage");
      const temp = await driver.executeCommand("display temperature");

      driver.ssh.close();

      // Parse the output
      const info = {
        version: this.extractLine(version, ['Software Version', 'Version']),
        device: this.extractLine(device, ['Device name', 'Board']),
        cpuUsage: this.extractLine(cpu, ['CPU usage', 'CPU Usage']),
        memoryUsage: this.extractLine(memory, ['Memory usage', 'Memory Usage']),
        temperature: this.extractLine(temp, ['Temperature', 'temp'])
      };

      return res.json({
        success: true,
        data: info,
        rawOutput: {
          version: version.substring(0, 1000),
          device: device.substring(0, 1000),
          cpu: cpu.substring(0, 500),
          memory: memory.substring(0, 500),
          temperature: temp.substring(0, 500)
        }
      });

    } catch (error) {
      if (driver && driver.ssh) driver.ssh.close();
      return res.status(500).json({
        success: false,
        error: `Failed to get system info: ${error.message}`
      });
    }
  } catch (err) {
    console.error("getOltSystemInfo error:", err);
    return next(err);
  }
}

/**
 * Helper function to extract line from text
 */
function extractLine(text, keywords) {
  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    for (const keyword of keywords) {
      if (trimmed.includes(keyword)) {
        return trimmed;
      }
    }
  }
  return '';
}

/**
 * Get GPON port information via Driver
 */
async function getGponPortInfo(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const { port } = req.params; // Format: 0/1/1

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    if (!port || !port.match(/^\d+\/\d+\/\d+$/)) {
      return res.status(400).json({ error: "Invalid port format. Use format: 0/1/1" });
    }

    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      const output = await driver.executeCommand(`display interface gpon ${port}`);

      driver.ssh.close();

      return res.json({
        success: true,
        port,
        output: output.trim()
      });

    } catch (error) {
      if (driver && driver.ssh) driver.ssh.close();
      return res.status(500).json({
        success: false,
        error: `Failed to get GPON port info: ${error.message}`
      });
    }
  } catch (err) {
    console.error("getGponPortInfo error:", err);
    return next(err);
  }
}

/**
 * Execute batch commands via Driver
 */
async function executeBatchCommands(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const { commands } = req.body;

    if (!commands || !Array.isArray(commands) || commands.length === 0) {
      return res.status(400).json({ error: "Commands array is required" });
    }

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    const requestedProtocol = String(req.body?.protocol || req.query?.protocol || '').toLowerCase();
    const snmpEnabled = Boolean(olt.snmpConfig && typeof olt.snmpConfig === 'object' && olt.snmpConfig.enabled);
    if (
      requestedProtocol === 'snmp' ||
      (requestedProtocol !== 'ssh' &&
        requestedProtocol !== 'telnet' &&
        (String(olt.defaultTransport || '').toLowerCase() === 'snmp' || snmpEnabled))
    ) {
      console.log(`[OLT SYNC] Using SNMP as default sync transport for ${olt.name}`);
      return syncOntsViaSnmp(req, res, next);
    }

    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      let combinedOutput = '';
      for (const command of commands) {
        const output = await driver.executeCommand(command);
        combinedOutput += `$ ${command}\n${output}\n\n`;
      }

      driver.ssh.close();

      return res.json({
        success: true,
        output: combinedOutput.trim()
      });

    } catch (error) {
      if (driver && driver.ssh) driver.ssh.close();
      return res.status(500).json({
        success: false,
        error: `Command execution failed: ${error.message}`
      });
    }
  } catch (err) {
    console.error("executeBatchCommands error:", err);
    return next(err);
  }
}

/**
 * Reboot OLT via Driver
 */
async function rebootOlt(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        isDeleted: false,
        ispId: req.ispId
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Confirm action
    const { confirm } = req.body;
    if (!confirm) {
      return res.status(400).json({
        error: "Confirmation required. Set confirm to true to reboot OLT."
      });
    }

    let driver;
    try {
      driver = getDriver(olt);
      await driver.connect();

      const output = await driver.executeCommand("reboot");

      driver.ssh.close();

      // Update OLT status
      await req.prisma.oLT.update({
        where: { id: oltId },
        data: {
          status: 'maintenance',
          lastSeen: new Date()
        }
      });

      return res.json({
        success: true,
        message: "OLT reboot command sent successfully",
        output: output.substring(0, 500)
      });

    } catch (error) {
      if (driver && driver.ssh) driver.ssh.close();
      return res.status(500).json({
        success: false,
        error: `Failed to reboot OLT: ${error.message}`
      });
    }
  } catch (err) {
    console.error("rebootOlt error:", err);
    return next(err);
  }
}

/**
 * Get OLT VLANs (OLT-level only)
 */
async function getOltVlans(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const vlans = await req.prisma.oLTVLAN.findMany({
      where: {
        oltId,
        olt: {
          ispId: req.ispId,
          isDeleted: false
        }
      },
      orderBy: { vlanId: 'asc' }
    });

    return res.json({
      success: true,
      data: vlans.map(vlan => ({
        id: vlan.id.toString(),
        vlanId: vlan.vlanId,
        name: vlan.name || `VLAN ${vlan.vlanId}`,
        description: vlan.description || '',
        gemIndex: vlan.gemIndex,
        vlanType: vlan.vlanType || 'standard',
        priority: vlan.priority || 0,
        status: vlan.status || 'active',
        createdAt: vlan.createdAt.toISOString(),
        updatedAt: vlan.updatedAt.toISOString()
      }))
    });
  } catch (err) {
    console.error("getOltVlans error:", err);
    return next(err);
  }
}

/**
 * Create OLT VLAN (OLT-level only)
 */
async function createOltVlan(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const {
      vlanId,
      name,
      description,
      gemIndex,
      vlanType = 'standard',
      priority = 0,
      status = 'active'
    } = req.body;

    if (!vlanId || vlanId < 1 || vlanId > 4094) {
      return res.status(400).json({ error: "VLAN ID must be between 1 and 4094" });
    }

    if (priority < 0 || priority > 7) {
      return res.status(400).json({ error: "Priority must be between 0 and 7" });
    }

    // Check if OLT exists
    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        ispId: req.ispId,
        isDeleted: false
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Check if VLAN already exists
    const existingVlanById = await req.prisma.oLTVLAN.findFirst({
      where: {
        oltId,
        vlanId: parseInt(vlanId)
      }
    });

    if (existingVlanById) {
      return res.status(409).json({ error: `VLAN ${vlanId} already exists for this OLT` });
    }

    // Check if GEM index is unique for this OLT
    if (gemIndex !== undefined && gemIndex !== null) {
      const existingVlanByGem = await req.prisma.oLTVLAN.findFirst({
        where: {
          oltId,
          gemIndex: parseInt(gemIndex)
        }
      });

      // if (existingVlanByGem) {
      //   return res.status(409).json({
      //     error: `GEM index ${gemIndex} is already used by VLAN ${existingVlanByGem.vlanId}`
      //   });
      // }
    }

    // Create VLAN (OLT-level only, no port mappings)
    const vlan = await req.prisma.oLTVLAN.create({
      data: {
        oltId,
        vlanId: parseInt(vlanId),
        name: name || `VLAN ${vlanId}`,
        description: description || '',
        gemIndex: gemIndex !== undefined ? parseInt(gemIndex) : null,
        vlanType,
        priority: parseInt(priority),
        status
      }
    });

    let oltSynced = false;
    let oltSyncMessage = 'OLT SSH/Telnet not configured';
    if (olt.sshHost && req.body?.pushToOlt !== false) {
      let driver;
      try {
        driver = getDriver(olt);
        if (typeof driver.createVlan === 'function') {
          await driver.connect();
          await driver.createVlan({
            vlanId: vlan.vlanId,
            name: vlan.name,
            description: vlan.description,
            vlanType: vlan.vlanType
          });
          oltSynced = true;
          oltSyncMessage = `VLAN ${vlan.vlanId} pushed to live OLT`;
        } else {
          oltSyncMessage = `Driver ${olt.vendor} does not support VLAN push`;
        }
      } catch (pushErr) {
        console.warn(`[OLT VLAN PUSH] Failed for OLT ${olt.id}:`, pushErr.message);
        oltSyncMessage = `Saved in DB, but OLT push failed: ${pushErr.message}`;
      } finally {
        try { driver?.ssh?.close?.(); } catch {}
      }
    }

    return res.status(201).json({
      success: true,
      oltSynced,
      oltSyncMessage,
      message: oltSynced ? `VLAN ${vlanId} created & pushed to OLT` : `VLAN ${vlanId} created in DB (${oltSyncMessage})`,
      data: {
        id: vlan.id.toString(),
        vlanId: vlan.vlanId,
        name: vlan.name,
        description: vlan.description,
        gemIndex: vlan.gemIndex,
        vlanType: vlan.vlanType,
        priority: vlan.priority,
        status: vlan.status
      }
    });
  } catch (err) {
    console.error("createOltVlan error:", err);
    return next(err);
  }
}

/**
 * Update OLT VLAN (OLT-level only)
 */
/**
 * Update OLT VLAN – supports changing the VLAN number itself.
 * URL: /olt/:id/vlans/:recordId   (e.g., /olt/4/vlans/7)
 * The :recordId parameter is the database ID of the VLAN record.
 */
async function updateOltVlan(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const recordId = parseInt(req.params.vlanId); // This is the DATABASE ID, not the VLAN number

    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });
    if (isNaN(recordId)) return res.status(400).json({ error: "Invalid VLAN record ID" });

    const {
      vlanId: newVlanNumber,  // new VLAN number (optional, if you want to change it)
      name,
      description,
      gemIndex,
      vlanType,
      priority,
      status
    } = req.body;

    // Find the VLAN by its database ID and ensure it belongs to the OLT and ISP
    const vlan = await req.prisma.oLTVLAN.findFirst({
      where: {
        id: recordId,
        oltId,
        olt: { ispId: req.ispId }
      }
    });

    if (!vlan) {
      return res.status(404).json({ error: "VLAN record not found" });
    }

    // Validate priority if provided
    if (priority !== undefined && (priority < 0 || priority > 7)) {
      return res.status(400).json({ error: "Priority must be between 0 and 7" });
    }

    // If changing the VLAN number, validate it and check uniqueness
    if (newVlanNumber !== undefined && newVlanNumber !== vlan.vlanId) {
      const newVlanNum = parseInt(newVlanNumber);
      if (isNaN(newVlanNum) || newVlanNum < 1 || newVlanNum > 4094) {
        return res.status(400).json({ error: "VLAN ID must be between 1 and 4094" });
      }

      // Check if the new VLAN number already exists for this OLT (excluding current record)
      const existingVlan = await req.prisma.oLTVLAN.findFirst({
        where: {
          oltId,
          vlanId: newVlanNum,
          id: { not: recordId }
        }
      });

      if (existingVlan) {
        return res.status(409).json({ error: `VLAN ${newVlanNum} already exists for this OLT` });
      }
    }

    // Optional GEM index uniqueness check (currently disabled per your note)
    if (gemIndex !== undefined && gemIndex !== vlan.gemIndex) {
      const existingVlanByGem = await req.prisma.oLTVLAN.findFirst({
        where: {
          oltId,
          gemIndex: parseInt(gemIndex),
          id: { not: recordId }
        }
      });
      // Uncomment if you want to enforce GEM uniqueness
      // if (existingVlanByGem) {
      //   return res.status(409).json({
      //     error: `GEM index ${gemIndex} is already used by VLAN ${existingVlanByGem.vlanId}`
      //   });
      // }
    }

    // Prepare update data – include vlanId if provided
    const updateData = {};
    if (newVlanNumber !== undefined) updateData.vlanId = parseInt(newVlanNumber);
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (gemIndex !== undefined) updateData.gemIndex = gemIndex !== null ? parseInt(gemIndex) : null;
    if (vlanType !== undefined) updateData.vlanType = vlanType;
    if (priority !== undefined) updateData.priority = parseInt(priority);
    if (status !== undefined) updateData.status = status;

    // Perform the update
    const updatedVlan = await req.prisma.oLTVLAN.update({
      where: { id: recordId },
      data: updateData
    });

    return res.json({
      success: true,
      message: `VLAN ${updatedVlan.vlanId} updated successfully`, // Shows the new VLAN number if changed
      data: {
        id: updatedVlan.id.toString(),
        vlanId: updatedVlan.vlanId,
        name: updatedVlan.name,
        description: updatedVlan.description,
        gemIndex: updatedVlan.gemIndex,
        vlanType: updatedVlan.vlanType,
        priority: updatedVlan.priority,
        status: updatedVlan.status
      }
    });
  } catch (err) {
    console.error("updateOltVlan error:", err);
    return next(err);
  }
}

/**
 * Delete OLT VLAN (OLT-level only)
 */
async function deleteOltVlan(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const vlanId = parseInt(req.params.vlanId);

    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });
    if (isNaN(vlanId)) return res.status(400).json({ error: "Invalid VLAN ID" });

    // Find VLAN
    const vlan = await req.prisma.oLTVLAN.findFirst({
      where: {
        id: vlanId,
        oltId,
        olt: {
          ispId: req.ispId
        }
      },
      include: { olt: true }
    });

    if (!vlan) {
      return res.status(404).json({ error: "VLAN not found" });
    }

    // Delete VLAN (no port mappings to delete since it's OLT-level only)
    await req.prisma.oLTVLAN.delete({
      where: { id: vlan.id }
    });

    let oltSynced = false;
    let oltSyncMessage = null;
    if (vlan.olt?.sshHost && req.query?.pushToOlt !== 'false') {
      let driver;
      try {
        driver = getDriver(vlan.olt);
        if (typeof driver.deleteVlan === 'function') {
          await driver.connect();
          await driver.deleteVlan(vlan.vlanId);
          oltSynced = true;
          oltSyncMessage = `VLAN ${vlan.vlanId} removed from live OLT`;
        }
      } catch (pushErr) {
        oltSyncMessage = `Deleted from DB, OLT delete skipped: ${pushErr.message}`;
      } finally {
        try { driver?.ssh?.close?.(); } catch {}
      }
    }

    return res.json({
      success: true,
      oltSynced,
      oltSyncMessage,
      message: oltSynced ? `VLAN ${vlan.vlanId} deleted from DB & OLT` : `VLAN ${vlan.vlanId} deleted successfully`
    });
  } catch (err) {
    console.error("deleteOltVlan error:", err);
    return next(err);
  }
}

/**
 * Get OLT Profiles (OLT-level only)
 */
async function getOltProfiles(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const profiles = await req.prisma.oLTProfile.findMany({
      where: {
        oltId,
        olt: {
          ispId: req.ispId,
          isDeleted: false
        }
      },
      orderBy: [
        { type: 'asc' },
        { profileId: 'asc' }  // Changed from name to profileId
      ]
    });

    return res.json({
      success: true,
      data: profiles.map(profile => ({
        id: profile.id.toString(),
        profileId: profile.profileId,  // Added
        name: profile.name,
        type: profile.type,
        description: profile.description || '',
        upstreamBandwidth: profile.upstreamBandwidth || '',
        downstreamBandwidth: profile.downstreamBandwidth || '',
        tcontType: profile.tcontType || '',
        services: profile.services ? JSON.parse(profile.services) : [],
        vlans: profile.vlans ? JSON.parse(profile.vlans) : [],
        qosProfile: profile.qosProfile || '',
        createdAt: profile.createdAt.toISOString(),
        updatedAt: profile.updatedAt.toISOString()
      }))
    });
  } catch (err) {
    console.error("getOltProfiles error:", err);
    return next(err);
  }
}

/**
 * Create OLT Profile (OLT-level only)
 */
async function createOltProfile(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const {
      profileId,
      name,
      type,
      description,
      upstreamBandwidth,
      downstreamBandwidth,
      tcontType,
      services = [],
      vlans = [],
      qosProfile
    } = req.body;

    if (!profileId || !name || !type) {
      return res.status(400).json({
        error: "Profile ID, Name and Type are required"
      });
    }

    if (!['dba', 'line', 'service'].includes(type)) {
      return res.status(400).json({
        error: "Type must be 'dba', 'line', or 'service'"
      });
    }

    // Check if OLT exists
    const olt = await req.prisma.oLT.findFirst({
      where: {
        id: oltId,
        ispId: req.ispId,
        isDeleted: false
      }
    });

    if (!olt) {
      return res.status(404).json({ error: "OLT not found" });
    }

    // Check if profile ID already exists for this type
    const existingProfileById = await req.prisma.oLTProfile.findFirst({
      where: {
        oltId,
        type,
        profileId
      }
    });

    if (existingProfileById) {
      return res.status(409).json({
        error: `Profile ID '${profileId}' of type '${type}' already exists for this OLT`
      });
    }

    // Check if profile name already exists for this type
    const existingProfileByName = await req.prisma.oLTProfile.findFirst({
      where: {
        oltId,
        type,
        name
      }
    });

    if (existingProfileByName) {
      return res.status(409).json({
        error: `Profile name '${name}' of type '${type}' already exists for this OLT`
      });
    }

    // Prepare data
    const profileData = {
      oltId,
      profileId,
      name,
      type,
      description: description || ''
    };

    // Add type-specific fields
    if (type === 'dba' || type === 'line') {
      if (upstreamBandwidth) profileData.upstreamBandwidth = upstreamBandwidth;
      if (downstreamBandwidth) profileData.downstreamBandwidth = downstreamBandwidth;
      if (tcontType || req.body?.dbaType) profileData.tcontType = req.body?.dbaType || tcontType;
      if (Array.isArray(vlans)) {
        profileData.vlans = JSON.stringify(vlans);
      }
    } else if (type === 'service') {
      if (Array.isArray(services)) {
        profileData.services = JSON.stringify(services);
      }
      if (Array.isArray(vlans)) {
        profileData.vlans = JSON.stringify(vlans);
      }
      if (qosProfile) profileData.qosProfile = qosProfile;
    }

    // Create profile
    const profile = await req.prisma.oLTProfile.create({
      data: profileData
    });

    let oltSynced = false;
    let oltSyncMessage = 'OLT SSH/Telnet not configured';
    if (olt.sshHost && req.body?.pushToOlt !== false) {
      let driver;
      try {
        driver = getDriver(olt);
        if (typeof driver.createProfile === 'function') {
          await driver.connect();
          await driver.createProfile({
            profileId: profile.profileId,
            name: profile.name,
            type: profile.type,
            upstreamBandwidth: profile.upstreamBandwidth,
            downstreamBandwidth: profile.downstreamBandwidth,
            tcontType: profile.tcontType,
            dbaType: req.body?.dbaType || profile.tcontType,
            fixedBandwidth: req.body?.fixedBandwidth,
            assuredBandwidth: req.body?.assuredBandwidth,
            dbaProfileId: req.body?.dbaProfileId,
            createDbaIfMissing: req.body?.createDbaIfMissing,
            tcontId: req.body?.tcontId,
            gemId: req.body?.gemId,
            ethPorts: req.body?.ethPorts,
            potsPorts: req.body?.potsPorts,
            wifiPorts: req.body?.wifiPorts,
            catvPorts: req.body?.catvPorts,
            portVlanEth: req.body?.portVlanEth,
            portVlanTranslation: req.body?.portVlanTranslation,
            portVlanUser: req.body?.portVlanUser,
            autoSave: req.body?.autoSave,
            vlans: Array.isArray(vlans) ? vlans : []
          });
          oltSynced = true;
          oltSyncMessage = `Profile '${profile.name}' pushed to live OLT`;
        } else {
          oltSyncMessage = `Driver ${olt.vendor} does not support profile push`;
        }
      } catch (pushErr) {
        console.warn(`[OLT PROFILE PUSH] Failed for OLT ${olt.id}:`, pushErr.message);
        oltSyncMessage = `Saved in DB, but OLT push failed: ${pushErr.message}`;
      } finally {
        try { driver?.ssh?.close?.(); } catch {}
      }
    }

    return res.status(201).json({
      success: true,
      oltSynced,
      oltSyncMessage,
      message: oltSynced ? `Profile '${name}' created & pushed to OLT` : `Profile '${name}' created in DB (${oltSyncMessage})`,
      data: {
        id: profile.id.toString(),
        profileId: profile.profileId,
        name: profile.name,
        type: profile.type,
        description: profile.description,
        upstreamBandwidth: profile.upstreamBandwidth,
        downstreamBandwidth: profile.downstreamBandwidth,
        tcontType: profile.tcontType,
        services: profile.services ? JSON.parse(profile.services) : [],
        vlans: profile.vlans ? JSON.parse(profile.vlans) : [],
        qosProfile: profile.qosProfile
      }
    });
  } catch (err) {
    console.error("createOltProfile error:", err);
    return next(err);
  }
}

/**
 * Update OLT Profile (OLT-level only)
 */
async function updateOltProfile(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const profileId = parseInt(req.params.profileId);

    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });
    if (isNaN(profileId)) return res.status(400).json({ error: "Invalid Profile ID" });

    const {
      profileId: newProfileId,
      name,
      description,
      upstreamBandwidth,
      downstreamBandwidth,
      tcontType,
      services,
      vlans,
      qosProfile
    } = req.body;

    // Find profile
    const profile = await req.prisma.oLTProfile.findFirst({
      where: {
        id: profileId,
        oltId,
        olt: {
          ispId: req.ispId
        }
      }
    });

    if (!profile) {
      return res.status(404).json({ error: "Profile not found" });
    }

    // Check if profile ID is being changed and if it conflicts for this type
    if (newProfileId && newProfileId !== profile.profileId) {
      const existingProfileById = await req.prisma.oLTProfile.findFirst({
        where: {
          oltId,
          type: profile.type,
          profileId: newProfileId,
          id: { not: profileId }
        }
      });

      if (existingProfileById) {
        return res.status(409).json({
          error: `Profile ID '${newProfileId}' of type '${profile.type}' already exists for this OLT`
        });
      }
    }

    // Check if name is being changed and if it conflicts for this type
    if (name && name !== profile.name) {
      const existingProfileByName = await req.prisma.oLTProfile.findFirst({
        where: {
          oltId,
          type: profile.type,
          name,
          id: { not: profileId }
        }
      });

      if (existingProfileByName) {
        return res.status(409).json({
          error: `Profile name '${name}' of type '${profile.type}' already exists for this OLT`
        });
      }
    }

    // Prepare update data
    const updateData = {};
    if (newProfileId !== undefined) updateData.profileId = newProfileId;
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;

    // Update type-specific fields
    if (profile.type === 'line') {
      if (upstreamBandwidth !== undefined) updateData.upstreamBandwidth = upstreamBandwidth;
      if (downstreamBandwidth !== undefined) updateData.downstreamBandwidth = downstreamBandwidth;
      if (tcontType !== undefined) updateData.tcontType = tcontType;
    } else if (profile.type === 'service') {
      if (services !== undefined) {
        updateData.services = Array.isArray(services) ? JSON.stringify(services) : null;
      }
      if (vlans !== undefined) {
        updateData.vlans = Array.isArray(vlans) ? JSON.stringify(vlans) : null;
      }
      if (qosProfile !== undefined) updateData.qosProfile = qosProfile;
    }

    const updatedProfile = await req.prisma.oLTProfile.update({
      where: { id: profileId },
      data: updateData
    });

    return res.json({
      success: true,
      message: `Profile '${profile.name}' updated successfully`,
      data: {
        id: updatedProfile.id.toString(),
        profileId: updatedProfile.profileId,
        name: updatedProfile.name,
        type: updatedProfile.type,
        description: updatedProfile.description,
        upstreamBandwidth: updatedProfile.upstreamBandwidth,
        downstreamBandwidth: updatedProfile.downstreamBandwidth,
        tcontType: updatedProfile.tcontType,
        services: updatedProfile.services ? JSON.parse(updatedProfile.services) : [],
        vlans: updatedProfile.vlans ? JSON.parse(updatedProfile.vlans) : [],
        qosProfile: updatedProfile.qosProfile
      }
    });
  } catch (err) {
    console.error("updateOltProfile error:", err);
    return next(err);
  }
}
/**
 * Delete OLT Profile (OLT-level only)
 */
async function deleteOltProfile(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    const profileId = parseInt(req.params.profileId);

    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });
    if (isNaN(profileId)) return res.status(400).json({ error: "Invalid Profile ID" });

    // Find profile
    const profile = await req.prisma.oLTProfile.findFirst({
      where: {
        id: profileId,
        oltId,
        olt: {
          ispId: req.ispId
        }
      },
      include: { olt: true }
    });

    if (!profile) {
      return res.status(404).json({ error: "Profile not found" });
    }

    // Delete profile (no port mappings to delete since it's OLT-level only)
    await req.prisma.oLTProfile.delete({
      where: { id: profile.id }
    });

    let oltSynced = false;
    let oltSyncMessage = null;
    if (profile.olt?.sshHost && req.query?.pushToOlt !== 'false') {
      let driver;
      try {
        driver = getDriver(profile.olt);
        if (typeof driver.deleteProfile === 'function') {
          await driver.connect();
          await driver.deleteProfile({
            profileId: profile.profileId,
            name: profile.name,
            type: profile.type
          });
          oltSynced = true;
          oltSyncMessage = `Profile '${profile.name}' removed from live OLT`;
        }
      } catch (pushErr) {
        oltSyncMessage = `Deleted from DB, OLT delete skipped: ${pushErr.message}`;
      } finally {
        try { driver?.ssh?.close?.(); } catch {}
      }
    }

    return res.json({
      success: true,
      oltSynced,
      oltSyncMessage,
      message: oltSynced ? `Profile '${profile.name}' deleted from DB & OLT` : `Profile '${profile.name}' deleted successfully`
    });
  } catch (err) {
    console.error("deleteOltProfile error:", err);
    return next(err);
  }
}

/**
 * Get available service board ports for OLT
 */
async function getAvailablePorts(req, res, next) {
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    // Get all service boards and ports for this OLT
    const boards = await req.prisma.serviceBoard.findMany({
      where: {
        oltId,
        olt: {
          ispId: req.ispId,
          isDeleted: false
        }
      },
      include: {
        ports: {
          orderBy: { portNumber: 'asc' }
        }
      },
      orderBy: { slot: 'asc' }
    });

    const ports = boards.flatMap(board =>
      board.ports.map(port => ({
        id: port.id.toString(),
        boardSlot: board.slot,
        portNumber: port.portNumber,
        fullPort: `0/${board.slot}/${port.portNumber}`,
        status: port.status
      }))
    );

    return res.json({
      success: true,
      data: ports
    });
  } catch (err) {
    console.error("getAvailablePorts error:", err);
    return next(err);
  }
}


async function getActiveSessions(req, res, next) {
  try {
    const branchFilter = await getBranchFilter(req);
    const where = {
      status: 'online',
      isDeleted: false,
      ispId: req.ispId,
      ...branchFilter
    };

    const sessions = await req.prisma.oNT.findMany({
      where,
      include: {
        olt: {
          select: { name: true, site: true }
        }
      },
      orderBy: { lastOnline: 'desc' },
      take: 50
    });

    const formattedSessions = sessions.map(s => {
      return {
        id: s.id.toString(),
        username: s.serialNumber || 'N/A',
        email: s.serialNumber,
        ipAddress: s.ipAddress || '0.0.0.0',
        deviceType: s.model || 'ONT',
        location: s.olt?.site || 'Main Office',
        protocol: 'PPPoE', // Assuming default for now
        duration: s.uptime || '0h 0m',
        dataUsed: '0.00 GB' // Placeholder if not tracked in ONT model
      };
    });

    return res.json({
      success: true,
      data: formattedSessions
    });
  } catch (err) {
    console.error("getActiveSessions error:", err);
    return next(err);
  }
}

async function requireOwnedOlt(req, id) {
  const branchFilter = await getBranchFilter(req);
  return req.prisma.oLT.findFirst({
    where: { id, ispId: req.ispId, isDeleted: false, ...branchFilter },
    select: { id: true }
  });
}

async function getOltLoadFiles(req, res, next) {
  try {
    const oltId = Number(req.params.id);
    if (!Number.isInteger(oltId) || !(await requireOwnedOlt(req, oltId))) return res.status(404).json({ error: 'OLT not found' });
    const data = await req.prisma.oLTLoadFile.findMany({ where: { oltId }, orderBy: { createdAt: 'asc' } });
    return res.json({ success: true, data: data.map(file => ({ ...file, id: String(file.id), oltId: String(file.oltId) })) });
  } catch (err) { return next(err); }
}

async function createOltLoadFile(req, res, next) {
  try {
    const oltId = Number(req.params.id);
    const tftpHost = String(req.body.tftpHost || '').trim();
    const filename = String(req.body.filename || '').trim();
    if (!(await requireOwnedOlt(req, oltId))) return res.status(404).json({ error: 'OLT not found' });
    if (!/^[A-Za-z0-9.:-]+$/.test(tftpHost) || !/^[A-Za-z0-9._:-]+$/.test(filename)) {
      return res.status(400).json({ error: 'Enter a valid TFTP host and filename' });
    }
    const data = await req.prisma.oLTLoadFile.create({ data: { oltId, tftpHost, filename } });
    return res.status(201).json({ success: true, data: { ...data, id: String(data.id), oltId: String(data.oltId) } });
  } catch (err) { return next(err); }
}

async function deleteOltLoadFile(req, res, next) {
  try {
    const oltId = Number(req.params.id), fileId = Number(req.params.fileId);
    if (!(await requireOwnedOlt(req, oltId))) return res.status(404).json({ error: 'OLT not found' });
    const deleted = await req.prisma.oLTLoadFile.deleteMany({ where: { id: fileId, oltId } });
    if (!deleted.count) return res.status(404).json({ error: 'Load file not found' });
    return res.json({ success: true });
  } catch (err) { return next(err); }
}


async function testSnmpConnection(req, res, next) {
  try {
    const oltId = parseInt(req.params.id, 10);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: { id: oltId, isDeleted: false, ispId: req.ispId }
    });
    if (!olt) return res.status(404).json({ error: "OLT not found" });

    const { fetchOltSystemInfoViaSnmp } = require("../services/snmpService");
    const info = await fetchOltSystemInfoViaSnmp(olt);

    await req.prisma.oLT.update({
      where: { id: olt.id },
      data: {
        status: "online",
        lastConnected: new Date(),
        ...(info.sysDescr ? { firmwareVersion: String(info.sysDescr).slice(0, 190) } : {})
      }
    }).catch((err) => {
      console.warn('[testSnmpConnection] OLT update warning:', err.message);
    });

    return res.json({ success: true, protocol: "snmp", data: info });
  } catch (err) {
    return res.status(502).json({ success: false, error: err.message || "SNMP connection failed" });
  }
}

async function getOltSnmpInfo(req, res, next) {
  return testSnmpConnection(req, res, next);
}

async function syncOntsViaSnmp(req, res, next) {
  try {
    const oltId = parseInt(req.params.id, 10);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: { id: oltId, isDeleted: false, ispId: req.ispId }
    });
    if (!olt) return res.status(404).json({ error: "OLT not found" });

    const { ensureFinanceSchemaOnce } = require("../utils/ensureFinanceSchema");
    await ensureFinanceSchemaOnce(req.prisma);
    const { fetchOntsViaSnmp } = require("../services/snmpService");
    const discovered = await fetchOntsViaSnmp(olt);

    const now = new Date();
    let synced = 0;
    for (let idx = 0; idx < discovered.length; idx++) {
      const item = discovered[idx];
      const ontIdStr = String(item.ontId || idx + 1).slice(0, 50);
      const servicePortStr = String(item.servicePort || "0/0/0").trim().slice(0, 50);
      const fspStr = servicePortStr.slice(0, 100);
      const serialStr = String(item.serialNumber || "").trim().slice(0, 100);
      if (!serialStr) continue;

      const existing = await req.prisma.oNT.findFirst({
        where: {
          oltId: olt.id,
          isDeleted: false,
          OR: [
            { serialNumber: serialStr },
            { ontId: ontIdStr, servicePort: servicePortStr }
          ]
        }
      });

      if (existing) {
        const updatedOnt = await req.prisma.oNT.update({
          where: { id: existing.id },
          data: {
            ontId: ontIdStr,
            serialNumber: serialStr,
            servicePort: servicePortStr,
            status: item.status || existing.status || "offline",
            serviceState: item.controlFlag || existing.serviceState,
            distance: item.distance ?? existing.distance,
            rxPower: item.rxPower ?? existing.rxPower,
            txPower: item.txPower ?? existing.txPower,
            temperature: item.temperature ?? existing.temperature,
            macAddress: item.macAddress || existing.macAddress,
            vendor: item.vendor || existing.vendor,
            description: item.description || existing.description,
            lastOnline: item.status === "online" ? now : existing.lastOnline,
            lastSync: now
          }
        });
        const ontDetailsRecord = {
          ontId: ontIdStr,
          fsp: fspStr,
          serialNumber: serialStr,
          description: item.description || existing.description,
          controlFlag: item.controlFlag || existing.serviceState || "active",
          runState: item.status || existing.status || "offline",
          configState: "normal",
          matchState: "match",
          distance: item.distance ?? existing.distance,
          lastUpTime: item.lastUpTime || null,
          lastDownTime: item.lastDownTime || null,
          lastDownCause: item.lastDownCause || null,
          lineProfileName: item.lineProfileName || null,
          serviceProfileName: item.serviceProfileName || null,
          opticalDiagnostics: item.opticalDiagnostics ? JSON.parse(JSON.stringify(item.opticalDiagnostics)) : null,
          ontIdRef: updatedOnt.id,
          lastSync: now
        };
        const existingDetails = await req.prisma.oNTDetails.findFirst({
          where: { OR: [{ ontIdRef: updatedOnt.id }, { serialNumber: serialStr }] }
        });
        if (existingDetails) {
          await req.prisma.oNTDetails.update({ where: { id: existingDetails.id }, data: ontDetailsRecord });
        } else {
          await req.prisma.oNTDetails.create({ data: ontDetailsRecord });
        }
        synced++;
      } else {
        const createdOnt = await req.prisma.oNT.create({
          data: {
            oltId: olt.id,
            ispId: olt.ispId,
            branchId: olt.branchId || null,
            vendor: item.vendor || olt.vendor || null,
            ontId: ontIdStr,
            serialNumber: serialStr,
            macAddress: item.macAddress || null,
            description: item.description || null,
            servicePort: servicePortStr,
            status: item.status || "offline",
            serviceState: item.controlFlag || "active",
            distance: item.distance ?? null,
            rxPower: item.rxPower ?? null,
            txPower: item.txPower ?? null,
            temperature: item.temperature ?? null,
            lastOnline: item.status === "online" ? now : null,
            lastSync: now
          }
        });
        await req.prisma.oNTDetails.create({
          data: {
            ontId: ontIdStr,
            fsp: fspStr,
            serialNumber: serialStr,
            description: item.description || null,
            controlFlag: item.controlFlag || "active",
            runState: item.status || "offline",
            configState: "normal",
            matchState: "match",
            distance: item.distance ?? null,
            lastUpTime: item.lastUpTime || null,
            lastDownTime: item.lastDownTime || null,
            lastDownCause: item.lastDownCause || null,
            lineProfileName: item.lineProfileName || null,
            serviceProfileName: item.serviceProfileName || null,
            opticalDiagnostics: item.opticalDiagnostics ? JSON.parse(JSON.stringify(item.opticalDiagnostics)) : null,
            ontIdRef: createdOnt.id,
            lastSync: now
          }
        }).catch(() => {});
        synced++;
      }
    }

    await recalculateOltPortUsage(req.prisma, olt.id).catch(() => {});
    await req.prisma.oLT.update({
      where: { id: olt.id },
      data: {
        status: "online",
        lastConnected: now
      }
    }).catch((err) => {
      console.warn('[syncOntsViaSnmp] OLT update warning:', err.message);
    });

    return res.json({
      success: true,
      protocol: "snmp",
      message: `Synced ${synced} ONT(s) via SNMP`,
      discoveredCount: discovered.length,
      syncedCount: synced,
      onts: discovered
    });
  } catch (err) {
    return res.status(502).json({ success: false, error: err.message || "SNMP ONT sync failed" });
  }
}

async function syncVlansFromOlt(req, res, next) {
  let driver;
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: { id: oltId, ispId: req.ispId, isDeleted: false }
    });
    if (!olt) return res.status(404).json({ error: "OLT not found" });

    driver = getDriver(olt);
    if (typeof driver.getVlans !== 'function') {
      return res.status(400).json({ error: `VLAN sync is not supported for vendor ${olt.vendor}` });
    }
    await driver.connect();
    const liveVlans = await driver.getVlans();

    let createdCount = 0;
    let updatedCount = 0;
    for (const v of (liveVlans || [])) {
      const existing = await req.prisma.oLTVLAN.findFirst({
        where: { oltId, vlanId: Number(v.vlanId) }
      });
      if (existing) {
        await req.prisma.oLTVLAN.update({
          where: { id: existing.id },
          data: {
            name: v.name || existing.name,
            description: v.description || existing.description,
            vlanType: v.vlanType || existing.vlanType,
            status: 'active'
          }
        });
        updatedCount++;
      } else {
        await req.prisma.oLTVLAN.create({
          data: {
            oltId,
            vlanId: Number(v.vlanId),
            name: v.name || `VLAN ${v.vlanId}`,
            description: v.description || '',
            vlanType: v.vlanType || 'standard',
            priority: 0,
            status: 'active'
          }
        });
        createdCount++;
      }
    }

    const allVlans = await req.prisma.oLTVLAN.findMany({
      where: { oltId },
      orderBy: { vlanId: 'asc' }
    });
    return res.json({
      success: true,
      syncedCount: (liveVlans || []).length,
      createdCount,
      updatedCount,
      data: allVlans.map(v => ({ ...v, id: v.id.toString() }))
    });
  } catch (err) {
    console.error("syncVlansFromOlt error:", err);
    return next(err);
  } finally {
    try { driver?.ssh?.close?.(); } catch {}
  }
}

async function syncProfilesFromOlt(req, res, next) {
  let driver;
  try {
    const oltId = parseInt(req.params.id);
    if (isNaN(oltId)) return res.status(400).json({ error: "Invalid OLT ID" });

    const olt = await req.prisma.oLT.findFirst({
      where: { id: oltId, ispId: req.ispId, isDeleted: false }
    });
    if (!olt) return res.status(404).json({ error: "OLT not found" });

    driver = getDriver(olt);
    if (typeof driver.getProfiles !== 'function') {
      return res.status(400).json({ error: `Profile sync is not supported for vendor ${olt.vendor}` });
    }
    await driver.connect();
    const liveProfiles = await driver.getProfiles();

    let createdCount = 0;
    let updatedCount = 0;
    for (const p of (liveProfiles || [])) {
      const pid = String(p.profileId || p.name).trim();
      const pname = String(p.name || pid).trim();
      const ptype = p.type === 'service' ? 'service' : (p.type === 'dba' ? 'dba' : 'line');
      const existing = await req.prisma.oLTProfile.findFirst({
        where: { oltId, type: ptype, OR: [{ profileId: pid }, { name: pname }] }
      });
      if (existing) {
        await req.prisma.oLTProfile.update({
          where: { id: existing.id },
          data: {
            name: pname,
            description: p.description || existing.description,
            ...(p.upstreamBandwidth ? { upstreamBandwidth: String(p.upstreamBandwidth) } : {})
          }
        });
        updatedCount++;
      } else {
        await req.prisma.oLTProfile.create({
          data: {
            oltId,
            profileId: pid,
            name: pname,
            type: ptype,
            description: p.description || '',
            ...(p.upstreamBandwidth ? { upstreamBandwidth: String(p.upstreamBandwidth) } : {})
          }
        });
        createdCount++;
      }
    }

    const allProfiles = await req.prisma.oLTProfile.findMany({
      where: { oltId },
      orderBy: [{ type: 'asc' }, { profileId: 'asc' }]
    });
    return res.json({
      success: true,
      syncedCount: (liveProfiles || []).length,
      createdCount,
      updatedCount,
      data: allProfiles.map(pr => ({
        ...pr,
        id: pr.id.toString(),
        services: pr.services ? JSON.parse(pr.services) : [],
        vlans: pr.vlans ? JSON.parse(pr.vlans) : []
      }))
    });
  } catch (err) {
    console.error("syncProfilesFromOlt error:", err);
    return next(err);
  } finally {
    try { driver?.ssh?.close?.(); } catch {}
  }
}

function expandOntSerialVariants(input) {
  const raw = String(input || '').trim();
  if (!raw) return [];
  const compact = raw.replace(/[:\-.\s]/g, '').toUpperCase();
  const variants = new Set([raw, raw.toUpperCase(), compact]);
  // 12-char ASCII vendor prefix + 8 hex (e.g. ALCLB2C821B2 -> 414C434CB2C821B2)
  if (/^[A-Z0-9]{4}[0-9A-F]{8}$/.test(compact)) {
    const hexPrefix = Buffer.from(compact.slice(0, 4), 'ascii').toString('hex').toUpperCase();
    variants.add(hexPrefix + compact.slice(4));
  }
  // 16-char hex -> 4 ASCII + 8 hex (e.g. 414C434CB2C821B2 -> ALCLB2C821B2)
  if (/^[0-9A-F]{16}$/.test(compact)) {
    try {
      const asciiPrefix = Buffer.from(compact.slice(0, 8), 'hex').toString('ascii');
      if (/^[A-Z0-9]{4}$/.test(asciiPrefix)) {
        variants.add(asciiPrefix + compact.slice(8));
      }
    } catch {}
  }
  return Array.from(variants);
}

async function findFSPByMac(req, res, next) {
  try {
    const rawQuery = String(req.body?.query || req.body?.macAddress || req.body?.serialNumber || '').trim();
    if (!rawQuery) {
      return res.status(400).json({ success: false, error: 'MAC address or ONT serial number is required' });
    }

    const { normalizeMac } = require('../utils/macAddress');
    const compact = rawQuery.replace(/[:\-.\s]/g, '');
    const isLikelyMac = /^[0-9a-fA-F]{12}$/.test(compact);
    let canonicalMac = null;
    if (isLikelyMac) {
      try { canonicalMac = normalizeMac(rawQuery, 'colon'); } catch { canonicalMac = null; }
    }
    const serialVariants = expandOntSerialVariants(rawQuery);
    const macFormats = canonicalMac ? [
      canonicalMac,
      canonicalMac.toUpperCase(),
      compact.toLowerCase(),
      compact.toUpperCase(),
      `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`.toLowerCase(),
      `${compact.slice(0, 4)}.${compact.slice(4, 8)}.${compact.slice(8, 12)}`.toLowerCase(),
      `${compact.slice(0, 4)}.${compact.slice(4, 8)}.${compact.slice(8, 12)}`.toUpperCase(),
    ] : [];

    const oltIdParam = String(req.params.id || 'all');
    const isSearchAll = oltIdParam === 'all';

    let oltsToSearch = [];
    if (isSearchAll) {
      oltsToSearch = await req.prisma.oLT.findMany({
        where: { ispId: req.ispId, isDeleted: false, isActive: true }
      });
    } else {
      const olt = await req.prisma.oLT.findFirst({
        where: { id: Number(oltIdParam), ispId: req.ispId, isDeleted: false }
      });
      if (!olt) return res.status(404).json({ success: false, error: 'OLT not found' });
      oltsToSearch = [olt];
    }

    const oltIds = oltsToSearch.map((o) => o.id);
    const oltById = new Map(oltsToSearch.map((o) => [o.id, o]));
    const resultMap = new Map();

    const pushMatch = (olt, match) => {
      if (!olt) return;
      if (!resultMap.has(olt.id)) {
        resultMap.set(olt.id, {
          oltId: olt.id,
          oltName: olt.name,
          oltIp: olt.ipAddress,
          oltVendor: olt.vendor,
          oltModel: olt.model || null,
          matches: []
        });
      }
      const bucket = resultMap.get(olt.id);
      const dedupeKey = `${match.fsp || ''}|${match.ontId ?? ''}|${match.serialNumber || ''}|${match.macAddress || ''}`.toLowerCase();
      if (!bucket.matches.some((m) => `${m.fsp || ''}|${m.ontId ?? ''}|${m.serialNumber || ''}|${m.macAddress || ''}`.toLowerCase() === dedupeKey)) {
        bucket.matches.push(match);
      }
    };

    // 1) Fast Database lookup across synced ONT table by Serial Number (ASCII & HEX) OR MAC Address
    // Also cross-resolve MAC -> Serial via CustomerDevice or Tr069Device so searching a MAC finds its GPON ONT even when SSH is slow/offline!
    const linkedSerials = new Set(serialVariants);
    if (macFormats.length > 0) {
      const [custDevs, trDevs] = await Promise.all([
        req.prisma.customerDevice.findMany({
          where: {
            customer: { ispId: req.ispId, isDeleted: false },
            OR: macFormats.map((m) => ({ macAddress: { equals: m, mode: 'insensitive' } }))
          },
          select: { serialNumber: true, ponSerial: true, macAddress: true }
        }).catch(() => []),
        req.prisma.tr069Device.findMany({
          where: {
            ispId: req.ispId,
            OR: macFormats.map((m) => ({ macAddress: { equals: m, mode: 'insensitive' } }))
          },
          select: { serialNumber: true, macAddress: true }
        }).catch(() => [])
      ]);
      for (const d of [...custDevs, ...trDevs]) {
        for (const s of expandOntSerialVariants(d.serialNumber || d.ponSerial || '')) {
          linkedSerials.add(s);
        }
      }
    }

    const dbOr = [];
    for (const s of linkedSerials) {
      dbOr.push({ serialNumber: { equals: s, mode: 'insensitive' } });
      if (s.length >= 6) dbOr.push({ serialNumber: { contains: s, mode: 'insensitive' } });
    }
    for (const m of macFormats) {
      dbOr.push({ macAddress: { equals: m, mode: 'insensitive' } });
    }

    if (oltIds.length > 0 && dbOr.length > 0) {
      const dbOnts = await req.prisma.oNT.findMany({
        where: {
          ispId: req.ispId,
          isDeleted: false,
          oltId: { in: oltIds },
          OR: dbOr
        },
        include: { ontDetails: true },
        take: 25
      });

      for (const ont of dbOnts) {
        const olt = oltById.get(ont.oltId);
        const fsp = ont.servicePort || '0/0/0';
        const parts = String(fsp).split('/').map((n) => Number(n));
        const frame = Number.isFinite(parts[0]) ? parts[0] : 0;
        const slot = Number.isFinite(parts[1]) ? parts[1] : 0;
        const port = Number.isFinite(parts[2]) ? parts[2] : 0;
        pushMatch(olt, {
          source: 'database',
          macAddress: ont.macAddress || canonicalMac || rawQuery,
          serialNumber: ont.serialNumber,
          portType: ont.vendor || olt?.vendor || 'GPON',
          macType: 'ONT_SYNC',
          frame,
          slot,
          port,
          fsp,
          ontId: Number.isFinite(Number(ont.ontId)) ? Number(ont.ontId) : ont.ontId,
          vlan: ont.vlan || null,
          status: ont.status || 'unknown',
          rxPower: ont.rxPower ?? null,
          txPower: ont.txPower ?? null,
          distance: ont.distance ?? null,
          description: ont.description || null,
          oltId: olt?.id,
          oltName: olt?.name,
          oltHost: olt?.ipAddress,
          vendor: olt?.vendor
        });
      }
    }

    // 2) Live OLT SSH MAC lookup when input is a MAC address
    const errors = [];
    if (canonicalMac) {
      const outcomes = await Promise.all(oltsToSearch.map(async (olt) => {
        let driver;
        try {
          driver = getDriver(olt);
          if (!driver || typeof driver.findFSPByMac !== 'function') {
            return { oltId: olt.id, oltName: olt.name, skipped: true };
          }
          await driver.connect();
          const results = await driver.findFSPByMac(canonicalMac);
          for (const match of (results || [])) {
            pushMatch(olt, {
              ...match,
              source: 'live-olt',
              oltId: olt.id,
              oltName: olt.name,
              oltHost: olt.ipAddress,
              vendor: olt.vendor,
              originalMac: rawQuery,
              normalizedMac: match.normalizedMac || canonicalMac,
            });
          }
          return { oltId: olt.id, ok: true };
        } catch (err) {
          return {
            oltId: olt.id,
            oltName: olt.name,
            error: {
              code: err.code || (/auth|password|permission|privilege/i.test(err.message) ? 'OLT_AUTHORIZATION_FAILED' : 'OLT_LOOKUP_FAILED'),
              message: /auth|password|permission|privilege/i.test(err.message)
                ? 'OLT authentication or privilege check failed'
                : 'OLT live lookup timed out (DB matches still shown if found)',
            },
          };
        } finally {
          try {
            if (typeof driver?.ssh?.disconnect === 'function') await driver.ssh.disconnect();
            else driver?.ssh?.close?.();
          } catch { /* best effort */ }
        }
      }));
      for (const o of outcomes) {
        if (o?.error) errors.push(o);
      }
    }

    const allResults = Array.from(resultMap.values()).filter((r) => r.matches.length > 0);
    const totalMatches = allResults.reduce((sum, r) => sum + r.matches.length, 0);

    return res.json({
      success: true,
      query: rawQuery,
      macAddress: canonicalMac || rawQuery,
      totalMatches,
      multipleMatches: totalMatches > 1,
      results: allResults,
      errors,
    });
  } catch (err) {
    return next(err);
  }
}

async function linkCustomerDeviceToOLT(req, res, next) {
  try {
    const oltId = Number(req.params.id);
    const customerId = Number(req.body.customerId);
    const customerDeviceId = req.body.customerDeviceId ? Number(req.body.customerDeviceId) : null;
    const { fsp, vlan, ontId, macAddress, serialNumber, replaceExisting = false } = req.body;
    if (!customerId || !/^\d+\/\d+\/\d+$/.test(String(fsp || ''))) {
      return res.status(400).json({ success: false, error: 'customerId and a valid frame/slot/port are required' });
    }
    const [olt, customer, selectedDevice] = await Promise.all([
      req.prisma.oLT.findFirst({ where: { id: oltId, ispId: Number(req.ispId), isDeleted: false } }),
      req.prisma.customer.findFirst({ where: { id: customerId, ispId: Number(req.ispId), isDeleted: false } }),
      customerDeviceId ? req.prisma.customerDevice.findFirst({ where: { id: customerDeviceId, customerId } }) : Promise.resolve(null),
    ]);
    if (!olt || !customer || (customerDeviceId && !selectedDevice)) {
      return res.status(404).json({ success: false, error: 'OLT, customer, or customer device not found' });
    }
    const existing = await req.prisma.customerServiceConnection.findFirst({
      where: { customerId, status: { not: 'deleted' } }, orderBy: { updatedAt: 'desc' },
    });
    const conflict = existing && (existing.oltId !== oltId || existing.oltPort !== String(fsp));
    if (conflict && !replaceExisting) {
      return res.status(409).json({
        success: false,
        error: 'Customer already has a different OLT mapping. Confirm replacement explicitly.',
        code: 'OLT_MAPPING_CONFLICT',
        existing: { id: existing.id, oltId: existing.oltId, oltPort: existing.oltPort, vlanId: existing.vlanId },
      });
    }
    const mapping = await req.prisma.$transaction(async tx => {
      const saved = existing
        ? await tx.customerServiceConnection.update({ where: { id: existing.id }, data: {
          oltId, oltPort: String(fsp), vlanId: vlan == null ? null : String(vlan),
          status: 'active', provisioningNotes: `Discovered from ${serialNumber || macAddress || 'OLT'}; ONT ID ${ontId ?? 'unknown'}`,
        } })
        : await tx.customerServiceConnection.create({ data: {
          customerId, oltId, oltPort: String(fsp), vlanId: vlan == null ? null : String(vlan),
          status: 'active', connectionType: 'fiber',
          provisioningNotes: `Discovered from ${serialNumber || macAddress || 'OLT'}; ONT ID ${ontId ?? 'unknown'}`,
        } });
      if (selectedDevice) await tx.customerDevice.update({ where: { id: selectedDevice.id }, data: {
        macAddress: macAddress || selectedDevice.macAddress,
        ponSerial: selectedDevice.ponSerial || serialNumber || (ontId == null ? null : String(ontId)),
        provisioningStatus: 'active',
      } });
      await tx.auditLog.create({ data: {
        ispId: Number(req.ispId), branchId: req.branchId || null, userId: req.user.id,
        action: 'CUSTOMER_OLT_MAPPING_CHANGED',
        details: JSON.stringify({ customerId, customerDeviceId, before: existing, after: saved, discoveredMac: macAddress, discoveredSerial: serialNumber }),
        ip: req.ip,
      } });
      return saved;
    });
    return res.json({ success: true, data: mapping });
  } catch (error) { return next(error); }
}

module.exports = {
  testSnmpConnection,
  getOltSnmpInfo,
  syncOntsViaSnmp,
  listOlts,
  getOltById,
  createOlt,
  updateOlt,
  deleteOlt,
  getOltStats,
  getOltPortsStatus,
  updateOltStatus,
  getVendors,
  getModelsByVendor,
  getOntsForOlt,
  syncOntsFromOlt,           // Keep for backward compatibility
  syncOntsBasicFromOlt,      // New
  syncOntDetailsFromOlt,     // New
  syncAllOntDetailsFromOlt,  // New
  testSshConnection,
  getOltSystemInfo,
  getGponPortInfo,
  executeBatchCommands,
  rebootOlt,
  getOltVlans,
  createOltVlan,
  updateOltVlan,
  deleteOltVlan,
  syncVlansFromOlt,
  getOltProfiles,
  createOltProfile,
  updateOltProfile,
  deleteOltProfile,
  syncProfilesFromOlt,
  getAvailablePorts,
  getActiveSessions,
  getOltLoadFiles,
  createOltLoadFile,
  deleteOltLoadFile,
  recalculateOltPortUsage,
  parseServicePort,
  findFSPByMac,
  linkCustomerDeviceToOLT
};

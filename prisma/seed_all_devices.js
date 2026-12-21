const { Client } = require('pg');
const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { saveCredentials } = require('../src/services/device-management/device-credential.service');
const { capabilitiesFor } = require('../src/services/device-management/device-catalog');
const prisma = require('./client');

function slugify(value) {
  return String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 150);
}

const devicesToRegister = [
  // 1. The 3 OLTs (registered into Devices too!)
  {
    name: 'Kalanki OLT - Kalimati',
    deviceType: 'huawei-olt',
    vendor: 'Huawei',
    model: 'MA5683T',
    host: '10.64.0.101',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'kisanNet',
      sshPassword: 'Kisan@OLT123',
      enablePassword: 'Kisan@OLT123'
    }
  },
  {
    name: 'Kalanki OLT',
    deviceType: 'huawei-olt',
    vendor: 'Huawei',
    model: 'MA5683T',
    host: '10.64.0.100',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'technicalhakim',
      sshPassword: 'Hakim@1135',
      enablePassword: 'Hakim@1135'
    }
  },
  {
    name: 'OLT Chandragiri',
    deviceType: 'huawei-olt',
    vendor: 'Huawei',
    model: 'MA5683T',
    host: '10.64.0.102',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'kisanNet',
      sshPassword: 'Kisan@OLT123',
      enablePassword: 'Kisan@OLT123'
    }
  },
  {
    name: 'New OLT',
    deviceType: 'huawei-olt',
    vendor: 'Huawei',
    model: 'MA5683T',
    host: '10.64.0.103',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'root',
      sshPassword: 'admin',
      enablePassword: 'admin'
    }
  },

  // 2. Network Routers & Switches
  {
    name: 'Mikrotik Main',
    deviceType: 'mikrotik',
    vendor: 'MikroTik',
    model: 'RouterOS',
    host: '10.10.100.6',
    managementPort: 8728,
    communicationMethod: 'web_api',
    credentials: {
      apiUser: 'admin',
      apiPassword: '@@kisan@@',
      sshUsername: 'admin',
      sshPassword: '@@kisan@@'
    }
  },
  {
    name: '10G Mikrotik',
    deviceType: 'mikrotik',
    vendor: 'MikroTik',
    model: 'RouterOS 10G',
    host: '10.10.100.1',
    managementPort: 8728,
    communicationMethod: 'web_api',
    credentials: {
      apiUser: 'admin',
      apiPassword: '@@kisan@@',
      sshUsername: 'admin',
      sshPassword: '@@kisan@@'
    }
  },
  {
    name: 'Mikrotik Switch',
    deviceType: 'mikrotik',
    vendor: 'MikroTik',
    model: 'Cloud Router Switch',
    host: '10.10.100.7',
    managementPort: 8728,
    communicationMethod: 'web_api',
    credentials: {
      apiUser: 'admin',
      apiPassword: '@@kisan@@',
      sshUsername: 'admin',
      sshPassword: '@@kisan@@'
    }
  },
  {
    name: 'CISCO - 2960G',
    deviceType: 'cisco',
    vendor: 'Cisco',
    model: 'WS-C2960G',
    host: '10.100.100.15',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'kisan@cisco',
      sshPassword: 'Kisan@cisco123',
      enablePassword: 'Kisan@8800'
    }
  },
  {
    name: 'CISCO - CBS350 (10G - New)',
    deviceType: 'cisco',
    vendor: 'Cisco',
    model: 'CBS350',
    host: '10.1.5.4',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'karnkalyan',
      sshPassword: 'Kisan@8800',
      enablePassword: 'Kisan@8800'
    }
  },
  {
    name: 'FORTIGATE Firewall',
    deviceType: 'fortiget-firewall',
    vendor: 'Fortinet',
    model: 'FortiGate',
    host: '10.1.5.3',
    managementPort: 443,
    communicationMethod: 'web_api',
    tlsEnabled: true,
    credentials: {
      apiUser: 'admin',
      apiPassword: 'firewall@kisan123',
      sshUsername: 'admin',
      sshPassword: 'firewall@kisan123'
    }
  },
  {
    name: 'NOKIA BNG',
    deviceType: 'nokia-bng',
    vendor: 'Nokia',
    model: '7750 SR',
    host: '10.1.6.2',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'admin',
      sshPassword: 'nepalisdoingnice@125',
      enablePassword: 'kisan@nepal2025'
    }
  },
  {
    name: 'Yeastar API PBX',
    deviceType: 'linux-server',
    vendor: 'Yeastar',
    model: 'P-Series PBX / API',
    host: '10.3.2.50',
    managementPort: 80,
    communicationMethod: 'web_api',
    credentials: {
      apiUser: 'kisan',
      apiPassword: 'YeasterKisan123!@#'
    }
  },

  // 3. Servers, VPS & VMs (with Hardware Details & Services)
  {
    name: 'VMWARE (ESXi) 1',
    deviceType: 'linux-server',
    vendor: 'VMware',
    model: 'ESXi Hypervisor Host',
    host: '10.3.2.10',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'root',
      sshPassword: 'KISAN@123'
    }
  },
  {
    name: 'VMWARE (ESXi) 2',
    deviceType: 'linux-server',
    vendor: 'VMware',
    model: 'ESXi Hypervisor Host',
    host: '10.3.2.11',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'root',
      sshPassword: 'Kisan@nms'
    }
  },
  {
    name: 'VMWARE (ESXi)-hosting',
    deviceType: 'linux-server',
    vendor: 'VMware',
    model: 'ESXi Hosting Host',
    host: '10.3.2.30',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'root',
      sshPassword: 'Simulcast@123'
    }
  },
  {
    name: 'KISAN-WINDOWS-SERVER 2022',
    deviceType: 'linux-server',
    vendor: 'Microsoft',
    model: 'Windows Server 2022 Standard',
    host: '10.3.2.5',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'Administrator',
      sshPassword: 'Kisan@account'
    }
  },
  {
    name: 'KISAN-WINDOWS-SERVER 2022 (Tshul)',
    deviceType: 'linux-server',
    vendor: 'Microsoft',
    model: 'Windows Server 2022 Standard',
    host: '10.3.2.5',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'Tshul',
      sshPassword: 'Kisan@123'
    }
  },
  {
    name: 'ACS Ubuntu',
    deviceType: 'linux-server',
    vendor: 'Ubuntu Linux',
    model: 'ACS GenieACS Server',
    host: '10.3.2.6',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'radius',
      sshPassword: 'Kisan@radius'
    }
  },
  {
    name: 'Free Radius Server',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'FreeRadius AAA Engine',
    host: '10.3.2.6',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'radius',
      sshPassword: 'Kisan@radius'
    }
  },
  {
    name: 'NMS LibreNMS Database',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'LibreNMS DB Server',
    host: '10.3.2.7',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'librenms',
      sshPassword: 'Kisan@nms'
    }
  },
  {
    name: 'LibreNMS Access Server',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'LibreNMS Web / Poller',
    host: '10.3.2.7',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'nms',
      sshPassword: 'Kisan@nms'
    }
  },
  {
    name: 'DNS Server',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'DNS Recursive / Authoritative',
    host: '10.3.2.8',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'dns',
      sshPassword: 'Kisan@dns'
    }
  },
  {
    name: 'KISAN-HOSTING-SERVER',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'Web / Hosting / App Server',
    host: '10.3.2.12',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'hosting',
      sshPassword: 'Kisan@hosting123'
    }
  },
  {
    name: 'ClickHouse DB',
    deviceType: 'linux-server',
    vendor: 'Linux',
    model: 'ClickHouse OLAP Server',
    host: '10.3.2.30',
    managementPort: 22,
    communicationMethod: 'ssh',
    credentials: {
      sshUsername: 'default',
      sshPassword: 'Kisan@radius'
    }
  }
];

async function seedDevices() {
  const ispId = 1; // Default ISP Kisan Net
  console.log(`Starting registration of ${devicesToRegister.length} devices for ISP ${ispId}...`);

  for (const item of devicesToRegister) {
    const slug = slugify(item.name);
    const endpointKey = crypto.createHash('sha256').update(`${item.deviceType}:${item.host.toLowerCase()}:${item.managementPort}`).digest('hex');

    // Upsert ManagedDevice
    let device = await prisma.managedDevice.findFirst({
      where: { ispId, endpointKey }
    });

    const deviceData = {
      name: item.name,
      slug,
      deviceType: item.deviceType,
      vendor: item.vendor,
      model: item.model || null,
      host: item.host,
      endpointKey,
      managementPort: item.managementPort,
      communicationMethod: item.communicationMethod,
      defaultCommunicationMethod: item.communicationMethod,
      tlsEnabled: item.tlsEnabled || false,
      status: 'offline',
      enabled: true,
      isDeleted: false,
      ispId
    };

    if (device) {
      device = await prisma.managedDevice.update({
        where: { id: device.id },
        data: deviceData
      });
      console.log(`Updated ManagedDevice: ${item.name} (${item.host})`);
    } else {
      device = await prisma.managedDevice.create({
        data: deviceData
      });
      console.log(`Created ManagedDevice: ${item.name} (${item.host})`);
    }

    // Connection Profile
    await prisma.managedDeviceConnectionProfile.upsert({
      where: { deviceId: device.id },
      create: {
        deviceId: device.id,
        ispId,
        mode: 'AUTO',
        preferredProtocol: item.communicationMethod.toUpperCase() === 'SSH' ? 'SSH' : 'AUTO',
        fallbackProtocols: [],
        sshPort: item.communicationMethod === 'ssh' ? item.managementPort : 22,
        apiPort: item.communicationMethod === 'web_api' ? item.managementPort : null,
        tlsEnabled: item.tlsEnabled || false
      },
      update: {
        preferredProtocol: item.communicationMethod.toUpperCase() === 'SSH' ? 'SSH' : 'AUTO',
        sshPort: item.communicationMethod === 'ssh' ? item.managementPort : 22,
        apiPort: item.communicationMethod === 'web_api' ? item.managementPort : null,
        tlsEnabled: item.tlsEnabled || false
      }
    });

    // Save encrypted credentials
    if (item.credentials) {
      await saveCredentials(prisma, device.id, item.credentials);
      console.log(`  Saved encrypted credentials for ${item.name}`);
    }

    // Capabilities
    const caps = capabilitiesFor(device.deviceType, device.communicationMethod);
    if (caps.length) {
      await prisma.managedDeviceCapability.deleteMany({ where: { deviceId: device.id } });
      await prisma.managedDeviceCapability.createMany({
        data: caps.map(c => ({ deviceId: device.id, ...c }))
      });
    }
  }

  // Also ensure New OLT is added to OLT table if not present
  const existingNewOlt = await prisma.oLT.findFirst({
    where: { ispId, ipAddress: '10.64.0.103' }
  });
  if (!existingNewOlt) {
    await prisma.oLT.create({
      data: {
        name: 'NEW OLT (10.64.0.103)',
        ipAddress: '10.64.0.103',
        model: 'MA5683T',
        vendor: 'Huawei',
        status: 'online',
        totalPorts: 16,
        availablePorts: 16,
        sshHost: '10.64.0.103',
        sshPort: 22,
        sshUsername: 'root',
        sshPassword: 'admin',
        sshEnablePassword: 'admin',
        defaultTransport: 'ssh',
        ispId
      }
    });
    console.log('Created NEW OLT (10.64.0.103) in OLT table.');
  }

  console.log('Device and OLT synchronization completed successfully.');
}

seedDevices()
  .catch(err => {
    console.error('Error seeding devices:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

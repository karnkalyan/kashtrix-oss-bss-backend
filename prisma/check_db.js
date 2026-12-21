const prisma = require('./client');

async function main() {
  const isps = await prisma.iSP.findMany({ select: { id: true, companyName: true } });
  const branches = await prisma.branch.findMany({ select: { id: true, name: true, ispId: true } });
  const olts = await prisma.oLT.findMany({ select: { id: true, name: true, ipAddress: true, sshHost: true, sshUsername: true } });
  const managedDevices = await prisma.managedDevice.findMany({ select: { id: true, name: true, host: true, deviceType: true, vendor: true } });
  console.log(JSON.stringify({ isps, branches, olts, managedDevices }, null, 2));
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
  });

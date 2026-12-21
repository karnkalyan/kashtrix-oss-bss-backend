require('dotenv').config();
const prisma = require('../prisma/client.js');
const { syncOntPasswordsToRadiusAndDb } = require('../src/services/radiusMaintenance.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main() {
  const ispArg = getArg('isp-id');
  const serialNumber = getArg('serial');
  const limit = Number(getArg('limit') || 0);
  const disconnectSession = process.argv.includes('--disconnect');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ select: { id: true } })).map((i) => i.id);

  for (const ispId of ispIds) {
    console.log(`[radius:sync-ont-passwords] Running for ISP #${ispId}...`);
    const result = await syncOntPasswordsToRadiusAndDb(ispId, prisma, {
      disconnectSession,
      serialNumber,
      limit,
    });
    console.log(JSON.stringify(result, null, 2));
  }
}

main()
  .catch((err) => {
    console.error('[radius:sync-ont-passwords] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

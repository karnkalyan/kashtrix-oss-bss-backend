require('dotenv').config();
const prisma = require('../prisma/client.js');
const { deduplicateRadiusEntriesForIsp } = require('../src/services/radiusMaintenance.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main() {
  const ispArg = getArg('isp-id');
  const dryRun = process.argv.includes('--dry-run');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ select: { id: true } })).map((i) => i.id);

  for (const ispId of ispIds) {
    console.log(`[radius:deduplicate] Running for ISP #${ispId} (dryRun=${dryRun})...`);
    try {
      const result = await deduplicateRadiusEntriesForIsp(ispId, { dryRun });
      console.log(JSON.stringify({ ispId, ...result }, null, 2));
    } catch (err) {
      console.warn(`[radius:deduplicate] ISP #${ispId} skipped: ${err.message}`);
    }
  }
}

main()
  .catch((err) => {
    console.error('[radius:deduplicate] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

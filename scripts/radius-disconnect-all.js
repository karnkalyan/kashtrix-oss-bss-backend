require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

if (process.argv.includes('--background')) {
  const args = process.argv.slice(2).filter((a) => a !== '--background');
  const logFile = path.join('/tmp', 'radius-disconnect-all.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [__filename, ...args], {
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  console.log(`[radius:disconnect-all] Started in background (PID: ${child.pid}). Logs: ${logFile}`);
  process.exit(0);
}

const prisma = require('../prisma/client.js');
const { disconnectAllActiveRadiusSessions } = require('../src/services/radiusMaintenance.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main() {
  const ispArg = getArg('isp-id');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ select: { id: true } })).map((i) => i.id);

  for (const ispId of ispIds) {
    console.log(`[radius:disconnect-all] Sending CoA disconnect to all active sessions for ISP #${ispId}...`);
    try {
      const result = await disconnectAllActiveRadiusSessions(ispId);
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      console.warn(`[radius:disconnect-all] ISP #${ispId} skipped: ${err.message}`);
    }
  }
}

main()
  .catch((err) => {
    console.error('[radius:disconnect-all] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

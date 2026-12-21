require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

if (process.argv.includes('--background')) {
  const args = process.argv.slice(2).filter((a) => a !== '--background');
  const logFile = path.join('/tmp', 'radius-resync-passwords-live.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [__filename, ...args], {
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  console.log(`[radius:resync-passwords] Started in background (PID: ${child.pid}). Logs: ${logFile}`);
  process.exit(0);
}

const prisma = require('../prisma/client.js');
const { syncRejectedDialInPasswords } = require('../src/services/radiusAutoPassword.service');

function getArg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runCycle(ispIds, limit, disconnectSession) {
  for (const ispId of ispIds) {
    try {
      const result = await syncRejectedDialInPasswords(ispId, prisma, {
        forceResync: true,
        limit,
        disconnectSession,
      });
      if (result?.updatedUsersCount > 0) {
        console.log(
          `[${new Date().toISOString()}] [ISP #${ispId}] Updated ${result.updatedUsersCount} user(s):`,
          result.updatedUsers.map((u) => `${u.username} -> ${u.dialedPassword}`).join(', ')
        );
      } else if (!process.argv.includes('--live') && !process.argv.includes('--watch')) {
        console.log(JSON.stringify({ ispId, ...result }, null, 2));
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] [ISP #${ispId}] Cycle error:`, err.message);
    }
  }
}

async function main() {
  const ispArg = getArg('isp-id');
  const rawLimit = getArg('limit');
  const isLive = process.argv.includes('--live') || process.argv.includes('--watch');
  const intervalSec = Math.max(2, Number(getArg('interval') || 10));
  const limit = rawLimit === 'all' ? 'all' : (rawLimit !== null ? Number(rawLimit) : (isLive ? 500 : 10000));
  const disconnectSession = !process.argv.includes('--no-disconnect');

  const ispIds = ispArg
    ? [Number(ispArg)]
    : (await prisma.iSP.findMany({ select: { id: true } })).map((i) => i.id);

  if (!isLive) {
    console.log(`[radius:resync-passwords] Running for ISP(s): ${ispIds.join(', ')} (limit=${limit}, disconnectSession=${disconnectSession})...`);
    await runCycle(ispIds, limit, disconnectSession);
    return;
  }

  let stopping = false;
  const stopHandler = () => {
    stopping = true;
    console.log('\n[radius:resync-passwords:live] Stopping...');
  };
  process.on('SIGINT', stopHandler);
  process.on('SIGTERM', stopHandler);

  console.log(
    `[radius:resync-passwords:live] Watching ISP(s): ${ispIds.join(', ')} every ${intervalSec}s (limit=${limit}, disconnectSession=${disconnectSession})...`
  );

  let cycle = 0;
  while (!stopping) {
    cycle++;
    await runCycle(ispIds, limit, disconnectSession);
    if (cycle % 6 === 0) {
      console.log(`[${new Date().toISOString()}] [radius:resync-passwords:live] Heartbeat (cycle #${cycle}, watching...)`);
    }
    if (!stopping) {
      await sleep(intervalSec * 1000);
    }
  }
}

main()
  .catch((err) => {
    console.error('[radius:resync-passwords] Fatal error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

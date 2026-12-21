const { Client } = require('pg');

async function main() {
  const c = new Client({ connectionString: 'postgresql://postgres:123456@localhost:5432/radius_manager?schema=public' });
  await c.connect();

  const olts = await c.query('SELECT id, name, "ipAddress", model, vendor, "sshHost", "sshUsername" FROM "OLT"');
  console.log('=== OLTs in PostgreSQL ===');
  console.table(olts.rows);

  const devs = await c.query('SELECT id, name, host, "deviceType", vendor FROM managed_devices');
  console.log('=== Managed Devices in PostgreSQL ===');
  console.table(devs.rows);

  await c.end();
}

main().catch(console.error);

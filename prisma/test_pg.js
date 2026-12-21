const { Client } = require('pg');

async function test() {
  const client = new Client({
    connectionString: "postgresql://postgres:123456@localhost:5432/radius_manager?schema=public"
  });
  await client.connect();
  const res = await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'");
  console.log(`Connected! Total tables: ${res.rows.length}`);
  
  const counts = await client.query(`
    SELECT 'User' as name, count(*) as cnt FROM "User"
    UNION ALL SELECT 'Customer', count(*) FROM "Customer"
    UNION ALL SELECT 'OLT', count(*) FROM "OLT"
    UNION ALL SELECT 'branches', count(*) FROM "branches"
    UNION ALL SELECT 'Role', count(*) FROM "Role"
  `);
  console.log(counts.rows);
  await client.end();
}

test().catch(console.error);

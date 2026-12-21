const { Client } = require('pg');

async function test() {
  const client = new Client({
    connectionString: "postgresql://postgres:123456@localhost:5432/radius_manager?schema=public"
  });
  await client.connect();
  await client.query('SET session_replication_role = replica');
  console.log('Session replication role set to replica successfully!');
  await client.query('SET session_replication_role = DEFAULT');
  console.log('Session replication role reset to default!');
  await client.end();
}

test().catch(console.error);

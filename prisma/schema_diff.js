const fs = require('fs');
const readline = require('readline');
const { Client } = require('pg');

// Helper to parse MySQL values into JS array of rows
function parseValuesBlock(sql) {
  // sql starts after 'VALUES '
  const rows = [];
  let inString = false;
  let escape = false;
  let currentVal = '';
  let currentRow = [];
  let parenDepth = 0;

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];

    if (escape) {
      currentVal += char;
      escape = false;
      continue;
    }

    if (char === '\\') {
      escape = true;
      continue;
    }

    if (char === "'" && !escape) {
      inString = !inString;
      currentVal += char;
      continue;
    }

    if (inString) {
      currentVal += char;
      continue;
    }

    if (char === '(') {
      parenDepth++;
      if (parenDepth === 1) {
        currentRow = [];
        currentVal = '';
        continue;
      }
    }

    if (char === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        // finish value
        currentRow.push(cleanVal(currentVal));
        rows.push(currentRow);
        currentVal = '';
        continue;
      }
    }

    if (char === ',' && parenDepth === 1) {
      currentRow.push(cleanVal(currentVal));
      currentVal = '';
      continue;
    }

    if (parenDepth > 0) {
      currentVal += char;
    }
  }

  return rows;
}

function cleanVal(v) {
  v = v.trim();
  if (v.toUpperCase() === 'NULL') return null;
  if (v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1)
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t');
  }
  if (!isNaN(v) && v !== '') {
    return Number(v);
  }
  return v;
}

// Read column list from CREATE TABLE in dump
async function parseDumpTables() {
  const fileStream = fs.createReadStream('radius_manager_backup.sql', { encoding: 'utf8' });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  const tables = {};
  let currentTable = null;
  let inCreate = false;

  for await (const line of rl) {
    if (line.startsWith('CREATE TABLE `')) {
      const match = line.match(/^CREATE TABLE `([^`]+)`/);
      if (match) {
        currentTable = match[1];
        tables[currentTable] = { columns: [], rows: [] };
        inCreate = true;
      }
      continue;
    }

    if (inCreate) {
      if (line.startsWith(') ENGINE=')) {
        inCreate = false;
        continue;
      }
      const colMatch = line.match(/^\s*`([^`]+)`\s+([a-zA-Z0-9_]+)/);
      if (colMatch) {
        tables[currentTable].columns.push({
          name: colMatch[1],
          type: colMatch[2].toLowerCase()
        });
      }
    }
  }

  return tables;
}

async function run() {
  console.log('Parsing table definitions from dump...');
  const dumpTables = await parseDumpTables();
  console.log(`Found ${Object.keys(dumpTables).length} table definitions in dump.`);

  // Connect to postgres to get actual column info
  const pg = new Client({
    connectionString: "postgresql://postgres:123456@localhost:5432/radius_manager?schema=public"
  });
  await pg.connect();

  const colsRes = await pg.query(`
    SELECT table_name, column_name, data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema='public'
  `);
  const pgSchema = {};
  for (const row of colsRes.rows) {
    if (!pgSchema[row.table_name]) pgSchema[row.table_name] = {};
    pgSchema[row.table_name][row.column_name] = {
      dataType: row.data_type,
      udtName: row.udt_name
    };
  }

  console.log('Sample comparison for ConnectionType:');
  console.log('Dump cols:', dumpTables['ConnectionType']?.columns.map(c => c.name));
  console.log('PG cols:', Object.keys(pgSchema['ConnectionType'] || {}));

  console.log('Sample comparison for Customer:');
  console.log('Dump cols:', dumpTables['Customer']?.columns.map(c => c.name));
  console.log('PG cols:', Object.keys(pgSchema['Customer'] || {}));

  console.log('Sample comparison for OLT:');
  console.log('Dump cols:', dumpTables['OLT']?.columns.map(c => c.name));
  console.log('PG cols:', Object.keys(pgSchema['OLT'] || {}));

  await pg.end();
}

run().catch(console.error);

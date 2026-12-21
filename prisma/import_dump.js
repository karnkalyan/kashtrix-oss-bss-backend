const fs = require('fs');
const readline = require('readline');
const { Client } = require('pg');

function parseValuesBlock(sql) {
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

async function parseDump() {
  const dumpPath = 'radius_manager_backup.sql';
  const fileStream = fs.createReadStream(dumpPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  const tables = {};
  let currentTable = null;
  let inCreate = false;

  console.log('Reading MySQL dump schema and data...');
  for await (const line of rl) {
    if (line.startsWith('CREATE TABLE `')) {
      const match = line.match(/^CREATE TABLE `([^`]+)`/);
      if (match) {
        currentTable = match[1];
        if (!tables[currentTable]) {
          tables[currentTable] = { columns: [], rows: [] };
        }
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
      continue;
    }

    if (line.startsWith('INSERT INTO `')) {
      const match = line.match(/^INSERT INTO `([^`]+)` VALUES\s*(.*);$/);
      if (match) {
        const tbl = match[1];
        const valStr = match[2];
        if (!tables[tbl]) {
          tables[tbl] = { columns: [], rows: [] };
        }
        const parsedRows = parseValuesBlock(valStr);
        for (const r of parsedRows) {
          tables[tbl].rows.push(r);
        }
      }
    }
  }

  return tables;
}

async function main() {
  const dumpTables = await parseDump();

  const client = new Client({
    connectionString: "postgresql://postgres:123456@localhost:5432/radius_manager?schema=public"
  });
  await client.connect();

  // Load existing PG schema
  const colsRes = await client.query(`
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

  // Disable triggers/foreign keys during restore
  await client.query('SET session_replication_role = replica');

  // Truncate all tables that will be populated so no duplicate PK conflicts occur
  console.log('Truncating tables to prepare for clean restore...');
  for (const tbl of Object.keys(dumpTables)) {
    if (dumpTables[tbl].rows.length > 0 && pgSchema[tbl]) {
      try {
        await client.query(`TRUNCATE TABLE "${tbl}" CASCADE`);
      } catch (err) {
        console.warn(`Could not truncate "${tbl}": ${err.message}`);
      }
    }
  }

  let totalInserted = 0;

  for (const [tblName, tblData] of Object.entries(dumpTables)) {
    if (!tblData.rows.length) continue;

    const pgCols = pgSchema[tblName];
    if (!pgCols) {
      console.warn(`Table "${tblName}" exists in dump with ${tblData.rows.length} rows, but not in PG. Skipping.`);
      continue;
    }

    const dumpColNames = tblData.columns.map(c => c.name);
    // Find matching columns in PG
    const validColIndices = [];
    const targetColNames = [];

    for (let idx = 0; idx < dumpColNames.length; idx++) {
      const col = dumpColNames[idx];
      if (pgCols[col]) {
        validColIndices.push(idx);
        targetColNames.push(`"${col}"`);
      }
    }

    if (validColIndices.length === 0) {
      console.warn(`Table "${tblName}" has no matching columns between MySQL dump and Postgres. Skipping.`);
      continue;
    }

    console.log(`Importing "${tblName}" (${tblData.rows.length} rows, ${targetColNames.length} columns)...`);

    // Batch insert
    const batchSize = 100;
    for (let i = 0; i < tblData.rows.length; i += batchSize) {
      const batch = tblData.rows.slice(i, i + batchSize);
      const valueParams = [];
      const values = [];
      let paramCounter = 1;

      for (const row of batch) {
        const rowParams = [];
        for (const idx of validColIndices) {
          const colName = dumpColNames[idx];
          const colDef = pgCols[colName];
          let val = row[idx];

          // Format value for PostgreSQL
          if (val === undefined || val === null || val === 'NULL') {
            val = null;
          } else if (colDef.dataType === 'boolean') {
            val = val === 1 || val === '1' || val === true || val === 'true';
          } else if (colDef.dataType === 'integer' || colDef.dataType === 'bigint' || colDef.dataType === 'smallint') {
            if (val === '') val = null;
            else val = parseInt(val, 10);
            if (isNaN(val)) val = null;
          } else if (colDef.dataType === 'double precision' || colDef.dataType === 'numeric' || colDef.dataType === 'real') {
            if (val === '') val = null;
            else val = parseFloat(val);
            if (isNaN(val)) val = null;
          } else if (colDef.dataType === 'json' || colDef.dataType === 'jsonb') {
            if (typeof val === 'string') {
              try {
                val = JSON.stringify(JSON.parse(val));
              } catch (_) {
                // leave as is or fallback
              }
            } else if (typeof val === 'object') {
              val = JSON.stringify(val);
            }
          }

          values.push(val);
          rowParams.push(`$${paramCounter++}`);
        }
        valueParams.push(`(${rowParams.join(', ')})`);
      }

      const insertSql = `INSERT INTO "${tblName}" (${targetColNames.join(', ')}) VALUES ${valueParams.join(', ')}`;
      try {
        await client.query(insertSql, values);
        totalInserted += batch.length;
      } catch (insertErr) {
        console.error(`Error inserting batch in "${tblName}" at row ${i}:`, insertErr.message);
        // Fallback row-by-row for problematic batch
        for (const singleRow of batch) {
          const sVals = [];
          const sParams = [];
          let sc = 1;
          for (const idx of validColIndices) {
            const colName = dumpColNames[idx];
            const colDef = pgCols[colName];
            let val = singleRow[idx];
            if (val === undefined || val === null || val === 'NULL') {
              val = null;
            } else if (colDef.dataType === 'boolean') {
              val = val === 1 || val === '1' || val === true || val === 'true';
            } else if (colDef.dataType === 'integer' || colDef.dataType === 'bigint') {
              if (val === '') val = null;
              else val = parseInt(val, 10);
              if (isNaN(val)) val = null;
            } else if (colDef.dataType === 'double precision' || colDef.dataType === 'numeric') {
              if (val === '') val = null;
              else val = parseFloat(val);
              if (isNaN(val)) val = null;
            }
            sVals.push(val);
            sParams.push(`$${sc++}`);
          }
          try {
            await client.query(`INSERT INTO "${tblName}" (${targetColNames.join(', ')}) VALUES (${sParams.join(', ')})`, sVals);
            totalInserted++;
          } catch (singleErr) {
            console.error(`  Single insert failed on "${tblName}": ${singleErr.message}`);
          }
        }
      }
    }
  }

  // Reset sequence IDs for serial columns
  console.log('Synchronizing PostgreSQL serial sequences...');
  const seqRes = await client.query(`
    SELECT c.table_name, c.column_name, pg_get_serial_sequence(format('%I', c.table_name), c.column_name) as seq
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.column_default LIKE 'nextval%'
  `);

  for (const row of seqRes.rows) {
    if (row.seq && pgSchema[row.table_name]) {
      try {
        await client.query(`
          SELECT setval('${row.seq}', COALESCE((SELECT MAX("${row.column_name}") FROM "${row.table_name}"), 1), true)
        `);
      } catch (err) {
        // ignore if table is empty or error
      }
    }
  }

  // Restore session replication role
  await client.query('SET session_replication_role = DEFAULT');

  console.log(`Import finished! Total rows processed into PostgreSQL: ${totalInserted}`);

  // Summary counts
  const check = await client.query(`
    SELECT 'User' as name, count(*) as cnt FROM "User"
    UNION ALL SELECT 'Customer', count(*) FROM "Customer"
    UNION ALL SELECT 'OLT', count(*) FROM "OLT"
    UNION ALL SELECT 'ONT', count(*) FROM "ONT"
    UNION ALL SELECT 'branches', count(*) FROM "branches"
    UNION ALL SELECT 'ISP', count(*) FROM "ISP"
    UNION ALL SELECT 'nas', count(*) FROM "nas"
    UNION ALL SELECT 'PackagePlan', count(*) FROM "PackagePlan"
  `);
  console.log('Post-import table counts:');
  console.table(check.rows);

  await client.end();
}

main().catch(err => {
  console.error('Fatal import error:', err);
  process.exit(1);
});

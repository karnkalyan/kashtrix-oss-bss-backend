const fs = require('fs');
const readline = require('readline');

async function analyze() {
  const rl = readline.createInterface({
    input: fs.createReadStream('radius_manager_backup.sql', { encoding: 'utf8' }),
    crlfDelay: Infinity
  });

  const tableCounts = {};
  for await (const line of rl) {
    if (line.startsWith('INSERT INTO `')) {
      const match = line.match(/^INSERT INTO `([^`]+)`/);
      if (match) {
        const tbl = match[1];
        tableCounts[tbl] = (tableCounts[tbl] || 0) + 1;
      }
    }
  }

  const sorted = Object.entries(tableCounts).sort((a, b) => b[1] - a[1]);
  console.log(`Total tables with data: ${sorted.length}`);
  console.log(sorted);
}

analyze().catch(console.error);

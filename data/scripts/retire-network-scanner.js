'use strict';

// Run inside the Data deployment, using its configured database. No HTTP write route.
const { MongoClient } = require('mongodb');
const { retireScanner } = require('../services/networkAgentService');

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri || !new URL(uri).pathname.slice(1) || process.argv.length !== 3) {
    throw new Error('Requires a named MONGODB_URI and one scanner id');
  }
  const client = new MongoClient(uri);
  try {
    await client.connect();
    console.log(await retireScanner(client.db(), process.argv[2]));
  } finally {
    await client.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

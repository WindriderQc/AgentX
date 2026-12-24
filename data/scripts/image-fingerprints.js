'use strict';

const { MongoClient } = require('mongodb');
const { execute } = require('../services/imageFingerprints');

async function main() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) {
    text += part;
    if (text.length > 65536) throw new Error();
  }
  const input = JSON.parse(text);
  const uri = process.env.MONGODB_URI;
  const database = new URL(uri).pathname.slice(1);
  if (!database) throw new Error();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS:5000 });
  try {
    await client.connect();
    const result = await execute(client.db(database), input);
    console.log(JSON.stringify(result));
    if (input.op === 'run' && result.status !== 'complete') process.exitCode = 2;
  } finally {
    await client.close();
  }
}

main().catch(error => {
  // No URIs, paths, metadata, or arbitrary downstream errors in process logs.
  console.error(error.reason || 'Check the original fingerprint plan and status before continuing.');
  process.exitCode = 1;
});

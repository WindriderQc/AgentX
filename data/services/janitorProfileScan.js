'use strict';

const { ObjectId } = require('mongodb');
const scannerMod = require('./scanner');
const { reserveLocalScan } = require('./scanAdmission');

async function runProfileScan(db, profile) {
  // Use scannerMod.Scanner (not destructured) so tests can rebind after module load.
  const scanner = new scannerMod.Scanner(db);
  const scanId = new ObjectId().toHexString();
  const occupied = await reserveLocalScan(db, profile.roots, scanId);
  if (occupied) throw new Error('Overlapping scan in progress: ' + occupied._id);
  return new Promise((resolve, reject) => {
    scanner.once('done', (result) => resolve({ scanId, ...result }));
    scanner.run({
      roots: profile.roots,
      includeExt: profile.extensions?.include || [],
      excludeExt: profile.extensions?.exclude || [],
      computeHashes: profile.computeHashes !== false,
      hashMode: profile.hashMode || (profile.computeHashes !== false ? 'all' : 'none'),
      hashMaxFiles: profile.hashBudget?.maxFiles,
      hashMaxBytes: profile.hashBudget?.maxBytes,
      batchSize: 1000,
      scanId
    }).catch(reject);
  }).catch(async error => {
    await db.collection('nas_scans').updateOne(
      { _id: scanId, status: { $in: ['running', 'hashing'] } },
      { $set: { status: 'failed', finished_at: new Date(), last_error: error.message } }
    );
    throw error;
  });
}

module.exports = { runProfileScan };

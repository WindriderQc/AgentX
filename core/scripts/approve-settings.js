'use strict';

// Run from the Core container, with the challenge shown in your own browser.
const mongoose = require('mongoose');
const { approve } = require('../src/services/settingsAccess');
async function main() {
  if (process.env.HOUSEHOLD_OWNER_UNLOCK_PHRASE_HASH) {
    console.error('Use the SuperDad unlock in Nerve Center on this installation.');
    process.exitCode = 1;
    return;
  }
  if (!process.env.MONGODB_URI || !/^[a-f0-9]{64}$/.test(process.argv[2] || '')) {
    throw new Error('Expected Core configuration and one browser challenge');
  }
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  try { await approve(process.argv[2]); }
  finally { await mongoose.disconnect(); }
  console.log('Browser approved for Nerve Center settings for up to 15 minutes.');
}
main().catch(() => { console.error('Approval failed. Check Core and request a fresh challenge.'); process.exitCode = 1; });

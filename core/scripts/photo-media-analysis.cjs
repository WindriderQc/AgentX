#!/usr/bin/env node
'use strict';
// Operator only. Keep the exact plan and the native queue receipt private.
const mongoose = require('mongoose');
const { createMediaAnalysis } = require('../src/services/photos/photoMediaAnalysis');
(async () => {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 8192) throw Error();
  }
  const input = JSON.parse(raw);
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoCreate:false, autoIndex:false });
    console.log(JSON.stringify(await createMediaAnalysis()(input)));
  } finally { await mongoose.disconnect(); }
})().catch(error => {
  console.error(error.code === 'PHOTO_MEDIA_REFUSED' ? error.message : 'Media command failed. Check the original plan and status.');
  process.exitCode = 1;
});

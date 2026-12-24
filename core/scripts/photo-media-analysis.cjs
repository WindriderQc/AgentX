#!/usr/bin/env node
'use strict';
// stdin accepts plan (one page), next (bounded selection), status or run.
// Only run can open an analysis attempt. The caller owns the pass cursor.
// Operator only. Keep the exact plan and the native queue receipt private.
const mongoose = require('mongoose');
// Keep stdout parseable even when the runtime reports missing optional services.
const logger = require('../config/logger');
const { transports } = require('winston');
for (const transport of logger.transports) {
  if (!(transport instanceof transports.Console)) continue;
  logger.remove(transport);
  logger.add(new transports.Console({ format:transport.format, stderrLevels:Object.keys(logger.levels) }));
}
const { createMediaAnalysis } = require('../src/services/photos/photoMediaAnalysis');
(async () => {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 8192) throw Error();
  }
  const input = JSON.parse(raw);
  // The trusted runtime records asynchronously. Let the CLI finish those
  // writes before closing its short-lived Mongo connection.
  const pending = [];
  function recordInference(entry) {
    const saved = require('../src/services/routing/inferenceTelemetry').recordInference(entry);
    pending.push(saved);
    return saved;
  }
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoCreate:false, autoIndex:false });
    console.log(JSON.stringify(await createMediaAnalysis({ recordInference })(input)));
  } finally {
    await Promise.allSettled(pending);
    await mongoose.disconnect();
  }
})().catch(error => {
  console.error(error.code === 'PHOTO_MEDIA_REFUSED' ? error.message : 'Media command failed. Check the original plan and status.');
  process.exitCode = 1;
});

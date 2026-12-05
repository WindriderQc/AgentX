'use strict';
const mongoose = require('mongoose');

// Working measurements of an interrupted Full run. The authoritative profile
// and its qualification receipt are published separately after all stages.
const schema = new mongoose.Schema({
  _id: String,
  modelName: { type: String, required: true },
  hostId: { type: String, required: true },
  planDigest: { type: String, required: true },
  measuredGpuDriver: { type: String, default: null },
  seriesId: { type: String, required: true },
  ownerEpoch: { type: String, required: true },
  workloadId: { type: String, required: true },
  stages: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  cells: { type: mongoose.Schema.Types.Mixed, default: () => ({}) }
}, { collection: 'profilerstagecheckpoints', timestamps: true, minimize: false });

module.exports = mongoose.model('ProfilerStageCheckpoint', schema);

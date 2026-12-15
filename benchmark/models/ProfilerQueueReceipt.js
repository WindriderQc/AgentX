'use strict';

const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: String,
  queueRequestId: String,
  hostId: { type: String, required: true },
  progress: { type: mongoose.Schema.Types.Mixed, required: true }
}, { timestamps: true });

schema.index({ queueRequestId: 1 }, { unique: true, partialFilterExpression: { queueRequestId: { $type: 'string' } } });

module.exports = mongoose.model('ProfilerQueueReceipt', schema);

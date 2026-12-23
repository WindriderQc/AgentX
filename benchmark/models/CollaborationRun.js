'use strict';

const mongoose = require('mongoose');
const { Mixed } = mongoose.Schema.Types;

// Dedicated experiment records never enter the individual-model leaderboard,
// qualification, routing, or coverage. One durable identity per launch.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  requestFingerprint: { type: String, required: true },
  model: { type: String, required: true },
  host: { type: String, required: true, select: false },
  status: { type: String, required: true,
    enum: ['preparing', 'running', 'stopping', 'stopped', 'finishing', 'completed', 'failed', 'reconcile'] },
  // No default. A runner started before cooperative stop cannot honor the request.
  controlVersion: Number,
  stopRequestedAt: Date,
  resumeFrom: String,
  recoverAttempt: String,
  carriedCalls: Number,
  plan: { type: Mixed, required: true },
  contract: Mixed,
  pendingCall: { type: Mixed, select: false },
  pendingArm: { type: [Mixed], select: false, default: undefined },
  callsStarted: { type: Number, default: 0 },
  rows: { type: [Mixed], select: false, default: [] },
  report: Mixed,
  release: { type: Mixed, select: false },
  completedAt: Date
}, { timestamps: true, versionKey: false });

schema.index({ createdAt: -1 });
// Only one successor can own a checkpoint. A clean failure (e.g. contract
// drift before dispatch) can be retried. Uncertain releases stay fenced.
schema.index({ resumeFrom: 1 }, { unique: true, partialFilterExpression: {
  resumeFrom: { $exists: true },
  status: { $in: ['preparing', 'running', 'stopping', 'stopped', 'finishing', 'completed', 'reconcile'] }
} });
module.exports = mongoose.model('CollaborationRun', schema);

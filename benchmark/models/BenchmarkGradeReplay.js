'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

// A replay is a grading event, never a new generation. Original results, batch
// statistics, generation dates and quality cohorts are intentionally read-only.
const schema = new Schema({
    _id: { type: String, required: true },
    queueRequestId: { type: String, required: true, immutable: true },
    dispatchId: { type: String, required: true, immutable: true },
    purpose: { type: String, enum: ['numeric-reasoning-v1', 'numeric-reasoning-v2', 'numeric-blind-qualification-v2'], immutable: true },
    scorerVersion: { type: String, required: true, immutable: true },
    qualificationId: { type: String, required: true, immutable: true },
    qualificationFingerprint: { type: String, required: true, immutable: true },
    judgeModel: { type: String, required: true, immutable: true },
    judgeHost: { type: String, required: true, immutable: true },
    sources: { type: [Schema.Types.Mixed], immutable: true },
    intentHash: { type: String, required: true, immutable: true },
    reservations: { type: [String], default: undefined },
    state: { type: String, enum: ['running', 'refused', 'completed', 'partial', 'failed', 'uncertain'], required: true },
    runtimeReleased: { type: Boolean, required: true },
    errorCode: String,
    qualificationContract: Schema.Types.Mixed,
    controls: Schema.Types.Mixed,
    grades: { type: [Schema.Types.Mixed], default: [] },
    temporaryJudge: { type: Schema.Types.Mixed, immutable: true },
    restoration: Schema.Types.Mixed,
    release: Schema.Types.Mixed,
    settlement: Schema.Types.Mixed,
    finishedAt: Date
}, { timestamps: true, minimize: false, strict: 'throw' });

schema.index({ reservations: 1 }, { unique: true, sparse: true });
schema.index({ state: 1, scorerVersion: 1, finishedAt: -1 });

module.exports = mongoose.models.BenchmarkGradeReplay || mongoose.model('BenchmarkGradeReplay', schema);

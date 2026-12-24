'use strict';

const mongoose = require('mongoose');

// One immutable, model-free grading receipt per source and policy. This is
// separate from the queue receipts for jobs that actually invoke a judge.
const schema = new mongoose.Schema({
    _id: { type: String, required: true },
    scorerVersion: { type: String, required: true, immutable: true },
    policy: { type: String, required: true, immutable: true },
    source: { type: mongoose.Schema.Types.Mixed, required: true, immutable: true },
    originalScorer: { type: String, required: true, immutable: true },
    originalScore: { type: Number, required: true, immutable: true },
    answerScore: { type: Number, enum: [0, 10], required: true, immutable: true },
    recordedAt: { type: Date, default: Date.now, immutable: true }
}, { strict: 'throw', versionKey: false });

module.exports = mongoose.models.BenchmarkNumericReplay || mongoose.model('BenchmarkNumericReplay', schema);

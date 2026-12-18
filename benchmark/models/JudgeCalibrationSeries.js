'use strict';

const mongoose = require('mongoose');
const { Mixed, ObjectId } = mongoose.Schema.Types;

// The fixed suite is small. Keep its cursor, append-only case results and
// dispatch receipts in one document so a batch commits in one fenced write.
const schema = new mongoose.Schema({
    _id: String,
    protocol: { type: String, required: true },
    scorerVersion: { type: String, required: true },
    referenceFingerprint: { type: String, required: true },
    total: { type: Number, required: true },
    judge: { type: Mixed, required: true },
    judgeConfig: Mixed,
    contractFingerprint: String,
    offset: { type: Number, required: true },
    state: { type: String, required: true },
    steps: [Mixed],
    results: [Mixed],
    publicationId: ObjectId
}, { strict: 'throw', timestamps: true, versionKey: false, minimize: false });

for (const field of ['requestId', 'dispatchId', 'queueRequestId']) {
    schema.index({ ['steps.' + field]: 1 }, { unique: true });
}

module.exports = mongoose.models.JudgeCalibrationSeries || mongoose.model('JudgeCalibrationSeries', schema);

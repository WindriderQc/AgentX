'use strict';
const mongoose = require('mongoose');
// A Media result has no USB receipt, Immich asset, review or frame decision.
// Its library-scoped content identity is also the atomic dispatch fence.
const schema = new mongoose.Schema({
  _id: String, libraryId: String, sha256: String,
  operationId: String, planHash: String, analysisId: String,
  queueId: String, dispatchId: String,
  state: { type: String, enum: ['running', 'completed', 'invalid', 'uncertain', 'refused'] },
  refusals: { type:[new mongoose.Schema({
    analysisId:String, operationId:String, queueId:String, dispatchId:String, code:String, at:Date,
  }, { _id:false })], default:undefined },
  analysis: mongoose.Schema.Types.Mixed,
}, { timestamps: true, collection: 'photo_media_analyses' });
module.exports = mongoose.models.PhotoMediaAnalysis || mongoose.model('PhotoMediaAnalysis', schema);

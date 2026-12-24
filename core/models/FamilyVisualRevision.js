'use strict';

const mongoose = require('mongoose');

// One insert publishes the entire copy (or withdrawal) and its retry receipt.
// Family URLs only use shareId. Never serve an older matching row by URL.
const schema = new mongoose.Schema({
  _id: { type: String, required: true }, // Workshop request UUID
  requestHash: { type: String, required: true },
  visualId: { type: String, required: true },
  sourceVersion: { type: Number, required: true },
  shareId: { type: String, required: true },
  version: { type: Number, required: true },
  active: { type: Boolean, required: true },
  name: { type: String, required: true },
  aliases: [String],
  uses: [String],
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  image: { type: Buffer, select: false },
  imageHash: { type: String, select: false },
  thumbnail: { type: Buffer, select: false },
  thumbnailHash: { type: String, select: false }
}, { collection: 'family_visual_revisions', timestamps: { updatedAt: false },
  versionKey: false, autoCreate: false, autoIndex: false });

schema.index({ visualId: 1, version: -1 }, { unique: true });
schema.index({ shareId: 1, version: -1 }, { unique: true });

module.exports = mongoose.models.FamilyVisualRevision || mongoose.model('FamilyVisualRevision', schema);

'use strict';

const mongoose = require('mongoose');

// One immutable insert is both the new revision and the write receipt. A version
// that only changes metadata or visibility points at the version with the bytes.
const schema = new mongoose.Schema({
  _id: { type: String, required: true }, // caller's request UUID
  requestHash: { type: String, required: true },
  visualId: { type: String, required: true },
  version: { type: Number, required: true },
  contentVersion: { type: Number, required: true },
  name: { type: String, required: true },
  aliases: [String],
  category: { type: String, required: true },
  searchText: { type: String, required: true },
  archived: { type: Boolean, required: true },
  sha256: { type: String, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  mime: { type: String, required: true },
  original: { type: Buffer, select: false },
  thumbnail: { type: Buffer, select: false },
  thumbnailHash: { type: String, select: false }
}, { collection: 'image_visual_revisions', timestamps: { updatedAt: false },
  versionKey: false, autoCreate: false, autoIndex: false });

schema.index({ visualId: 1, version: -1 }, { unique: true });
// Two concurrent saves of identical bytes cannot create two library items.
schema.index({ sha256: 1 }, { unique: true, partialFilterExpression: { original: { $exists: true } } });

module.exports = mongoose.models.ImageVisualRevision || mongoose.model('ImageVisualRevision', schema);

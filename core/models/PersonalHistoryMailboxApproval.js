'use strict';
const mongoose = require('mongoose');
const hash = { type: String, required: true, match: /^[a-f0-9]{64}$/ };
// One immutable decision per original human-confirmed manifest. Retain hashes
// only. A historical receipt cannot serve as a current provider grant.
const schema = new mongoose.Schema({
  _id: hash,
  bindingSha256: hash,
  decidedAt: { type: Date, required: true }
}, { collection: 'personal_history_mailbox_approvals', strict: 'throw', versionKey: false });
module.exports = mongoose.models.PersonalHistoryMailboxApproval || mongoose.model('PersonalHistoryMailboxApproval', schema);

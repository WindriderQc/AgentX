'use strict';

const { randomUUID } = require('node:crypto');
const Approval = require('../../models/PersonalHistoryMailboxApproval');
const Review = require('../../models/PersonalHistorySemanticReview');
const original = require('./personalHistoryManifestConfirmationContract');
const semantic = require('./personalHistorySemanticAcceptance');
const { exact, isHash } = require('./personalHistorySemanticReviewContract');
const { digest, failure } = require('./personalHistorySourceReviewSources');

const CONTRACT = 'agentx.history-mailbox-approval/v1';
const ACTION = 'trash_selected_messages';
const GAP = 'native_manifest_approval_binding_unavailable';
const invalid = () => failure('Use the exact selection and explicit mailbox action.', 400, 'HISTORY_MAILBOX_APPROVAL_INVALID');
const changed = () => failure('The reviewed selection has changed or is held.', 409, 'HISTORY_MAILBOX_APPROVAL_CHANGED');

async function observe(manifestRequestId, input, deps, mode = 'preview') {
  original.owner(deps);
  original.identity(manifestRequestId);
  if (!exact(input, ['checks', 'before', 'semanticRequestId', ...(mode === 'confirm' ? ['bindingSha256', 'decision'] : mode === 'current' ? ['observationId'] : [])])) throw invalid();
  if (mode === 'confirm' && (input.decision !== ACTION || !isHash(input.bindingSha256))) throw invalid();
  if (mode === 'current') original.identity(input.observationId);
  const { observation, preview } = await semantic.observeWithEvidence(manifestRequestId, {
    checks: input.checks, before: input.before, semanticRequestId: input.semanticRequestId, observationId: mode === 'current' ? input.observationId : randomUUID()
  }, deps);
  if (!observation.semanticAcceptance || !observation.decisionReconciliationAccepted || !observation.preservationAccepted
      || !Array.isArray(observation.nativeValidationGaps)
      || observation.nativeValidationGaps.length !== 1 || observation.nativeValidationGaps[0] !== GAP) throw changed();
  const manifest = preview.manifest;
  const accounts = new Set(manifest.mailbox.map(row => row.snapshot.mailbox.accountSelectionSha256));
  if (accounts.size !== 1 || manifest.mailbox.length !== manifest.sources.length
      || manifest.mailbox.some((row, index) => digest(row.reference) !== digest(manifest.sources[index]))) throw changed();
  // Later reviews, including a pending one on another device, supersede this
  // selection for a new mailbox decision and all future current reads.
  const recent = await Review.find({ inputSha256: observation.snapshot.inputSha256 })
    .select('_id createdAt').sort({ createdAt: -1 }).limit(2).lean();
  if (recent[0]?._id !== original.identity(input.semanticRequestId) || !(recent[0].createdAt instanceof Date)
      || (recent.length > 1 && recent[0].createdAt <= recent[1].createdAt)) throw changed();
  const [accountSelectionSha256] = accounts;
  if (!isHash(accountSelectionSha256)) throw changed();
  const messages = manifest.sources.map(({ messageId, threadId, sourceSha256 }) => ({ messageId, threadId, sourceSha256 }));
  const binding = { contract: CONTRACT, action: ACTION, manifestRequestId, semanticRequestId: input.semanticRequestId,
    semanticEvidenceSha256: observation.fingerprint, manifestSha256: digest(manifest), accountSelectionSha256,
    before: manifest.before, messages };
  return { binding, bindingSha256: digest(binding) };
}

function result({ binding, bindingSha256 }, row) {
  if (row && (row.bindingSha256 !== bindingSha256 || !(row.decidedAt instanceof Date))) throw changed();
  return { ...binding, bindingSha256, approvalBound: Boolean(row), decidedAt: row?.decidedAt.toISOString() || null,
    recordedVia: 'private_lan_surface', authenticatedPerson: null,
    executionAllowed: false, mailboxEffects: 0 };
}

async function preview(manifestRequestId, input, deps) {
  original.owner(deps);
  const row = await Approval.findById(original.identity(manifestRequestId)).lean();
  return result(await observe(manifestRequestId, input, deps), row);
}

async function current(manifestRequestId, input, deps) {
  original.owner(deps);
  const row = await Approval.findById(original.identity(manifestRequestId)).lean();
  if (!row) throw failure('No mailbox decision is recorded for this manifest.', 404, 'HISTORY_MAILBOX_APPROVAL_UNKNOWN');
  return { ...result(await observe(manifestRequestId, input, deps, 'current'), row), observationId: input.observationId };
}

async function confirm(manifestRequestId, input, deps) {
  const observed = await observe(manifestRequestId, input, deps, 'confirm');
  if (input.bindingSha256 !== observed.bindingSha256) throw changed();
  const _id = original.identity(manifestRequestId);
  try {
    const row = await Approval.create({ _id, bindingSha256: observed.bindingSha256, decidedAt: new Date() });
    return result(observed, row);
  } catch (error) {
    // An ACK may have been lost. Only the originally keyed immutable
    // decision can settle this call, including a simultaneous confirmation.
    const row = await Approval.findById(_id).lean();
    if (!row) throw error;
    return result(observed, row);
  }
}

module.exports = { preview, current, confirm, CONTRACT, ACTION };

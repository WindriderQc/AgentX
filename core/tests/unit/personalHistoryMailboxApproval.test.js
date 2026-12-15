'use strict';
const { randomUUID } = require('node:crypto');
const approval = require('../../src/services/personalHistoryMailboxApproval');
const Review = require('../../models/PersonalHistorySemanticReview');
const original = require('../../src/services/personalHistoryManifestConfirmationContract');
const semantic = require('../../src/services/personalHistorySemanticAcceptance');
const Approval = require('../../models/PersonalHistoryMailboxApproval');

const deps = { audience: 'owner', findings: { audience: 'owner' }, preservation: { audience: 'owner' }, mailbox: { audience: 'owner' } };
const manifestId = randomUUID(), semanticRequestId = randomUUID();
const input = { checks: [], before: '2026-12-01T00:00:00.000Z', semanticRequestId };
const mailbox = ['aaaa00000010', 'aaaa00000011'].map(messageId => ({ messageId, threadId: 'bbbb00000001',
  system: 'gmail', sourceSha256: '1'.repeat(64) }));
function selection(messages, accounts) {
  return { preview: { manifest: { sources: messages, before: input.before, mailbox: messages.map((reference, index) => ({
    reference, snapshot: { mailbox: { accountSelectionSha256: accounts[index] } } })) } },
  observation: { semanticAcceptance: true, decisionReconciliationAccepted: true, preservationAccepted: true,
    snapshot: { inputSha256: '4'.repeat(64) }, fingerprint: '3'.repeat(64), nativeValidationGaps: ['native_manifest_approval_binding_unavailable'] } };
}
beforeEach(async () => {
  await Review.deleteMany({ inputSha256: '4'.repeat(64) });
  await Review.create({ _id: original.identity(semanticRequestId), inputSha256: '4'.repeat(64), state: 'accepted' });
});
afterEach(() => jest.restoreAllMocks());

test('two accounts refuse before a new decision can be recorded', async () => {
  jest.spyOn(semantic, 'observeWithEvidence').mockResolvedValue(selection(mailbox, ['a'.repeat(64), 'b'.repeat(64)]));
  const create = jest.spyOn(Approval, 'create');
  await expect(approval.confirm(manifestId, { ...input, decision: approval.ACTION, bindingSha256: '1'.repeat(64) }, deps))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(create).not.toHaveBeenCalled();
});

test('a later thread member cannot be added to the displayed exact selection', async () => {
  jest.spyOn(Approval, 'findById').mockReturnValue({ lean: async () => null });
  const observe = jest.spyOn(semantic, 'observeWithEvidence');
  observe.mockResolvedValueOnce(selection(mailbox.slice(0, 1), ['a'.repeat(64)]));
  const preview = await approval.preview(manifestId, input, deps);
  expect(preview.messages.map(source => source.messageId)).toEqual([mailbox[0].messageId]);
  observe.mockResolvedValueOnce(selection(mailbox, ['a'.repeat(64), 'a'.repeat(64)]));
  const create = jest.spyOn(Approval, 'create');
  await expect(approval.confirm(manifestId, { ...input, decision: approval.ACTION, bindingSha256: preview.bindingSha256 }, deps))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(create).not.toHaveBeenCalled();
});

test('a newer pending semantic review prevents confirmation of an earlier exact preview', async () => {
  jest.spyOn(Approval, 'findById').mockReturnValue({ lean: async () => null });
  jest.spyOn(semantic, 'observeWithEvidence').mockResolvedValue(selection(mailbox, ['a'.repeat(64), 'a'.repeat(64)]));
  const preview = await approval.preview(manifestId, input, deps);
  await Review.create({ _id: original.identity(randomUUID()), inputSha256: '4'.repeat(64), state: 'preparing' });
  const create = jest.spyOn(Approval, 'create');
  await expect(approval.confirm(manifestId, { ...input, decision: approval.ACTION, bindingSha256: preview.bindingSha256 }, deps))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(create).not.toHaveBeenCalled();
});

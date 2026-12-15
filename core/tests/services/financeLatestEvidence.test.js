'use strict';
const Statement = require('../../models/FinanceStatement');
const Transaction = require('../../models/FinanceTransaction');
const { latestPersonalEvidence } = require('../../src/services/finance/financeQueryService');
const { keyOf } = require('../../src/services/finance/financeTransactionIdentity');
const { forAudience } = require('../../src/services/livingSourceService');

const input = { source:'comptable', section:'freshness' };
const owner = forAudience('owner');
const accountKey = 'private-account';
const statement = { fileName:'private-file.pdf', fileSha256:'d'.repeat(64), ledger:'perso',
  status:'reconciled', periodStart:'2026-01-01', periodEnd:'2026-01-31',
  accounts:[{ accountKey, code:'X', openingCents:0, closingCents:7354, transactionCount:1 }] };
const transaction = { accountKey, accountCode:'X', date:'2026-01-12', description:'private-shop',
  fingerprint:'private-fingerprint', occurrence:1, amountCents:7354, flowCents:7354 };
async function add(changes={}, row={}) {
  const bill = await Statement.create({...statement,...changes});
  await Transaction.create({...transaction,statementId:bill._id,...row});
  return bill;
}
beforeEach(async()=>{ await Statement.deleteMany({}); await Transaction.deleteMany({}); });
test('owner can trace the newest personal row to its reconciled statement without disclosing row details',async()=>{
  const bill = await add({rowKeys:[keyOf(transaction)]});
  await add({ledger:'corp'}, {date:'2026-01-23',ledger:'corp'});
  const result = await owner.read(input);
  expect(result.status).toBe('available');
  expect(result.data.sections.freshness).toMatchObject({
    latestTransactionDate:transaction.date,
    latestTransactionSource:{status:'reconciled',membership:'rowKeys',statementId:String(bill._id),
      periodStart:statement.periodStart,periodEnd:statement.periodEnd},
  });
  expect(result.producerEvidence.lastAttestedImportAt).toBeNull();
  expect(JSON.stringify(result)).not.toMatch(/private-|fileSha256|rowKeys":\[|amountCents|flowCents|transactionId|accountKey/);
  await expect(forAudience('household').read(input)).rejects.toMatchObject({code:'SOURCE_NOT_AVAILABLE'});
  // A changed link changes the selected source even though the transaction date is unchanged.
  await Statement.updateOne({_id:bill._id},{$set:{rowKeys:[]}});
  const next = await owner.read(result.nextReadArgs);
  expect(next.revision.token).not.toBe(result.revision.token);
  expect(next.data.sections.freshness.latestTransactionSource).toEqual({status:'unverified'});
});
test('no row is distinct from a legacy row identified by its owning statement',async()=>{
  await expect(latestPersonalEvidence()).resolves.toEqual({latestTransactionDate:null,latestTransactionSource:{status:'empty'}});
  const bill = await add();
  expect((await latestPersonalEvidence()).latestTransactionSource).toEqual({
    status:'reconciled',membership:'statementId',statementId:String(bill._id),
    periodStart:statement.periodStart,periodEnd:statement.periodEnd,
  });
  await Statement.deleteOne({_id:bill._id});
  expect((await latestPersonalEvidence()).latestTransactionSource).toEqual({status:'unverified'});
});
test.each([
  ['different ledger',{ledger:'corp'}],
  ['unreconciled',{status:'needs_review'}],
  ['different account',{accounts:[]}],
  ['stale membership',{rowKeys:[keyOf({...transaction,occurrence:2})]}],
  ['repeated membership',{rowKeys:[keyOf(transaction),keyOf(transaction)]}],
  ['invalid hash',{fileSha256:'invalid'}],
  ['wrong period',{periodEnd:'2026-01-04'}],
  ['impossible date',{periodEnd:'2026-02-30'}],
])('%s never supplies a statement reference',async(_,change)=>{
  await add(change);
  await expect(latestPersonalEvidence()).resolves.toEqual({latestTransactionDate:transaction.date,latestTransactionSource:{status:'unverified'}});
});
test('same-day ties follow the transaction list and never substitute an earlier verified row',async()=>{
  await add();
  await add({rowKeys:[]},{occurrence:2});
  expect((await latestPersonalEvidence()).latestTransactionSource).toEqual({status:'unverified'});
});

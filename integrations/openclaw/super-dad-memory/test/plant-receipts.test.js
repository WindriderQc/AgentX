import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordTool, recordRun } from '../harness.js';
import { continuityOperations } from '../continuity.js';

// #1707: a native Famille turn proves which published plant Core picked; Core
// shows its card only from a verified receipt of the same run.
test('get_plant is verified only for an available plant with a Core plant id, and keeps that id', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'agentx-plant-receipt-'));
  t.after(() => rm(workspace, { recursive: true }));
  const context = { agentId: 'main', sessionId: 'native-session', sessionKey: 'agent:main:household:direct:11111111-1111-4111-8111-111111111111',
    runId: 'resp_22222222-2222-4222-8222-222222222222' };
  const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  const plant = { id: '0123456789abcdef01234567', nickname: 'Gérard' };
  await recordTool(workspace, { toolName: 'agentx__get_plant', toolCallId: 'call-1', params: { query: 'Gérard' }, result: result({ status: 'available', plant }) },
    { ...context, toolCallId: 'call-1' });
  await recordTool(workspace, { toolName: 'agentx__get_plant', toolCallId: 'call-2', params: { query: 'le pothos' }, result: result({ status: 'ambiguous', choices: ['Gérard', 'Lili'] }) },
    { ...context, toolCallId: 'call-2' });
  await recordTool(workspace, { toolName: 'get_plant', toolCallId: 'call-3', params: { query: 'x' }, result: result({ status: 'available', plant: { id: '../../etc', nickname: 'x' } }) },
    { ...context, toolCallId: 'call-3' });
  await recordTool(workspace, { toolName: 'get_plant', toolCallId: 'call-4', params: { query: 'x' }, result: { isError: true } },
    { ...context, toolCallId: 'call-4' });
  await recordRun(workspace, { success: true }, { ...context, modelId: 'synthetic', modelProviderId: 'ollama' });
  const evidence = await continuityOperations({ workspace })({ operation: 'turn', sessionKey: context.sessionKey, runId: context.runId });
  const receipts = evidence.receipts.filter(row => /get_plant/.test(row.tool));
  assert.deepEqual(receipts.map(row => [row.status, row.plantId ?? null]), [
    ['verified', plant.id], ['unknown', null], ['unknown', null], ['failed', null]]);
  assert.ok(receipts.every(row => row.runId === context.runId));
  assert.equal(JSON.stringify(evidence).includes('Gérard'), false, 'Keep the plant names out of transient receipts');
});

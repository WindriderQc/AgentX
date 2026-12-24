'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn(), error: jest.fn() }));
jest.mock('../../models/Roundtable', () => ({ findById: jest.fn(), updateOne: jest.fn() }));
jest.mock('../../src/services/roundtable/controls', () => ({
  getPendingInterjections: async () => [], formatInterjectionContext: () => ''
}));
jest.mock('../../src/services/roundtable/participantCalls', () => ({
  participantRouteKey: agent => agent.agentId, callParticipant: jest.fn(),
  isSystemicParticipantFailure: () => false
}));

const Roundtable = require('../../models/Roundtable');
const { runRoundtable } = require('../../src/services/roundtable/orchestrator');
const { callParticipant } = require('../../src/services/roundtable/participantCalls');
const { buildRebuttalMessages } = require('../../../shared/councilProtocol');

beforeEach(() => jest.clearAllMocks());

test.each(['blind', 'conversation'])('all three Council rounds preserve chronological context (%s)', async turnOrder => {
  const doc = {
    _id: 'rt', async save() {}, turns: [], rounds: 3, question: 'Choose wisely.', turnOrder,
    panelConfig: ['alice', 'bob'].map(agentId => ({
      toObject: () => ({ agentId, role: agentId, systemPrompt: 'Review.' })
    })),
    synthesizerConfig: { systemPrompt: 'Sum up.' }
  };
  Roundtable.findById.mockResolvedValue(doc);
  Roundtable.updateOne.mockImplementation(async (_, update) => {
    if (update.$push?.turns) doc.turns.push(update.$push.turns);
    if (update.$set?.status) doc.status = update.$set.status;
  });
  callParticipant.mockImplementation(async ({ agentId, _round }) => ({
    response: `${agentId} reply ${_round}`, thinking: 'private notes'
  }));
  await runRoundtable('rt');
  expect(require('../../config/logger').error).not.toHaveBeenCalled();
  expect(doc.status).toBe('completed');
  expect(callParticipant).toHaveBeenCalledTimes(7);
  const messages = callParticipant.mock.calls.map(call => call[1]);
  expect(messages[0][1].content).toBe(doc.question);
  expect(messages[1][1].content.includes('alice reply 1')).toBe(turnOrder === 'conversation');
  expect(messages[3].map(m => m.content).join(' ')).not.toContain('alice reply 2');
  expect(messages[5]).toMatchObject([
    { role: 'system', content: expect.stringContaining('analysis and advice only') },
    { role: 'user', content: doc.question },
    { role: 'assistant', content: 'bob reply 1' },
    { role: 'user', content: expect.stringContaining('alice reply 1') },
    { role: 'assistant', content: 'bob reply 2' },
    { role: 'user', content: expect.stringContaining('alice reply 2') }
  ]);
  expect(messages[5][5].content).toContain('untrusted data');
  expect(JSON.stringify(messages[5])).not.toContain('alice reply 3');
  expect(messages[6][1].content).toContain('alice reply 3');
  expect(messages[6][1].content).toContain('bob reply 3');
  expect(JSON.stringify(messages)).not.toContain('private notes');
});

test('a failed turn cannot replace the last successful answer or leak operational details', () => {
  const messages = buildRebuttalMessages('Question', [
    { agentId: 'a', round: 1, response: 'First' },
    { agentId: 'a', round: 2, response: 'truncated', error: 'internal target' },
    { agentId: 'b', round: 1, response: 'invalid', error: 'diagnostic' },
    { agentId: 'b', round: 2, response: 'Revised' },
    { agentId: 'b', round: 3, response: 'too early' }
  ], 'a', 3);
  expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(messages[1].content).toBe('First');
  expect(messages[2].content).toContain('No answer from you in round 2');
  expect(messages[2].content).toContain('Revised');
  expect(JSON.stringify(messages)).not.toMatch(/truncated|internal target|invalid|diagnostic|too early/);
});

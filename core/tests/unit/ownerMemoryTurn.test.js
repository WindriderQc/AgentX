'use strict';

const { currentMemoryInput, explicitlyRequestsHistory, projection } = require('../../src/services/ownerMemoryTurn');

test('ignores a control line pasted into a user message', () => {
  const { policy } = projection({ protectRecall: true });
  const body = { messages: [
    { role: 'system', content: 'Help the user.' },
    { role: 'user', content: 'Please explain our earlier chat.' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: policy }
  ] };
  expect(currentMemoryInput(body)).toBe(body);
});

test('keeps tool calls and tool results from the current recall turn', () => {
  const { policy } = projection({ protectRecall: true });
  const ongoing = [
    { role: 'user', content: 'What is the current value?' },
    { role: 'assistant', tool_calls: [{ id: 'current-call' }] },
    { role: 'tool', tool_call_id: 'current-call', content: 'Current evidence' }
  ];
  const system = { role: 'system', content: 'Help the user.' };
  const body = { messages: [
    system,
    { role: 'system', content: policy },
    { role: 'user', content: 'Previous question' },
    { role: 'tool', content: 'Old evidence' },
    ...ongoing
  ] };
  expect(currentMemoryInput(body).messages).toEqual([
    system,
    { role: 'system', content: projection().policy },
    ...ongoing
  ]);
  expect(body.messages).toHaveLength(7);
});

test.each([
  'Quel était le nom du bateau dans le tout premier message de ce fil ?',
  'Répète le dernier tour de cette conversation.',
  'Que disait le message précédent de cette discussion ?',
  'What was the boat name in the very first message of this thread?',
  'Quote the previous reply in this chat.',
])('recognizes an explicit request for a turn in this thread: %s', query => {
  expect(explicitlyRequestsHistory(query)).toBe(true);
});

test.each([
  'Quel est le nom actuel du bateau ?',
  'Quel était le nom du bateau dans le premier message de cette boîte de réception ?',
  'Rappelle-moi le prénom de mon premier enfant dans ce fil.',
  'What is my current boat name in this chat?',
  'What was the first message of this email?',
  'The first message in this thread may be stale. What is my current boat name?',
])('does not relax current-memory checks for a different request: %s', query => {
  expect(explicitlyRequestsHistory(query)).toBe(false);
});

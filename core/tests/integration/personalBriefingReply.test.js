'use strict';

// Exercise the public MCP boundary and the real task store. The transport and
// the interpretation of the owner's reply are outside Core and are simulated.
const request = require('supertest');
const { app } = require('../../src/app');

const previousZone = process.env.PLANNING_TIME_ZONE;
let id = 0;
async function call(name, args = {}, expectedError = null) {
  const { body } = await request(app).post('/mcp').send({
    jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args }
  }).expect(200);
  if (expectedError) {
    expect(body.result).toMatchObject({ isError: true, structuredContent: { error: expectedError } });
  } else {
    expect(body.result.isError).not.toBe(true);
  }
  return body.result.structuredContent;
}

afterEach(() => {
  jest.useRealTimers();
  if (previousZone === undefined) delete process.env.PLANNING_TIME_ZONE;
  else process.env.PLANNING_TIME_ZONE = previousZone;
});

test('an explicit reply postpones the delivered focus once despite a new order and identical titles', async () => {
  // Freeze only Date. The MCP transport and MongoDB keep real timers.
  process.env.PLANNING_TIME_ZONE = 'America/Toronto';
  jest.useFakeTimers({ now: Date.parse('2026-12-14T12:30:00Z'), doNotFake: [
    'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate',
    'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'
  ] });
  const title = 'Vérifier le document';
  const task = { title, dueAt: '2026-12-14' };
  const first = await call('add_personal_task', { ...task, priority: 2 });
  const second = await call('add_personal_task', { ...task, priority: 3 });
  const delivered = await call('personal_briefing');
  expect(delivered.lines.slice(1, 3)).toEqual([
    `Aujourd'hui : #${first.id} ${title}`, `Aujourd'hui : #${second.id} ${title}`
  ]);
  expect(delivered.lines[3]).toContain(`Pour la tâche #${first.id} (v0)`);
  expect(delivered.focus).toMatchObject({
    id: first.id, revision: 0, timeZone: 'America/Toronto', dueDate: task.dueAt
  });

  // Another task takes priority after delivery. A new brief would target the wrong one.
  const promoted = await call('update_personal_task', { ref: second.id, revision: second.revision, priority: 1 });
  const current = await call('personal_briefing');
  expect(current.focus).toMatchObject({ id: second.id, revision: 1 });

  // Simulated interpretation of "reporte cette tâche à demain" at 21:00 local
  // on Monday. The UTC calendar already says Tuesday.
  jest.setSystemTime(new Date('2026-12-15T02:00:00Z'));
  const reply = { ref: delivered.focus.id, revision: delivered.focus.revision, dueAt: '2026-12-15' };
  const updated = await call('update_personal_task', reply);
  expect(updated).toMatchObject({
    id: first.id, revision: 1, dueDate: reply.dueAt, dueAt: '2026-12-16T04:59:59.999Z', lane: 'upcoming'
  });
  await call('update_personal_task', reply, 'SECRETARY_EDIT_CONFLICT');
  await call('update_personal_task', { ...reply, dueAt: '2026-12-18' }, 'SECRETARY_EDIT_CONFLICT');
  const listed = await call('list_personal_tasks');
  expect(listed.tasks).toHaveLength(2);
  expect(listed.tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: first.id, dueLocal: 'mardi 15 décembre', dueAt: updated.dueAt, revision: 1 }),
    expect.objectContaining({ id: second.id, dueLocal: 'lundi 14 décembre', dueAt: promoted.dueAt, revision: 1 })
  ]));

  jest.setSystemTime(new Date('2026-12-15T12:30:00Z'));
  const next = await call('personal_briefing');
  expect(next.focus).toMatchObject({ id: first.id, revision: 1, dueDate: reply.dueAt, lane: 'today' });
  expect(next.counts).toMatchObject({ dueToday: 1, overdue: 1 });

  // A late "done" on the earlier message must not complete the rescheduled task.
  await call('complete_personal_task', { ref: first.id, revision: delivered.focus.revision }, 'SECRETARY_EDIT_CONFLICT');
  await call('complete_personal_task', { ref: title, revision: next.focus.revision }, 'SECRETARY_REF_REQUIRED');
  const done = { ref: next.focus.id, revision: next.focus.revision };
  const receipt = await call('complete_personal_task', done);
  expect(receipt).toMatchObject({ alreadyDone: false, task: { id: first.id, status: 'done' } });
  await call('complete_personal_task', done, 'SECRETARY_EDIT_CONFLICT');
  const final = await call('personal_briefing');
  expect(final.focus.id).toBe(second.id);
  expect(final.counts.open).toBe(1);
});

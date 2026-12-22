'use strict';

const { randomUUID } = require('node:crypto');
const native = require('../../src/services/agentConsultationService');
const { consult, prepare } = require('../../src/services/pipelineBriefPlanning');

test('the same saved planning request across channels creates one native turn and survives a restart', async () => {
  const profile = { profile: 'leadx', access: 'read', url: 'http://lead.invalid', token: 'synthetic-lead' };
  const prepared = prepare({ brief: 'Offline test of an unspecified path.' });
  const requestId = randomUUID();
  const request = { action: 'request', requestId }, status = { action: 'status', requestId };
  const answer = 'Which source file needs to change?';
  const run_id = 'run_planner';
  const fetchImpl = jest.fn(async (url, opts) => {
    if (opts.method === 'POST' && url === profile.url + '/v1/runs') return Response.json({ run_id });
    if (opts.method === 'GET' && url.endsWith('/events')) return new Response('data: {"event":"run.completed"}\n\n');
    if (opts.method === 'GET' && url.endsWith('/' + run_id)) return Response.json({ run_id, status: 'completed', completed: true, output: answer });
    throw new Error('Unexpected call');
  });
  const env = { AGENTX_TEAM_HERMES_JSON: JSON.stringify({ leadx: profile }), HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
  const original = process.env.AGENTX_TEAM_HERMES_JSON;
  process.env.AGENTX_TEAM_HERMES_JSON = env.AGENTX_TEAM_HERMES_JSON;
  const service = () => native.createConsultations({ env, fetchImpl, recordUsage: jest.fn() });
  const operate = jest.spyOn(native, 'operate').mockImplementation(service().operate);
  try {
    await Promise.all([consult(prepared, request), consult(prepared, request)]);
    const result = await consult(prepared, status);
    expect(result).toMatchObject({ member: 'leadx', requestId, runId: run_id, state: 'completed', answer, issue: expect.any(String) });
    expect(result).not.toHaveProperty('plan');
    operate.mockImplementation(service().operate);
    expect(await consult(prepared, status)).toEqual(result);
    expect(await consult(prepared, request)).toEqual(result);
    await expect(consult(prepare({ brief: 'Different scope.' }), request)).rejects.toMatchObject({ code: 'CONSULTATION_ID_CONFLICT' });
    const launches = fetchImpl.mock.calls.filter(([, opts]) => opts.method === 'POST');
    expect(launches).toHaveLength(1);
    expect(JSON.parse(launches[0][1].body)).toEqual({ input: [{ role: 'user', content: prepared.question }], instructions: '' });
  } finally {
    operate.mockRestore();
    if (original === undefined) delete process.env.AGENTX_TEAM_HERMES_JSON;
    else process.env.AGENTX_TEAM_HERMES_JSON = original;
  }
});

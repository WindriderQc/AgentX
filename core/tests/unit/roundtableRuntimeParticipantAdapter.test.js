'use strict';

const {
  buildRuntimePrompt,
  callRuntimeParticipant,
  validateRuntimeConfiguration,
} = require('../../src/services/roundtable/runtimeParticipantAdapter');

describe('roundtable Codex participant bridge', () => {
  test('builds a bounded advisory prompt', () => {
    const prompt = buildRuntimePrompt(
      [{ role: 'user', content: 'Evaluate the proposal.' }],
      { agentId: 'reviewer', role: 'Reviewer' }
    );
    expect(prompt).toContain('advisory only');
    expect(prompt).toContain('do not execute commands');
    expect(prompt).toContain('Do not reveal hidden chain-of-thought');
    expect(prompt).toContain('[USER]\nEvaluate the proposal.');
  });

  test('keeps the guard when a long transcript is truncated', () => {
    const prompt = buildRuntimePrompt(
      [{ role: 'user', content: 'x'.repeat(40000) }],
      { agentId: 'reviewer', role: 'Reviewer' }
    );
    expect(prompt).toContain('advisory only');
    expect(prompt.length).toBeLessThanOrEqual(30000);
  });

  test('uses only the server-configured Codex bridge URL', async () => {
    let requestedUrl;
    const result = await callRuntimeParticipant(
      { runtime: 'codex', agentId: 'codex-reviewer', role: 'Codex', runtimeConfig: { sessionKey: 'rt-2' } },
      [{ role: 'user', content: 'Review this design.' }],
      { roundtableId: 'rt-2', round: 1, timeoutMs: 5000 },
      {
        env: {
          ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: 'true',
          ROUNDTABLE_CODEX_BRIDGE_URL: 'http://codex-bridge.internal/turn',
          ROUNDTABLE_CODEX_BRIDGE_TOKEN: 'private-token',
        },
        fetchImpl: async (url, options) => {
          requestedUrl = url;
          expect(options.headers.Authorization).toBe('Bearer private-token');
          return { ok: true, json: async () => ({ response: 'Looks sound.', sessionId: 's-1' }) };
        },
      }
    );
    expect(requestedUrl).toBe('http://codex-bridge.internal/turn');
    expect(result).toEqual(expect.objectContaining({ response: 'Looks sound.', runtimeRef: 's-1', error: null }));
  });

  test('fails closed for unsupported runtimes and disabled bridges', async () => {
    const unsupported = await callRuntimeParticipant(
      { runtime: 'external-runtime', agentId: 'external', role: 'External' },
      [{ role: 'user', content: 'Discuss.' }],
      { roundtableId: 'rt-3', round: 1, timeoutMs: 5000 },
      { env: {} }
    );
    expect(unsupported.error).toContain('Unsupported runtime participant');

    expect(() => validateRuntimeConfiguration([{ runtime: 'codex' }], {}))
      .toThrow('Runtime participants are disabled');
  });

  test('requires an HTTP(S) Codex bridge', () => {
    expect(() => validateRuntimeConfiguration([{ runtime: 'codex' }], {
      ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: 'true',
      ROUNDTABLE_CODEX_BRIDGE_URL: 'file:///tmp/not-allowed',
    })).toThrow('http or https');
    expect(validateRuntimeConfiguration([{ runtime: 'codex' }], {
      ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: 'true',
      ROUNDTABLE_CODEX_BRIDGE_URL: 'https://codex.example/turn',
    })).toBe(true);
  });
});

describe('roundtable OpenClaw agent participants', () => {
  const { finalOpenClawText, listOpenClawAgents } = require('../../src/services/roundtable/runtimeParticipantAdapter');
  const env = { ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: 'true', OPENCLAW_GATEWAY_URL: 'ws://gateway.invalid:18789', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' };
  const completed = (text) => ({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Je vérifie.' }] },
    { type: 'function_call', name: 'read' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
  ] });

  test('seats a named agent in a session dedicated to this Council and keeps its final answer', async () => {
    const calls = [];
    const fetchImpl = async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => completed('Deux factures attendent.') }; };
    const result = await callRuntimeParticipant({ agentId: 'secretary', role: 'Secrétaire', runtime: 'openclaw' },
      [{ role: 'user', content: 'Quelles dépenses surveiller?' }], { roundtableId: '6ac0abc', round: 1, timeoutMs: 5000 }, { env, fetchImpl });
    expect(result).toMatchObject({ response: 'Deux factures attendent.', error: null, runtime: 'openclaw',
      target: 'openclaw://secretary', runtimeRef: 'agent:secretary:roundtable:6ac0abc' });
    expect(calls[0].url).toBe('http://gateway.invalid:18789/v1/responses');
    expect(calls[0].options.headers).toMatchObject({ Authorization: 'Bearer synthetic-token', 'x-openclaw-session-key': 'agent:secretary:roundtable:6ac0abc' });
    const body = JSON.parse(calls[0].options.body);
    expect(body).toMatchObject({ model: 'openclaw/secretary', stream: false });
    expect(body.instructions).toContain('advisory only');
    expect(body.input[0].content).toContain('Quelles dépenses surveiller?');
  });

  test('an unfinished run or an invalid agent id is a participant error, not an answer', async () => {
    expect(() => finalOpenClawText({ status: 'incomplete', output: [] })).toThrow('OpenClaw run ended incomplete');
    const fetchImpl = async () => ({ ok: true, json: async () => ({ status: 'failed' }) });
    const failed = await callRuntimeParticipant({ agentId: 'secretary', runtime: 'openclaw' }, [], { roundtableId: 'x', timeoutMs: 5000 }, { env, fetchImpl });
    expect(failed.response).toBe('');
    expect(failed.error).toContain('OpenClaw run ended failed');
    expect(() => validateRuntimeConfiguration([{ agentId: 'Not An Agent', runtime: 'openclaw' }], env)).toThrow('OpenClaw agent id');
    expect(() => validateRuntimeConfiguration([{ agentId: 'secretary', runtime: 'openclaw' }], { ...env, OPENCLAW_GATEWAY_TOKEN: '' })).toThrow('OPENCLAW_GATEWAY_TOKEN');
    expect(validateRuntimeConfiguration([{ agentId: 'secretary', runtime: 'openclaw' }], env)).toBe(true);
  });

  test('a seated agent waits for its own brain instead of a busy-host fallback, whoever it is', async () => {
    const { strictModel } = require('../../src/services/roundtable/runtimeParticipantAdapter');
    const strictEnv = { ...env, OPENCLAW_GATEWAY_URL: 'http://gateway-strict.invalid:18789',
      ROUNDTABLE_OPENCLAW_STRICT_PROVIDERS: JSON.stringify({ 'agentx-conversation': 'ollama' }) };
    expect(strictModel('agentx-conversation/model-a:27b', strictEnv)).toBe('ollama/model-a:27b');
    expect(strictModel('ollama/model-a:27b', strictEnv)).toBeNull();
    expect(strictModel('agentx-conversation/model-a', env)).toBeNull();
    expect(strictModel('agentx-conversation/model-a', { ROUNDTABLE_OPENCLAW_STRICT_PROVIDERS: 'not json' })).toBeNull();
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, headers: options.headers });
      if (String(url).endsWith('/api/nestor/continuity')) return { ok: true, json: async () => ({ authority: 'openclaw.nestor', agents: [
        { id: 'secretary', name: 'Secretary', model: 'agentx-conversation/model-a:27b' }, { id: 'leadx', name: 'LeadX', model: 'ollama/model-a:27b' }] }) };
      return { ok: true, json: async () => completed('Answer.') };
    };
    for (const agentId of ['secretary', 'leadx', 'secretary']) {
      await callRuntimeParticipant({ agentId, runtime: 'openclaw' }, [], { roundtableId: 'x', timeoutMs: 5000 }, { env: strictEnv, fetchImpl });
    }
    const turns = calls.filter((call) => String(call.url).endsWith('/v1/responses'));
    expect(turns.map((call) => call.headers['x-openclaw-model'])).toEqual(['ollama/model-a:27b', undefined, 'ollama/model-a:27b']);
    // The catalog is read once, not once per turn.
    expect(calls.filter((call) => String(call.url).endsWith('/api/nestor/continuity'))).toHaveLength(1);
  });

  test('the roster comes from the gateway, never offers the family agent, and is empty when runtimes are off', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ authority: 'openclaw.nestor', agents: [
      { id: 'main', name: 'Main' }, { id: 'secretary', name: 'Secrétaire' }, { id: 'family', name: 'Nestor Famille' }, { id: 'Bad Id' }] }) });
    expect(await listOpenClawAgents(env, fetchImpl)).toEqual([{ id: 'main', name: 'Main', model: '' }, { id: 'secretary', name: 'Secrétaire', model: '' }]);
    expect(await listOpenClawAgents({ ...env, ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: '' }, fetchImpl)).toEqual([]);
    expect(await listOpenClawAgents(env, async () => { throw new Error('down'); })).toEqual([]);
  });
});

describe('Hermes read-only Council seats', () => {
  const { listHermesAgents } = require('../../src/services/roundtable/runtimeParticipantAdapter');
  const { normalizePanel, normalizeSynthesizer } = require('../../src/services/roundtable/panelConfig');
  const env = { AGENTX_OPENCLAW_RETIRED: 'true', ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED: 'true',
    AGENTX_TEAM_HERMES_JSON: JSON.stringify({
      main: { profile: 'main', url: 'http://main.invalid', token: 'secret1', access: 'read' },
      secretary: { profile: 'secretary', url: 'http://secretary.invalid', token: 'secret2', access: 'read' },
      cloudx: { profile: 'cloudx', url: 'http://cloud.invalid', token: 'secret3' }
    }) };
  const seat = { agentId: 'secretary', runtime: 'hermes' };
  test('the panel and chair can only use enabled, read-only equivalents', () => {
    const panel = normalizePanel([seat]);
    const chair = normalizeSynthesizer({ runtime: 'hermes', agentId: 'main' }, panel);
    expect(validateRuntimeConfiguration([...panel, chair], env)).toBe(true);
    expect(() => normalizeSynthesizer(seat, panel)).toThrow('does not sit');
    expect(listHermesAgents(env).map(agent => agent.id).sort()).toEqual(['main', 'secretary']);
    expect(listHermesAgents({ ...env, AGENTX_OPENCLAW_RETIRED: 'false' })).toEqual([]);
    expect(listHermesAgents({ ...env, HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' })).toEqual([]);
    expect(() => validateRuntimeConfiguration([{ ...seat, agentId: 'cloudx' }], env)).toThrow('Read-only');
  });
  test('one discussion and round bind a stable consultation and require its precise receipt', async () => {
    const consult = jest.fn(async input => ({ requestId: input.requestId, runtime: 'hermes', profile: 'secretary',
      member: 'secretary', access: 'read', ...(input.action === 'request' ? {state: 'dispatching'}
        : {state: 'completed', runId: 'run_bound', answer: 'Advisory', evidence: { runId: 'run_bound', authority: 'hermes/secretary' }}) }));
    const turn = round => callRuntimeParticipant(seat, [{ role: 'user', content: 'x'.repeat(9000) + 'Question' }],
      { roundtableId: 'council-a', round }, { env, consult });
    expect(await turn(1)).toMatchObject({ response: 'Advisory', runtime: 'hermes', runtimeRef: 'run_bound' });
    expect(consult.mock.calls[0][0].question).toContain('advisory only');
    expect(consult.mock.calls[0][0].question).toHaveLength(8000);
    expect(consult.mock.calls[0][0].question).toMatch(/Question$/);
    expect(consult.mock.calls[1][0]).toEqual({ action: 'status', requestId: consult.mock.calls[0][0].requestId });
    expect(consult.mock.calls[0][1]).toEqual(consult.mock.calls[1][1]);
    await turn(1);
    await turn(2);
    expect(consult.mock.calls[0][0].requestId).toBe(consult.mock.calls[2][0].requestId);
    expect(consult.mock.calls[0][0].requestId).not.toBe(consult.mock.calls[4][0].requestId);
    consult.mockResolvedValueOnce({state: 'completed', answer: 'wrong receipt'});
    expect((await turn(3)).response).toBe('');
    expect(consult).toHaveBeenCalledTimes(7);
  });
});

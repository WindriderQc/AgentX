'use strict';
const { randomUUID } = require('node:crypto');
const { forSurface } = require('../../src/services/surfaceConversationService');
const { createConsultations } = require('../../src/services/agentConsultationService');
const { describeRoutes, selectRoute } = require('../../src/services/agentConsultationRoutes');
const { handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
const conversations = forSurface('agent-consultations');
const profile = { profile: 'reviewer', url: 'http://review.fixture', token: 'synthetic-private' };
const configured = (spec = profile, member = 'reviewer') => ({ AGENTX_TEAM_HERMES_JSON: JSON.stringify({ [member]: spec }) });
const request = () => ({ requestId: randomUUID(), action: 'request', member: 'reviewer', question: 'Check synthetic diff.' });
const status = ({ requestId }) => ({ requestId, action: 'status' });
const run_id = 'run_fixture';
const receipt = { run_id, status: 'completed', output: 'Subtracts instead of adding.', completed: true,
  runtime: { model: '', provider: '' }, usage: { input_tokens: 12, output_tokens: 6 } };
function fixture({ accept = () => Response.json({ run_id }), observe = () => Response.json(receipt),
  events = () => new Response('data: {"event":"run.completed"}\n\n') } = {}) {
  const fetchImpl = jest.fn(async (url, options) => {
    if (options.method === 'POST' && url.endsWith('/v1/runs')) return accept();
    if (options.method === 'GET' && url.endsWith('/events')) return events();
    if (options.method === 'GET' && url.endsWith('/' + run_id)) return observe();
    throw new Error('unexpected native request');
  });
  const native = jest.fn();
  const service = (env = configured()) => createConsultations({ conversations, env, fetchImpl, execute: native, observe: native });
  return { service, fetchImpl, native };
}

test('one native run and canonical answer despite concurrent delivery, removal and repeated status', async () => {
  const { service, fetchImpl, native } = fixture({ events: () => new Response(
    'data: {"event":"tool.completed","tool":"read","output":"ignored","run_id":"run_fixture"}\n\n') });
  const input = request(), first = service();
  const rows = await Promise.all(Array.from({ length: 4 }, () => first.operate(input)));
  const result = await first.operate(status(input));
  expect(result).toMatchObject({ state: 'completed', member: 'reviewer', profile: 'reviewer', runtime: 'hermes',
    runId: run_id, answer: receipt.output, evidence: { authority: 'hermes/reviewer', runId: run_id,
      receipts: [{ tool: 'read', status: 'completed', authority: 'hermes', runId: run_id }] } });
  expect(result.sessionKey).toBe('agentx:consult:reviewer:' + rows[0].sessionId);
  expect(new Set(rows.map(row => row.sessionId)).size).toBe(1);
  const stored = await conversations.getSession({ sessionId: result.sessionId });
  expect(stored.turnCount).toBe(1);
  expect(JSON.stringify([stored, result])).not.toMatch(/synthetic-private|review\.fixture|ignored/);
  expect(await service({}).operate(input)).toEqual(result);
  await expect(service().operate({ ...input, member: 'main' })).rejects.toMatchObject({ code: 'CONSULTATION_ID_CONFLICT' });
  expect(fetchImpl.mock.calls.map(([url, o]) => [url, o.method])).toEqual([
    [profile.url + '/v1/runs', 'POST'], [profile.url + '/v1/runs/' + run_id + '/events', 'GET'],
    [profile.url + '/v1/runs/' + run_id, 'GET'] ]);
  const options = fetchImpl.mock.calls[0][1];
  expect(options.headers).toMatchObject({ Authorization: 'Bearer ' + profile.token, 'X-Hermes-Session-Key': result.sessionKey,
    'Idempotency-Key': expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.parse(options.body).input).toEqual([{ role: 'user', content: input.question }]);
  expect(native).not.toHaveBeenCalled();
});

test('owner consultation under explicit-input mode sends only the supplied question to the independent profile', async () => {
  const { service, fetchImpl, native } = fixture();
  const env = { ...configured(), HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
  const input = request();
  const client = service(env);
  await client.operate(input);
  expect(await client.operate(status(input))).toMatchObject({ state: 'completed', runtime: 'hermes', answer: receipt.output });
  expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
    input: [{ role: 'user', content: input.question }], instructions: ''
  });
  expect(native).not.toHaveBeenCalled();
  await expect(client.operate({ ...request(), member: 'main' })).rejects.toMatchObject({
    code: 'HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED'
  });
});

test('a lost acknowledgement is never resubmitted, stopped, or sent to a different collaborator', async () => {
  const { service, fetchImpl, native } = fixture({ accept() { throw new Error('connection lost'); } });
  const input = request(), first = service();
  await first.operate(input);
  expect(await first.operate(status(input))).toMatchObject({ state: 'uncertain', runId: null });
  expect(await service({}).operate(input)).toMatchObject({ state: 'uncertain', runId: null });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(native).not.toHaveBeenCalled();
});

test('a restart after disconnect only observes the exact run on its original route', async () => {
  let answer = { run_id, status: 'running' };
  const { service, fetchImpl, native } = fixture({ events() { throw new Error('disconnected'); }, observe: () => Response.json(answer) });
  const input = { ...request(), member: 'leadx' }, original = configured(profile, 'leadx'), first = service(original);
  await first.operate(input);
  expect(await first.operate(status(input))).toMatchObject({ state: 'running', runId: run_id });
  fetchImpl.mockClear();
  for (const env of [{}, configured({ ...profile, url: 'http://changed.fixture' }, 'leadx'),
    configured({ ...profile, profile: 'another' }, 'leadx')]) {
    expect(await service(env).operate(input)).toMatchObject({ state: 'uncertain', runId: run_id, runtime: 'hermes' });
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  answer = { ...receipt, run_id: 'run_other' };
  expect((await service(original).operate(status(input))).answer).toBeUndefined();
  answer = receipt;
  expect(await service(original).operate(status(input))).toMatchObject({ state: 'completed', answer: receipt.output });
  expect(fetchImpl.mock.calls.map(([url, o]) => [url, o.method])).toEqual(Array(2).fill([profile.url + '/v1/runs/' + run_id, 'GET']));
  expect(native).not.toHaveBeenCalled();
});

test.each([
  [{ status: 'failed', completed: false, partial: true }, 'native_failed'],
  [{ status: 'interrupted', partial: true }, 'native_interrupted'],
  [{ output: 'z'.repeat(16001) }, 'native_output_too_large']
])('a terminal non-deliverable result is final and never returned as an answer (%#)', async (patch, reason) => {
  const { service, fetchImpl } = fixture({ observe: () => Response.json({ ...receipt, ...patch }) });
  const input = request(), first = service();
  await first.operate(input);
  const result = await first.operate(status(input));
  expect(result).toMatchObject({ runId: run_id, state: 'failed', reason });
  expect(result.answer).toBeUndefined();
  expect(await service({}).operate(input)).toEqual(result);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

test('configuration and protected-source errors prevent dispatch, even with an installed OpenClaw role', async () => {
  const { service, native, fetchImpl } = fixture();
  for (const env of [{}, { AGENTX_TEAM_HERMES_JSON: '{' }, configured({ ...profile, url: 'file:///private' }),
    { ...configured(), HOUSEHOLD_HERMES_URL: profile.url + '/' }, { ...configured(), HOUSEHOLD_HERMES_TOKEN: profile.token },
    { ...configured(), HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' }]) {
    await expect(service(env).operate(request())).rejects.toThrow();
  }
  expect(() => selectRoute(configured({ ...profile, token: '' }, 'main'), 'main')).toThrow();
  expect(native).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('owner discovery and team view show the optional role without leaking any connection details', async () => {
  const saved = process.env.AGENTX_TEAM_HERMES_JSON;
  const tool = async () => (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    .result.tools.find(item => item.name === 'consult_team');
  try {
    delete process.env.AGENTX_TEAM_HERMES_JSON;
    expect((await tool()).inputSchema.properties.member.enum).not.toContain('reviewer');
    process.env.AGENTX_TEAM_HERMES_JSON = configured().AGENTX_TEAM_HERMES_JSON;
    expect((await tool()).inputSchema.properties.member.enum).toContain('reviewer');
    expect(describeRoutes()).toContainEqual({ member: 'reviewer', runtime: 'hermes', profile: 'reviewer', configured: true });
    expect(JSON.stringify([await tool(), describeRoutes()])).not.toMatch(/synthetic-private|review\.fixture/);
    process.env.AGENTX_TEAM_HERMES_JSON = '{';
    expect((await tool()).description).toContain('unavailable');
  } finally {
    if (saved === undefined) delete process.env.AGENTX_TEAM_HERMES_JSON;
    else process.env.AGENTX_TEAM_HERMES_JSON = saved;
  }
});

test('owner discovery advertises native Main workflows only on its configured OpenClaw route', async () => {
  const env = jest.replaceProperty(process, 'env', { ...process.env });
  const discover = async () => (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    .result.tools.find(item => item.name === 'consult_team');
  try {
    delete process.env.AGENTX_TEAM_HERMES_JSON;
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    expect((await discover()).description).not.toMatch(/Web reading|coding delegation/);
    process.env.OPENCLAW_GATEWAY_URL = 'http://native.fixture';
    process.env.OPENCLAW_GATEWAY_TOKEN = 'native-private';
    const native = await discover();
    expect(native.description).toContain('Web reading and coding delegation');

    for (const access of ['read', undefined]) {
      process.env.AGENTX_TEAM_HERMES_JSON = configured({ ...profile, profile: 'main', access }, 'main').AGENTX_TEAM_HERMES_JSON;
      const hermes = await discover();
      expect(hermes.inputSchema).toEqual(native.inputSchema);
      expect(hermes.description).toContain('Ask main to assess the supplied context');
      expect(hermes.description).not.toMatch(/SuperDad|Web reading|coding delegation/);
      expect(hermes.description.includes('Read-only consultations for main')).toBe(access === 'read');
      expect(JSON.stringify(hermes)).not.toMatch(/native-private|synthetic-private|\.fixture/);
    }
    delete process.env.AGENTX_TEAM_HERMES_JSON;
    expect(await discover()).toEqual(native);
  } finally {
    env.restore();
  }
});

test('the operator selects a read-only specialist and Core snapshots the declared access', async () => {
  const { service, native } = fixture();
  const spec = { ...profile, profile: 'comptable', access: 'read' };
  const env = configured(spec, 'comptable');
  const input = { ...request(), member: 'comptable' };
  const dedicated = service({ ...env, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' });
  const route = selectRoute(env, input.member);
  expect(describeRoutes(env)).toContainEqual({ member: 'comptable', profile: 'comptable', configured: true, runtime: 'hermes', access: 'read' });
  expect(route.routeId).not.toBe(selectRoute(configured({ ...spec, access: undefined }, input.member), input.member).routeId);
  expect(() => selectRoute(configured({ ...spec, access: 'write' }, input.member), input.member)).toThrow();
  expect(await dedicated.operate(input)).toMatchObject({ access: 'read', member: 'comptable', runtime: 'hermes' });
  expect(await dedicated.operate(status(input))).toMatchObject({ access: 'read', state: 'completed' });
  expect(await service({}).operate(input)).toMatchObject({ access: 'read', runtime: 'hermes', state: 'completed' });
  expect(native).not.toHaveBeenCalled();
});

test('owner discovery lists read-only consultations explicitly and keeps their keys private', async () => {
  const saved = process.env.AGENTX_TEAM_HERMES_JSON;
  try {
    process.env.AGENTX_TEAM_HERMES_JSON = JSON.stringify({
      comptable: { ...profile, profile: 'comptable', access: 'read' },
      secretary: { ...profile, token: 'other-private', url: 'http://other.fixture', profile: 'secretary', access: 'read' }
    });
    const tools = (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
    const team = tools.find(t => t.name === 'consult_team');
    expect(team.description).toContain('Read-only consultations for secretary, comptable');
    expect(team.description).not.toContain('Gmail/actions');
    expect(JSON.stringify(team)).not.toMatch(/other-private|synthetic-private|\.fixture/);
  } finally {
    if (saved === undefined) delete process.env.AGENTX_TEAM_HERMES_JSON;
    else process.env.AGENTX_TEAM_HERMES_JSON = saved;
  }
});

test.each([
  [undefined, undefined],
  [{ provider: '', model: null }, undefined],
  [{ provider: 'custom', model: 'agentx-primary', token: profile.token, baseUrl: profile.url, fallback: true },
    { provider: 'custom', model: 'agentx-primary' }],
  [{ model: 'vendor/fixture:local', provider: { name: 'private' } }, { model: 'vendor/fixture:local' }],
  [{ provider: 'custom', model: 'https://private.fixture' }, { provider: 'custom' }],
  [{ provider: profile.token, model: 'sk-private-credential' }, undefined],
  [{ provider: 'github_pat_private', model: 'vendor/github_pat_private' }, undefined],
  [{ provider: 'private', credentials: { apiKey: 'private' }, model: 'known' }, { model: 'known' }],
  [{ provider: 'valid', model: 'vendor/private', access_token: 'private' }, { provider: 'valid' }]
])('Hermes evidence projects only observed identifiers from a completed receipt (%#)', async (runtime, expected) => {
  const { service } = fixture({ observe: () => Response.json({ ...receipt, usage: undefined, runtime }) });
  const input = request(), client = service();
  await client.operate(input);
  const result = await client.operate(status(input));
  expect(result.state).toBe('completed');
  expect(result.evidence.runtime).toEqual(expected);
  expect(JSON.stringify(result)).not.toMatch(/private|review\.fixture|baseUrl|fallback/);
  expect(await service({}).operate(status(input))).toEqual(result);
});

test('CloudX dispatch requires a live budget grant while the original result remains readable', async () => {
  const runtime = { provider: 'fixture-cloud', model: 'vendor/reasoning' };
  const { service, fetchImpl } = fixture({ observe: () => Response.json({ ...receipt, runtime, usage: undefined }) });
  const client = service(configured({ ...profile, profile: 'cloudx' }, 'cloudx'));
  const operate = jest.spyOn(require('../../src/services/agentConsultationService'), 'operate').mockImplementation(client.operate);
  const budget = jest.spyOn(require('../../src/services/mcpSkillBus'), 'callTool');
  const call = async args => (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'consult_team', arguments: args } })).result;
  const input = { ...request(), member: 'cloudx' };
  try {
    for (const gate of [{ isError: true }, {}, { structuredContent: { escalation: { cloud_allowed: false } } }]) {
      budget.mockResolvedValueOnce(gate);
      expect(await call(input)).toMatchObject({ isError: true, structuredContent: { error: 'CLOUD_DELEGATION_NOT_ADMITTED' } });
    }
    budget.mockRejectedValueOnce(new Error('budget unreachable'));
    expect(await call(input)).toMatchObject({ isError: true, structuredContent: { error: 'OWNER_TOOL_UNAVAILABLE' } });
    expect(operate).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    budget.mockResolvedValueOnce({ structuredContent: { escalation: { cloud_allowed: true } } });
    expect(await call(input)).toMatchObject({ isError: false, structuredContent: { state: 'dispatching', runtime: 'hermes' } });
    expect(budget).toHaveBeenCalledWith({ name: 'get_escalation_recommendation', arguments: {} });
    budget.mockClear().mockResolvedValue({ structuredContent: { escalation: { cloud_allowed: false } } });
    const reply = await call(status(input));
    expect(reply).toMatchObject({ isError: false, structuredContent: { state: 'completed', member: 'cloudx',
      requestId: input.requestId, runId: run_id, runtime: 'hermes', evidence: { runtime } } });
    expect(budget).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  } finally {
    budget.mockRestore();
    operate.mockRestore();
  }
});

const reader = { ...profile, profile: 'observer', names: ['Observer', 'Test Reader'], access: 'read', expertise: 'test observations' };
test('an installed reader is discoverable and callable only on the owner bus, with an isolated run per delegation', async () => {
  const config = configured(reader, 'observer');
  const env = jest.replaceProperty(process, 'env', { ...process.env, ...config });
  const { service, fetchImpl } = fixture();
  const client = service(config);
  const call = async args => (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'consult_team', arguments: args } }, { consult_team: client.operate })).result;
  try {
    const list = await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tool = list.result.tools.find(item => item.name === 'consult_team');
    expect(tool.inputSchema.properties.member.enum).toContain('observer');
    expect(tool.description).toContain('test observations');
    const input = { ...request(), member: 'observer', question: 'What changed since yesterday?' };
    expect((await call(input)).structuredContent.state).toBe('dispatching');
    const done = (await call(status(input))).structuredContent;
    expect(done).toMatchObject({ state: 'completed', access: 'read', member: 'observer', answer: receipt.output });
    expect(await service(config).operate(input)).toEqual(done);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).input).toEqual([{ role: 'user', content: input.question }]);
    expect((await call({ ...input, requestId: randomUUID(), sessionId: 'personal' })).isError).toBe(true);
    const second = { ...input, requestId: randomUUID() };
    expect((await call(second)).structuredContent.sessionKey).not.toBe(done.sessionKey);
    await call(status(second));
  } finally { env.restore(); }
});

test('untrusted aliases and shared reader bindings fail closed', () => {
  for (const patch of [{ profile: 'family' }, { names: ['Observer', 'main'] }, { names: ['Observer', 'Nestor'] }, { access: 'write' }, { names: [] },
    { names: ['Observer', 'use <command>'] }, { expertise: 'bad\ntext' }]) {
    expect(describeRoutes(configured({ ...reader, ...patch }, 'observer'))).toEqual([]);
  }
  expect(describeRoutes({ ...configured(reader, 'observer'), HOUSEHOLD_FAMILY_HERMES_URL: reader.url })).toEqual([]);
  expect(describeRoutes({ ...configured(reader, 'observer'), HOUSEHOLD_FAMILY_HERMES_TOKEN: reader.token })).toEqual([]);
});

test('direct addressing keeps memory private to the chat, resumes after restart and never captures a delegation', async () => {
  const { privateReader } = require('../../surfaces/household/private-reader');
  const env = { ...configured(reader, 'observer'), HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
  const { service, fetchImpl } = fixture();
  const spy = jest.spyOn(require('../../src/services/agentConsultationService'), 'operate').mockImplementation(service(env).operate);
  const input = { env, ownerScreen: true, childSafe: false, backend: 'hermes', turnId: 'first',
    session: { sessionId: 'chat', packId: 'personal_operator', scopeId: 'personal' }, text: 'Observer, my printer disappeared?' };
  try {
    expect(privateReader({ ...input, text: 'Nestor, ask Observer what changed.' })).toBeNull();
    expect(() => privateReader({ ...input, childSafe: true })).toThrow();
    expect(() => privateReader({ ...input, attachmentIds: ['private'] })).toThrow();
    const answer = await privateReader(input).answer();
    expect(answer.continuity.sessionKey).toMatch(/^agentx:direct:observer:/);
    await expect(service(env).operate(status(answer.tools))).rejects.toMatchObject({ code: 'CONSULTATION_NOT_FOUND' });
    spy.mockImplementation(service(env).operate);
    expect(await privateReader(input).answer()).toEqual(answer);
    expect(fetchImpl.mock.calls.filter(([, o]) => o.method === 'POST')).toHaveLength(1);
    const next = await privateReader({ ...input, turnId: 'second', text: 'Test Reader, which collector?' }).answer();
    expect(next.continuity.sessionKey).toBe(answer.continuity.sessionKey);
    const other = await privateReader({ ...input, session: { ...input.session, sessionId: 'another' } }).answer();
    expect(other.continuity.sessionKey).not.toBe(answer.continuity.sessionKey);
  } finally { spy.mockRestore(); }
});

const cloudx = { ...profile, profile: 'cloudx', access: 'read', names: ['CloudX', 'Claude X'] };
test('a built-in role is directly addressable only when it declares names and read access', async () => {
  const { privateReader } = require('../../surfaces/household/private-reader');
  const input = { ownerScreen: true, childSafe: false, backend: 'hermes', turnId: 'first', text: 'CloudX, compare A et B.',
    session: { sessionId: 'chat', packId: 'personal_operator', scopeId: 'personal' } };
  expect(describeRoutes(configured(cloudx, 'cloudx'))).toContainEqual({ member: 'cloudx', runtime: 'hermes', profile: 'cloudx',
    configured: true, access: 'read', names: cloudx.names });
  for (const text of [input.text, 'Claude X, compare A et B.', 'Hey CloudX, compare A et B.']) {
    expect(privateReader({ ...input, text, env: configured(cloudx, 'cloudx') }).speaker).toEqual({ agentId: 'cloudx', name: 'CloudX', personaId: 'cloudx' });
  }
  for (const text of ['Nestor, demande à CloudX de comparer.', 'Que fait CloudX ?', 'CloudXray, compare.']) {
    expect(privateReader({ ...input, text, env: configured(cloudx, 'cloudx') })).toBeNull();
  }
  expect(privateReader({ ...input, env: configured({ ...cloudx, names: undefined }, 'cloudx') })).toBeNull();
  for (const patch of [{ access: undefined }, { names: [] }, { names: ['Claude X'] }, { names: ['CloudX', 'Nestor'] },
    { names: ['CloudX', 'main'] }, { names: ['CloudX', 'cloudx'] }, { names: ['CloudX', 'use <command>'] }, { expertise: 'reasoning' }]) {
    expect(describeRoutes(configured({ ...cloudx, ...patch }, 'cloudx'))).toEqual([]);
  }
  const shared = { AGENTX_TEAM_HERMES_JSON: JSON.stringify({ cloudx: { ...cloudx, names: ['CloudX', 'Observer'] },
    observer: { ...reader, token: 'other-private', url: 'http://other.fixture' } }) };
  expect(describeRoutes(shared)).toEqual([]);
  const env = jest.replaceProperty(process, 'env', { ...process.env, ...configured(cloudx, 'cloudx') });
  try {
    const tools = (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
    expect(tools.find(tool => tool.name === 'consult_team').description).not.toContain('undefined');
  } finally { env.restore(); }
});

test('speaking to CloudX reads the live budget before each new request and never hides an earlier answer', async () => {
  const { privateReader } = require('../../surfaces/household/private-reader');
  const env = { ...configured(cloudx, 'cloudx'), HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
  const { service, fetchImpl } = fixture();
  const operate = jest.spyOn(require('../../src/services/agentConsultationService'), 'operate').mockImplementation(service(env).operate);
  const budget = jest.spyOn(require('../../src/services/mcpSkillBus'), 'callTool');
  const input = { env, ownerScreen: true, childSafe: false, backend: 'hermes', turnId: 'first', text: 'CloudX, compare A et B.',
    session: { sessionId: 'cloud-chat', packId: 'personal_operator', scopeId: 'personal' } };
  const posts = () => fetchImpl.mock.calls.filter(([, o]) => o.method === 'POST');
  try {
    for (const closed of [() => budget.mockResolvedValueOnce({ isError: true }), () => budget.mockResolvedValueOnce({}),
      () => budget.mockResolvedValueOnce({ structuredContent: { escalation: { cloud_allowed: false } } }),
      () => budget.mockRejectedValueOnce(new Error('budget unreachable'))]) {
      closed();
      await expect(privateReader(input).answer()).rejects.toMatchObject({ code: 'CLOUD_DELEGATION_NOT_ADMITTED', statusCode: 503 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    budget.mockResolvedValueOnce({ structuredContent: { escalation: { cloud_allowed: true } } });
    const answer = await privateReader(input).answer();
    expect(answer).toMatchObject({ text: receipt.output, metadata: { routingSource: 'hermes/cloudx' } });
    expect(answer.continuity.sessionKey).toMatch(/^agentx:direct:cloudx:/);
    expect(JSON.parse(posts()[0][1].body)).toEqual({ input: [{ role: 'user', content: input.text }], instructions: '' });
    budget.mockClear().mockResolvedValue({ structuredContent: { escalation: { cloud_allowed: false } } });
    expect(await privateReader(input).answer()).toEqual(answer);
    expect(budget).not.toHaveBeenCalled();
    await expect(privateReader({ ...input, text: 'CloudX, autre question.' }).answer()).rejects.toMatchObject({ code: 'CONSULTATION_ID_CONFLICT' });
    await expect(privateReader({ ...input, turnId: 'second' }).answer()).rejects.toMatchObject({ code: 'CLOUD_DELEGATION_NOT_ADMITTED' });
    expect(posts()).toHaveLength(1);
  } finally {
    budget.mockRestore();
    operate.mockRestore();
  }
});

// A consultation is explicitly addressed. These cases exercise dispatch and
// evidence retention, independently of model quality or keyword inference.
test.each([
  ['main', 'Quelle décision figure dans la note A ?', 'Note A, 2030-01-02. Option B retenue, motif inconnu.'],
  ['leadx', 'État de la tâche A dans Pipeline ?', 'Pipeline, 2030-01-03. En revue, livraison inconnue.'],
  ['networkx', 'Inventaire tronqué. Combien de clients ?', 'Collecteur, 2030-01-04. Extrait de 12 clients. Total et présence actuelle inconnus.'],
  ['comptable', 'Quelle période couvre le registre ?', 'Registre, 2030-01-05. Décembre seulement. Solde annuel inconnu.'],
  ['secretary', 'Le fil A contient-il une réponse ?', 'Index courrier, 2030-01-06. Dernier message incomplet. Réponse inconnue.'],
  ['reviewer', 'Extrait A du 7 janvier, attendu x+1, obtenu x-1. Avis ?', 'Extrait A, 2030-01-07. Signe incorrect. Tests inconnus.']
])('read-only %s keeps the exact excerpt, scope, dates and unknowns on replay', async (member, question, output) => {
  const { service, fetchImpl, native } = fixture({ observe: () => Response.json({ ...receipt, output }) });
  const roles = ['main', 'leadx', 'networkx', 'comptable', 'secretary', 'reviewer'];
  const bindings = Object.fromEntries(roles.map(role => [role, { profile: role, access: 'read',
    token: 'fixture-' + role, url: 'http://' + role + '.fixture',
    ...(role === 'networkx' && { names: ['NetworkX'], expertise: 'Network inventory' }) }]));
  const env = { AGENTX_TEAM_HERMES_JSON: JSON.stringify(bindings), HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
  const input = { ...request(), member, question };
  const client = service(env);
  await client.operate(input);
  const answer = await client.operate(status(input));
  expect(answer).toMatchObject({ member, profile: member, access: 'read', state: 'completed', answer: output });
  expect(await service(env).operate(input)).toEqual(answer);
  const writes = fetchImpl.mock.calls.filter(([, opts]) => opts.method !== 'GET');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe(bindings[member].url + '/v1/runs');
  expect(JSON.parse(writes[0][1].body)).toEqual({ input: [{ role: 'user', content: question }], instructions: '' });
  expect(native).not.toHaveBeenCalled();
});

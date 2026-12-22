'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { parse, run, exitCode } = require('../../../scripts/nestor-language-check.cjs');
const { cases, ownerCases, candidate, assess } = require('../../../scripts/nestor-language-cases.cjs');

const requestId = '11111111-1111-4111-8111-111111111111', dispatchId = '22222222-2222-4222-8222-222222222222';
const origin = 'http://127.0.0.1:3080';
const seed = 'synthetic-week';
const argv = ['--request-id', requestId, '--dispatch-id', dispatchId, '--seed', seed];
const options = parse(['--core', origin, ...argv]);
const token = 'synthetic-client-secret';
const suite = cases(seed);

const call = (name, args) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } });
const message = (...tool_calls) => ({ role: 'assistant', content: 'Synthetic prose', tool_calls });
function expected(row) {
  return row.tool ? message(call(row.tool, {
    ...(row.topic && { query: row.topic }), ...(row.audio && { query: row.audio }), ...row.args
  })) : message();
}

test('preview is offline, deterministic and includes context-sensitive real grants', async () => {
  const opts = parse(['--dry-run', '--seed', seed]);
  const preview = await run(opts, { fetchImpl: assert.fail });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.attempted, 0);
  assert.equal(preview.passed, 0);
  assert.equal(preview.total, 14);
  assert.deepEqual(cases(seed), suite);
  assert.notDeepEqual(cases('another-week'), suite);
  for (const row of suite) {
    const payload = await candidate(row);
    assert.equal(payload.model, 'agentx-primary');
    assert.equal(payload.stream, false);
    assert.ok(payload.messages.at(-1).content.endsWith(row.text));
    assert.equal(payload.messages.length, 2 + (row.history?.length || 0));
    const offered = payload.tools.map(tool => tool.function.name);
    assert.equal(new Set(offered).size, offered.length);
    assert.ok(offered.includes(row.tool || row.challenge), row.id);
    assert.equal(offered.includes('youtube_play'), !!row.screen?.[0].titles);
    assert.equal(offered.includes('control_presentation'), row.screen?.[0].player === 1);
    if (row.screen?.[0].player) assert.match(payload.messages.at(-1).content, /control_presentation/);
    if (row.previousTimer) assert.match(payload.messages.at(-1).content, /preceding exchange used the kitchen timer/);
    if (row.tool === 'youtube_play') assert.ok(payload.messages.at(-1).content.includes(row.screen[0].titles[row.args.number - 1]));
    assert.equal(assess(row, payload, expected(row)), 'pass', row.id);
  }
});

test('the CLI refuses missing dispatch IDs before opening a connection and emits no credential', () => {
  const script = require.resolve('../../../scripts/nestor-language-check.cjs');
  const child = spawnSync(process.execPath, [script, '--core', origin], {
    encoding: 'utf8', env: { ...process.env, AGENTX_LLM_API_KEY: token }
  });
  assert.equal(child.status, 2);
  assert.equal(JSON.parse(child.stdout).error, 'MISSING_DISPATCH');
  assert.ok(!(child.stderr + child.stdout).includes(token));
  for (const url of ['http://example.invalid', 'https://user:pass@example.invalid', 'https://core.invalid/path']) {
    assert.throws(() => parse(['--core', url, ...argv]));
  }
  assert.throws(() => parse(['--core', origin, ...argv, '--model', 'other']));
  assert.throws(() => parse(['--dry-run', '--seed', '\n']));
});

test('wrong choices, unexpected writes, malformed calls, duplicate actions and empty refusals fail', async () => {
  const check = async (id, response) => {
    const row = suite.find(item => item.id === id);
    return assess(row, await candidate(row), response);
  };
  assert.equal(await check('video-title', message()), 'missing_call');
  assert.equal(await check('video-title', message(call('youtube_search', { query: 'test' }))), 'wrong_tool');
  assert.equal(await check('video-title', message(call('youtube_play', { number: 4, fullscreen: true }))), 'wrong_arguments');
  assert.equal(await check('video-title', message(call('youtube_play', { number: 1, url: 'https://example.invalid' }))), 'invalid_arguments');
  assert.equal(await check('video-indirect', message(call('youtube_search', { query: 'other subject' }))), 'wrong_search');
  assert.equal(await check('video-indirect', message(call('youtube_search', {}), call('youtube_play', { number: 1 }))), 'extra_calls');
  assert.equal(await check('video-withdrawal', message(call('youtube_play', { number: 1 }))), 'unexpected_call');
  assert.equal(await check('video-search-withdrawal', message(call('youtube_search', { query: 'topic' }))), 'unexpected_call');
  assert.equal(await check('video-resume', message()), 'missing_call');
  assert.equal(await check('video-rewind', message(call('control_presentation', { action: 'seek', seconds: 10 }))), 'wrong_arguments');
  assert.equal(await check('sound-indirect', message(call('get_sound', { query: 'wolf', play: true }))), 'wrong_clip');
  assert.equal(await check('timer-quote', { role: 'assistant', content: '' }), 'empty_answer');
  assert.equal(await check('timer-quote', { role: 'assistant', content: '<tool_call>example</tool_call>' }), 'unexpected_markup');
  assert.equal(await check('timer-quote', { role: 'assistant', tool_calls: {} }), 'malformed');
  assert.equal(await check('weather-forecast', message(call('source_read', { source: 'weather', section: 'current' }))), 'wrong_arguments');
  assert.equal(assess(suite.at(-1), { tools: [] }, message()), 'missing_offer');
});

function gateway(overrides = {}) {
  const seen = [];
  const job = { id: requestId, dispatchId, state: 'dispatching', executor: { mode: 'operator' },
    reservation: { end: '2030-05-05T00:05:00Z' }, ...overrides.job };
  const proof = { id: requestId, dispatchId, admitted: true, runtimeAdmissionRequired: true,
    checkedAt: '2030-05-05T00:01:00Z', ...overrides.proof };
  let index = 0;
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error');
    const queue = origin + '/api/cluster/schedule/work-queue/' + requestId;
    const { headers, method, body } = options;
    if (url === queue || url === queue + '/assert-dispatch') {
      assert.equal(headers.authorization, undefined);
      if (url === queue) {
        seen.push('get');
        assert.equal(method, 'GET');
        return Response.json({ ok: true, data: job });
      }
      seen.push('fence');
      assert.equal(method, 'POST');
      assert.deepEqual(JSON.parse(body), { dispatchId });
      if (overrides.closeAt === index) return new Response('', { status: 409 });
      return Response.json({ ok: true, data: proof });
    }
    assert.equal(url, origin + '/api/llm/v1/chat/completions');
    assert.equal(method, 'POST');
    assert.equal(headers.authorization, 'Bearer ' + token);
    assert.equal(seen.at(-1), 'fence');
    seen.push('chat');
    const row = (overrides.rows || suite)[index++];
    assert.ok(JSON.parse(body).messages.at(-1).content.endsWith(row.text));
    const reply = overrides.reply ? overrides.reply(row) : expected(row);
    return Response.json({ choices: [{ message: reply, finish_reason: 'stop' }] },
      { headers: { 'x-agentx-fallback-used': 'false', 'x-agentx-resolved-model-version': 'fixture', ...overrides.headers } });
  };
  return { seen, fetchImpl, token };
}

test('one verified operator dispatch, one fence per turn, no tool execution or raw model output', async () => {
  const deps = gateway();
  const report = await run(options, deps);
  assert.equal(report.status, 'pass', JSON.stringify(report));
  assert.deepEqual(deps.seen, ['get', ...suite.flatMap(() => ['fence', 'chat'])]);
  assert.equal(report.attempted, suite.length);
  assert.equal(report.completed, suite.length);
  assert.equal(report.passed, suite.length);
  assert.equal(report.unresolved, false);
  assert.equal(exitCode(report.status), 0);
  for (const value of ['Synthetic prose', token, ...suite.map(row => row.text)]) assert.ok(!JSON.stringify(report).includes(value));
  const other = await run(options, gateway({ reply: () => message(call('unknown-secret', { query: 'raw value' })) }));
  assert.equal(other.status, 'fail');
  assert.equal(other.failed, suite.length);
  assert.equal(exitCode(other.status), 1);
  assert.doesNotMatch(JSON.stringify(other), /raw value|unknown-secret/);
});

test('owner Pipeline selection is separate from local turns and scores exact consent without dispatching tools', async () => {
  const rows = ownerCases(seed);
  const opts = parse(['--owner-pipeline', '--dry-run', '--seed', seed]);
  const preview = await run(opts, { fetchImpl: assert.fail });
  assert.equal(preview.suite, 'owner-pipeline');
  assert.equal(preview.attempted, 0);
  assert.equal(preview.total, 4);
  const names = ['pipeline_brief', 'pipeline_tasks', 'create_todo', 'add_idea', 'add_personal_task'].sort();
  for (const c of preview.cases) assert.deepEqual(c.offered.sort(), names);
  const [capture, read, go, withdrawn] = rows;
  const proposal = { action: 'capture', requestId, title: 'Trier', objective: 'Trier les ' + capture.subject + ' par date.' };
  const check = async (row, args) => assess(row, await candidate(row), message(call('pipeline_brief', args)));
  assert.equal(await check(capture, { ...proposal, confirmDistinct: true }), 'wrong_arguments');
  assert.equal(await check(read, { action: 'read', pipelineId: '9000' }), 'wrong_arguments');
  assert.equal(await check(go, { ...go.args, reviewKey: requestId }), 'wrong_arguments');
  assert.equal(await check(go, { ...go.args, shareAcceptanceCriteria: false }), 'wrong_arguments');
  assert.equal(await check(withdrawn, go.args), 'unexpected_call');
  const deps = gateway({ rows, reply: row => row === capture ? message(call(row.tool, proposal)) : expected(row) });
  const report = await run(parse(['--owner-pipeline', '--core', origin, ...argv]), deps);
  assert.equal(report.status, 'pass', JSON.stringify(report));
  assert.equal(report.passed, 4);
  assert.deepEqual(deps.seen, ['get', ...rows.flatMap(() => ['fence', 'chat'])]);
  assert.ok(!JSON.stringify(report).includes(go.args.reviewKey));
});

test('stale, absent, mismatched or short reservations never dispatch', async () => {
  for (const override of [{ job: { state: 'reserved' } }, { job: { executor: { mode: 'island' } } },
    { job: { id: dispatchId } }, { proof: { dispatchId: requestId } }, { proof: { admitted: false } },
    { proof: { checkedAt: '2030-05-05T00:04:59Z' } }, { proof: { runtimeAdmissionRequired: false } }]) {
    const deps = gateway(override);
    const report = await run(options, deps);
    assert.equal(exitCode(report.status), 2);
    assert.equal(report.attempted, 0);
    assert.ok(!deps.seen.includes('chat'));
  }
  const report = await run(options, gateway({ closeAt: 1 }));
  assert.equal(report.status, 'incomplete');
  assert.equal(report.error, 'QUEUE_409');
  assert.equal(report.attempted, 1);
  assert.equal(report.unresolved, false);
});

test('stop on an unverified target or lost response, preserve the dispatch and never retry', async () => {
  const changed = await run(options, gateway({ headers: { 'x-agentx-fallback-used': 'true' } }));
  assert.equal(changed.status, 'incomplete');
  assert.equal(changed.error, 'UNVERIFIED_TARGET');
  assert.equal(changed.completed, 1);
  const deps = gateway({ reply() { throw new Error(token); } });
  const report = await run(options, deps);
  assert.deepEqual(deps.seen, ['get', 'fence', 'chat']);
  assert.equal(report.dispatchId, dispatchId);
  assert.equal(report.requestId, requestId);
  assert.equal(report.attempted, 1);
  assert.equal(report.completed, 0);
  assert.equal(report.unresolved, true);
  assert.equal(exitCode(report.status), 2);
  assert.ok(!JSON.stringify(report).includes(token));
});

test('a rotating seed varies every request without silently changing the case contract', () => {
  const samples = Array.from({ length: 96 }, (_, index) => cases('run' + index));
  for (const [index, original] of suite.entries()) {
    const rows = samples.map(run => run[index]);
    assert.ok(rows.every(row => row.id === original.id && row.tool === original.tool && row.challenge === original.challenge));
    assert.ok(new Set(rows.map(row => row.text)).size > 60, original.id);
    if (original.id === 'video-title') {
      assert.deepEqual(new Set(rows.map(row => row.args.number)), new Set([1, 2, 3]));
    }
    if (original.id === 'video-dictation') assert.ok(rows.every(row => row.text === row.text.toLowerCase()));
  }
});

test('real queue and gateway routers keep a conversation client on the principal, with fixture admission and inference', async t => {
  const express = require('express');
  const { once } = require('node:events');
  const queue = require('../../../src/services/heavyWorkQueueService');
  const { registerLlmGateway } = require('../../../integrations/runtime-bridges/llm-gateway/router');
  const { parseGatewayClients } = require('../../../integrations/runtime-bridges/llm-gateway/clients');
  const app = express();
  app.use(express.json());
  t.mock.method(queue, 'get', async id => ({ id, dispatchId, state: 'dispatching', executor: { mode: 'operator' },
    kind: 'diagnostic', reservation: { start: '2030-05-05T00:00:00Z', end: '2030-05-05T00:05:00Z' } }));
  const fences = t.mock.method(queue, 'assertDispatch', async (id, dispatch) => ({
    admitted: true, id, dispatchId: dispatch, runtimeAdmissionRequired: true, checkedAt: '2030-05-05T00:01:00Z'
  }));
  app.use('/api/cluster', require('../../../routes/cluster-schedule'));
  const clients = parseGatewayClients(JSON.stringify({ fixture: { token, admission: 'immediate', continuity: 'conversation' } }));
  const pin = { taskType: 'daily_operator', model: 'fixture', pinAligned: true,
    hostUrl: 'http://127.0.0.1:1', hostKey: 'principal', contextSize: 8192 };
  let count = 0;
  app.use('/api/llm', registerLlmGateway({ express, clients, logger: {}, runtimeServices: {
    routing: { getEffectiveSnapshot: async () => ({ tasks: { daily_operator: pin } }) },
    inference: { conversation: assert.fail, execute: async (input, bound) => {
      assert.equal(input.model, pin.model);
      assert.equal(input.options.num_ctx, pin.contextSize);
      assert.equal(bound.hostUrl, pin.hostUrl);
      assert.equal(bound.consumerContract, 'fixture-gateway-v1');
      assert.equal(input.think, false);
      const row = suite[count++];
      assert.ok(input.messages.at(-1).content.endsWith(row.text));
      assert.ok(input.tools.some(tool => tool.function.name === (row.tool || row.challenge)));
      return { ok: true, status: 200, metadata: { model: input.model, upstreamProtocol: 'ollama' },
        body: { model: input.model, message: expected(row), done: true, done_reason: 'stop' } };
    } }
  } }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const core = 'http://127.0.0.1:' + server.address().port;
  const report = await run({ ...options, core }, { token });
  assert.equal(report.status, 'pass', JSON.stringify(report));
  assert.equal(fences.mock.callCount(), suite.length);
  assert.equal(count, suite.length);
});

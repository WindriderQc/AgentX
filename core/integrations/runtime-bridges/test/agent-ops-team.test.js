'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { teamView, groupOf, teamRouting } = require('../agent-ops/team');
const { registerAgentOps } = require('../agent-ops/routes');

const agents = [
  { id: 'main', name: 'Main', runtime: 'openclaw', status: 'observed', type: 'openclaw_front_door' },
  { id: 'helper', name: 'Helper', runtime: 'openclaw', status: 'lead', type: 'openclaw_agent' },
  { id: 'sleeper', name: 'Sleeper', runtime: 'openclaw', status: 'unobserved', type: 'openclaw_worker_role' },
  { id: 'harness', name: 'Harness', runtime: null, status: 'registered', type: 'coding_agent' },
  { id: 'auditor', name: 'Auditor', runtime: null, status: 'registered', type: 'inspection_role' }
];
const personas = [
  { id: 'butler', version: 3, name: 'Butler', description: 'Synthetic host.', agentId: 'main', identity: 'Private personality text.',
    voice: { provider: 'kokoro', presentation: 'masculine', voices: { fr: 'synthetic_a', en: 'synthetic_b' }, source: 'instance' } },
  { id: 'butler_brief', version: 1, name: 'Butler · Brief', agentId: null, voice: { provider: 'kokoro', voices: { fr: 'synthetic_a' } } },
  { id: 'butler_bold', version: 1, name: 'Butler · Bold', agentId: null, styleOf: 'main', voice: {} },
  { id: 'ghost', version: 1, name: 'Ghost', agentId: 'departed', voice: {} }
];

test('a member is grouped by what it is: team, dormant, tool or role', () => {
  assert.deepEqual(agents.map(groupOf), ['team', 'team', 'dormant', 'tool', 'role']);
});

test('the Team view joins each agent with its persona and keeps the personality text out', () => {
  const view = teamView({ agents, summary: { registeredAgents: 5 } }, personas);
  assert.equal(view.summary.registeredAgents, 5, 'the projection is kept');
  const main = view.agents.find((agent) => agent.id === 'main');
  assert.deepEqual(main.persona, { id: 'butler', label: 'Butler', version: 3, description: 'Synthetic host.',
    voice: { provider: 'kokoro', presentation: 'masculine', voices: { fr: 'synthetic_a', en: 'synthetic_b' }, instance: true },
    visual: null, edited: false, promptHref: '/prompts?name=butler' });
  assert.equal(JSON.stringify(view).includes('Private personality text.'), false);
  assert.equal(view.agents.find((agent) => agent.id === 'helper').persona, null);
  assert.deepEqual(view.team.counts, { team: 2, dormant: 1, tool: 1, role: 1 });
  assert.deepEqual(view.team.styles.map((style) => style.id), ['butler_brief']);
  assert.deepEqual(main.styles.map((style) => style.id), ['butler_bold'], 'a style declared for a member sits on its card');
  assert.deepEqual(view.agents.find((agent) => agent.id === 'helper').styles, []);
  assert.deepEqual(view.team.orphans.map((orphan) => [orphan.id, orphan.agentId]), [['ghost', 'departed']]);
  assert.deepEqual(view.team.personas, { status: 'ok', issue: null });
});

async function get(options) {
  let handler;
  const express = { Router: () => ({ get(routePath, fn) { if (routePath === '/') handler = fn; } }) };
  registerAgentOps({ express, logger: {}, projectionProvider: async () => ({ agents }), ...options });
  const res = { set() {}, status() { return res; }, json(body) { res.body = body; return res; } };
  await handler({}, res);
  return res.body.data;
}

test('the roster is served without identities when the persona catalog is missing or fails', async () => {
  const joined = await get({ personaProvider: async () => personas });
  assert.equal(joined.agents[0].persona.label, 'Butler');
  const failed = await get({ personaProvider: async () => { throw new Error('synthetic outage'); } });
  assert.equal(failed.agents.length, 5);
  assert.equal(failed.agents[0].persona, null);
  assert.deepEqual(failed.team.personas, { status: 'unavailable', issue: 'The persona catalog could not be read.' });
  const absent = await get({});
  assert.equal(absent.team.personas.status, 'unavailable');
});

const mixed = {
  HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND: 'hermes', HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'agentx',
  HOUSEHOLD_HERMES_URL: 'http://personal.test', HOUSEHOLD_HERMES_TOKEN: 'personal-secret',
  OPENCLAW_GATEWAY_URL: 'http://gateway.test', OPENCLAW_GATEWAY_TOKEN: 'gateway-secret',
  AGENTX_TEAM_HERMES_JSON: JSON.stringify({ reviewer: { profile: 'proof', url: 'http://reviewer.test', token: 'review-secret' } })
};

test('the existing Agent Ops read separates conversation defaults and consultations from roster evidence', async () => {
  const data = await get({ env: mixed });
  assert.equal(data.team.personas.status, 'unavailable');
  const { personal, family, consultations } = data.team.routing;
  assert.deepEqual(personal, { runtime: 'hermes', configured: true });
  assert.deepEqual(family, { runtime: 'agentx', configured: true });
  assert.deepEqual(consultations.find(row => row.member === 'reviewer'),
    { member: 'reviewer', profile: 'proof', runtime: 'hermes', configured: true });
  assert.deepEqual(consultations.find(row => row.member === 'main'),
    { member: 'main', profile: 'main', runtime: 'openclaw', configured: true });
  assert.equal(data.agents[0].status, 'observed');
  assert.doesNotMatch(JSON.stringify(data), /secret"|\.test|routeId|TOKEN/);
});

test('defaults follow Household auto, local-only mode, family restrictions and the OpenCode picker', () => {
  const local = { runtime: 'agentx', configured: true };
  const auto = teamRouting({ OPENCLAW_GATEWAY_URL: 'http://gateway.test', OPENCLAW_GATEWAY_TOKEN: 'secret' });
  assert.deepEqual(auto.personal, { runtime: 'openclaw', configured: true });
  assert.deepEqual(auto.family, auto.personal);
  const restricted = teamRouting(mixed, { ...mixed, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'openclaw',
    HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' });
  assert.deepEqual(restricted.personal, local);
  assert.deepEqual(restricted.family, local);
  const openCode = { HOUSEHOLD_CONVERSATION_BACKEND: 'opencode',
    HOUSEHOLD_OPENCODE_URL: 'http://engine.test', HOUSEHOLD_OPENCODE_PASSWORD: 'secret' };
  assert.deepEqual(teamRouting(openCode).personal, { runtime: 'opencode', configured: false });
  const ready = teamRouting({ ...openCode, HOUSEHOLD_OPENCODE_MODELS: 'provider/agentx-primary' });
  assert.deepEqual(ready.personal, { runtime: 'opencode', configured: true });
  assert.deepEqual(ready.family, { runtime: null, configured: false });
  assert.equal(JSON.stringify(ready).includes('agentx-primary'), false);
});

function teamRenderer() {
  const window = {};
  new Function('window', 'document', require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/js/agent-ops-team.js'), 'utf8'))(window, { addEventListener() {} });
  return window.AgentOpsTeam.create({ esc: String, empty: text => text }).render;
}

test('Family Hermes readiness uses its own credentials and provider relay, independent of Personal', async () => {
  const familyEnv = { ...mixed, HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'hermes',
    HOUSEHOLD_FAMILY_HERMES_URL: 'http://127.0.0.1:8648', HOUSEHOLD_FAMILY_HERMES_TOKEN: 'fixture-family-'.repeat(3),
    HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: 'fixture-provider-'.repeat(3), HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' };
  const { team } = await get({ env: familyEnv });
  const hermes = { runtime: 'hermes', configured: true };
  assert.deepEqual(team.routing.family, hermes);
  assert.deepEqual(team.routing.personal, hermes);
  assert.doesNotMatch(JSON.stringify(team), /127\.0\.0\.1|fixture-|secret"/);
  const render = teamRenderer(), card = render([], team);
  assert.match(card, /Family <strong>Hermes<\/strong>\s*<small>Dedicated family profile/);
  assert.equal(card.match(/Dedicated family profile/g).length, 1);
  const familyOnly = teamRouting({ ...familyEnv, HOUSEHOLD_HERMES_TOKEN: '' });
  assert.deepEqual(familyOnly.family, hermes);
  assert.equal(familyOnly.personal.configured, false);
  for (const overrides of [{ HOUSEHOLD_FAMILY_HERMES_URL: '' }, { HOUSEHOLD_FAMILY_HERMES_TOKEN: '' },
    { HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: '' }, { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: '' },
    { HOUSEHOLD_HERMES_URL: familyEnv.HOUSEHOLD_FAMILY_HERMES_URL },
    { HOUSEHOLD_HERMES_TOKEN: familyEnv.HOUSEHOLD_FAMILY_HERMES_TOKEN }]) {
    const routing = teamRouting({ ...familyEnv, ...overrides });
    assert.deepEqual(routing.personal, hermes);
    assert.deepEqual(routing.family, { runtime: 'hermes', configured: false });
    const warning = render([], { routing });
    assert.match(warning, /Family <strong>Hermes<\/strong>\s*<span>Setup incomplete/);
    assert.doesNotMatch(warning, /Dedicated family profile/);
  }
  assert.deepEqual(teamRouting({ ...familyEnv, HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' }).family,
    { runtime: 'agentx', configured: true });
});

test('the Agents tab keeps routing readable with no matching cards and distinguishes incomplete configuration', () => {
  const render = teamRenderer();
  const html = render([], { routing: teamRouting(mixed) });
  assert.match(html, /engine manages tools and sessions\. The model and provider are chosen separately/);
  assert.match(html, /Personal <strong>Hermes/);
  assert.match(html, /Family <strong>AgentX/);
  assert.match(html, /reviewer <strong>Hermes<\/strong> · profile proof/);
  assert.match(html, /main <strong>OpenClaw/);
  assert.doesNotMatch(html, /<button|data-persona|observed|Setup incomplete/);
  const invalid = teamRouting({ ...mixed, AGENTX_TEAM_HERMES_JSON: 'malformed-secret', HOUSEHOLD_HERMES_TOKEN: '' });
  const warning = render([], { routing: invalid });
  assert.match(warning, /Personal <strong>Hermes<\/strong>\s*<span>Setup incomplete/);
  assert.match(warning, /Configuration unavailable/);
  assert.doesNotMatch(warning, /secret|\.test/);
  assert.equal(render([], {}), 'No agents match this filter.');
});

test('only a configured, dedicated Hermes staff profile with explicit read access is labelled read-only', () => {
  const render = teamRenderer();
  const consultation = (overrides = {}) => {
    const route = { member: 'secretary', profile: 'secretary', runtime: 'hermes', configured: true, access: 'read', ...overrides };
    return render([], { routing: { consultations: [route] } });
  };
  for (const member of ['secretary', 'comptable', 'leadx', 'main']) {
    const html = consultation({ member, profile: member });
    assert.ok(html.includes(member + ' <strong>Hermes</strong>'));
    assert.match(html, /<small>Read-only<\/small>/);
    for (const override of [{ configured: false }, { runtime: 'openclaw' }, { profile: 'other' },
      { access: undefined }, { access: 'write' }]) {
      assert.doesNotMatch(consultation({ member, profile: member, ...override }), /Read-only/);
    }
  }
  assert.doesNotMatch(consultation({ member: undefined, profile: undefined }), /Read-only/);
  const personal = { profile: 'Personal', access: 'read', configured: true, runtime: 'hermes' };
  assert.doesNotMatch(render([], { routing: { personal } }), /Read-only/);
});

test('the identity editor sends only the fields the owner changed', () => {
  const window = { fetch: () => {} };
  new Function('window', 'document', require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/js/agent-ops-team-editor.js'), 'utf8'))(window, {});
  const { changes, creation } = window.AgentOpsTeamEditor.create({ esc: String, reload: async () => {} });
  const row = { name: 'butler', systemPrompt: 'Synthetic personality.', uiConfig: { layoutConfig: { label: 'Butler',
    voice: { provider: 'kokoro', voices: { fr: 'synthetic_a', en: 'synthetic_b' } }, visual: { style: 'orb', color: '#112233' } } } };
  const same = { label: 'Butler', personality: 'Synthetic personality.', provider: 'kokoro', voiceFr: 'synthetic_a', voiceEn: 'synthetic_b', style: 'orb', color: '#112233' };
  assert.deepEqual(changes(row, same), {});
  assert.deepEqual(changes(row, { ...same, label: 'Host' }), { label: 'Host' });
  assert.deepEqual(changes(row, { ...same, voiceFr: 'synthetic_c', voiceEn: '' }), { voice: { provider: 'kokoro', voices: { fr: 'synthetic_c' } } });
  assert.deepEqual(changes(row, { ...same, color: '#AABBCC' }), { visual: { style: 'orb', color: '#AABBCC' } });
  assert.deepEqual(changes(row, { ...same, style: '' }), { visual: null });
  // A new persona names its owner; a voice or an avatar is sent only when one was chosen.
  assert.deepEqual(creation({ agentId: 'scout' }, { name: 'scout', label: 'Scout', personality: 'Careful.', provider: 'kokoro', voiceFr: '', voiceEn: '', style: '', color: '#52cfc5' }),
    { agentId: 'scout', name: 'scout', label: 'Scout', personality: 'Careful.' });
  assert.deepEqual(creation({ styleOf: 'main' }, { name: 'butler_bold', label: 'Butler · Bold', personality: 'Bold.', provider: 'voxcpm', voiceFr: 'synthetic', voiceEn: '', style: 'orb', color: '#112233' }),
    { styleOf: 'main', name: 'butler_bold', label: 'Butler · Bold', personality: 'Bold.', voice: { provider: 'voxcpm', voices: { fr: 'synthetic' } }, visual: { style: 'orb', color: '#112233' } });
});

test('the new member guide fills the entry template the instance supplies', () => {
  const window = {};
  new Function('window', 'document', require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../public/js/agent-ops-team-guide.js'), 'utf8'))(window, {});
  const template = { entry: { '{{id}}': { name: '{{name}}', workspace: '/runtime/workspace-{{id}}', model: { primary: '{{model}}', fallbacks: [] }, tools: ['minimal'] } } };
  assert.deepEqual(window.AgentOpsTeamGuide.entry(template, { id: 'scout', name: 'Scout', model: 'provider/synthetic:27b' }), { scout: {
    name: 'Scout', workspace: '/runtime/workspace-scout', model: { primary: 'provider/synthetic:27b', fallbacks: [] }, tools: ['minimal'] } });
  // Without an instance template, Core prepares no runtime-specific entry.
  assert.equal(window.AgentOpsTeamGuide.entry(null, { id: 'scout', name: 'Scout', model: 'm' }), null);
});

test('the projection relays a valid new member template and drops a malformed one', () => {
  const { buildHandoffs, parseNewMemberTemplate } = require('../agent-ops/handoffs');
  const text = JSON.stringify({ runtime: 'Runtime', entryPath: 'agents.list', entry: { '{{id}}': { name: '{{name}}' } }, notes: ['Start small.', 7] });
  assert.deepEqual(parseNewMemberTemplate(text), { runtime: 'Runtime', entryPath: 'agents.list', entry: { '{{id}}': { name: '{{name}}' } }, notes: ['Start small.'] });
  assert.equal(parseNewMemberTemplate('{"entry": []}'), null);
  assert.equal(parseNewMemberTemplate('not json'), null);
  assert.equal(buildHandoffs('ok', { ok: false }).newMember, null);
  assert.equal(buildHandoffs('ok', { ok: true, value: text }).newMember.runtime, 'Runtime');
});

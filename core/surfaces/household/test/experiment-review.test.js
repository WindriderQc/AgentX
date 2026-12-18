'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { contract, createReplyChannels } = require('../reply-channels');
const { controlResult, resultText } = require('../../../../shared/experimentResult');
const { createScreenServices, screenPolicy, requestsScreenVisit } = require('../screen-services');
const { registerExperimentReview } = require('../experiment-review');

const id = 'experiment-review', route = '/dad/experiments';
function fixture({ profile = 'full', enabled = 'true', family = false, read, compile } = {}) {
  const app = express();
  app.locals.agentxProfile = profile;
  app.locals.trustedRuntimeNavItems = [{ id, label: 'Bridge', href: '/wrong' }];
  const env = { AGENTX_EXPERIMENT_REVIEW: enabled };
  const screenPages = createScreenServices({ app, env,
    services: [{ id, label: 'Collision', href: 'https://example.test', family: true, mode: 'frame' }] });
  app.use((req, res, next) => {
    if (family) { req.familyDevice = { label: 'Kiosk' }; res.locals.familyDevicePinned = true; }
    res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    res.set('X-Frame-Options', 'DENY');
    next();
  });
  app.use(screenPolicy(screenPages));
  registerExperimentReview({ app, screenPages, read, compile });
  return { catalog: screenPages, http: request(app) };
}

test('full profile and explicit opt-in are required and the reserved ID cannot be shadowed', async () => {
  for (const options of [{ profile: 'demo' }, { enabled: '' }, { enabled: '1' }, { enabled: 'false' }]) {
    const { catalog, http } = fixture(options);
    assert.equal(catalog.parse(id), null);
    assert.equal(catalog.automaticPage('Ouvre AutoResearch'), undefined);
    assert.equal(requestsScreenVisit('Ouvre AutoResearch', catalog), false);
    await http.get(route + '?view=screen').expect(404).expect('X-Frame-Options', 'DENY');
  }
});

test('the private catalog resolves only an explicit command and never grants Family a report', async () => {
  const { catalog } = fixture();
  assert.equal(catalog.url(catalog.parse(id)), route + '?view=screen&from=nestor');
  assert.equal(catalog.url(catalog.parse(id), { screen: false }), route + '?from=nestor');
  assert.equal(catalog.parse(id + ' file=private'), null);
  assert.equal(catalog.family.parse(id), null);
  assert.deepEqual(catalog.automaticPage('Ouvre AutoResearch'), { page: id, force: true });
  assert.equal(requestsScreenVisit('Affiche auto research', catalog), true);
  assert.equal(catalog.automaticPage("N’ouvre pas AutoResearch"), undefined);
  assert.equal(catalog.automaticPage('Explique AutoResearch'), undefined);
  let reads = 0;
  const { http } = fixture({ family: true, read: () => { reads++; } });
  await http.get(route).expect(404);
  await http.get(route + '?view=screen&layout=overview').expect(404);
  assert.equal(reads, 0);
});

test('a personal reply can request the card by ID through the existing agent contract', () => {
  const { catalog } = fixture();
  const options = { pages: true, pageCatalog: catalog };
  assert.match(contract(options), /experiment-review/);
  assert.doesNotMatch(contract({ ...options, family: true }), /experiment-review/);
  const channels = createReplyChannels({ allowPages: true, pageCatalog: catalog });
  channels.push('Voici le contrôle. <show kind="page">experiment-review</show>');
  const { say, display } = channels.end();
  assert.equal(say.trim(), 'Voici le contrôle.');
  assert.equal(display.length, 1);
  assert.equal(display[0].kind, 'page');
  assert.equal(display[0].body, id);
});

test('the native view works without the parser, including the case that the mean hides', async () => {
  const { http } = fixture({ compile: () => assert.fail('unexpected parser call') });
  const { text } = await http.get(route).expect(200).expect('Cache-Control', 'private, no-store').expect('X-Frame-Options', 'DENY');
  for (const s of ['Variante rejetée', '0,396', '0,500', '3 / 4', '2 / 4', 'Perte critique',
    'Absente des deux listes', controlResult().resultSha256, 'href="/dad"']) assert.ok(text.includes(s), s);
  assert.equal((text.match(/<table /g) || []).length, 2);
  assert.doesNotMatch(text, /<script|<form|https?:/);
  const copy = await http.get(route + '?layout=text').expect(200);
  assert.ok(copy.text.includes(resultText(controlResult())));
});

test('the view keeps the frame context and falls back to the complete table when parsing fails', async () => {
  const { http } = fixture({ compile: () => null });
  const { text } = await http.get(route + '?view=screen&from=nestor&layout=evidence').expect(200)
    .expect('X-Frame-Options', 'SAMEORIGIN').expect('Content-Security-Policy', /frame-ancestors 'self'/);
  assert.match(text, /Disposition indisponible/);
  assert.match(text, /data-layout="table"/);
  assert.match(text, /layout=overview&amp;view=screen&amp;from=nestor/);
  assert.doesNotMatch(text, /href="\/dad"/);
  assert.match(text, /Perte critique/);
});

test('unverified data, arbitrary selectors and publication requests cannot render', async () => {
  const { http } = fixture({ read: () => ({ ...controlResult(), verdict: 'accept' }) });
  for (const query of ['layout=overview&layout=text', 'layout=__proto__', 'view=other', 'from=family',
    'layout[]=evidence', 'path=/tmp', 'url=https://example.test', 'program=Vue()']) {
    await http.get(route + '?' + query).expect(400);
  }
  await http.post(route).send({}).expect(404);
  const res = await http.get(route).expect(503);
  assert.doesNotMatch(res.text, /accept|<table|0,500/);
});

test('the direct personal command speaks the verified limitation without inference or a browser receipt', async () => {
  const { harness } = require('./fixtures/persona-journey.cjs');
  for (const backend of ['hermes', 'agentx', 'openclaw']) {
    const { catalog } = fixture();
    const run = harness({ packId: 'personal_operator', backend, screenPages: catalog,
      conversationEnv: { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' },
      hermesClient: () => assert.fail('Unexpected dispatch') });
    const reply = await run.turn('Ouvre AutoResearch', 'voice', { language: 'fr' });
    assert.match(reply.reply.text, /synthétique rejette.*critique du cas B/);
    assert.equal(reply.display.length, 1);
    assert.equal(reply.display[0].body, id);
    assert.equal(reply.display[0].kind, 'page');
    assert.equal(reply.routing.tier, 'deterministic');
    const english = await run.turn('Open AutoResearch', 'text', { language: 'en' });
    assert.match(english.reply.text, /synthetic test rejects.*case B/);
    assert.deepEqual(run.sent, []);
  }
});

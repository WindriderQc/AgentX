'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { householdPage, surfacePage } = require('../../../src/ui/productShell');
const layouts = require('../../../openui/layouts');

function fixture() {
  const app = express();
  app.locals.agentxProfile = 'full';
  const file = path.join(__dirname, '../public/index.html');
  app.get('/panel', (_req, res, next) => { res.locals.familyDevicePinned = true; next(); });
  app.get(['/panel', '/dad', '/voix'], householdPage(app, file));
  app.get('/other', surfacePage(app, file));
  return request(app);
}

test('personal and family shells send the same closed layout vocabulary regardless of URL parameters', async t => {
  const http = fixture();
  const expected = { version: 1, list: 'columns', image: 'gallery', table: 'comparison', page: 'reader', mixed: 'overview' };
  const compile = t.mock.method(layouts, 'nestorLayout');
  for (const route of ['/dad', '/panel', '/voix']) {
    const { text } = await http.get(route).query({ layout: layouts.nestorTrials[4], program: 'arbitrary' }).expect(200);
    const tags = [...text.matchAll(/<meta name="nestor-layouts" content="([^"]*)">/g)];
    assert.equal(tags.length, 1);
    assert.ok(tags[0].index < text.indexOf('</head>'));
    assert.deepEqual(JSON.parse(tags[0][1].replaceAll('&#34;', '"')), expected);
    assert.doesNotMatch(text, /<!-- nestor-layouts -->|EssaiListe|arbitrary/);
  }
  await http.get('/other').expect(200).expect(({ text }) => {
    assert.doesNotMatch(text, /<meta name="nestor-layouts"/);
  });
  assert.deepEqual(compile.mock.calls.map(call => call.arguments), Array(3).fill([layouts.nestor.default]));
});

test('the native Household shell remains available when OpenUI is disabled', async t => {
  const previous = process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
    else process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED = previous;
  });
  process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED = '1';
  const { text } = await fixture().get('/panel').expect(200);
  assert.doesNotMatch(text, /name="nestor-layouts"|<!-- nestor-layouts -->/);
  assert.match(text, /\/assets\/household\/display-board\.js/);
});

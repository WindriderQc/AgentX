'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { registerKidsTasksPage } = require('../kids-tasks-page');
const { createScreenServices, screenPolicy } = require('../screen-services');

function createApp() {
  const app = express();
  app.locals.agentxProfile = 'full';
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    next();
  });
  const catalog = createScreenServices({ app, env: {} });
  app.use(screenPolicy(catalog));
  registerKidsTasksPage(app);
  app.get('/kids', (_req, res) => res.send('NORMAL_KIDS_CONVERSATION'));
  return { app, catalog };
}

test('read-only task document opens directly and in a same-origin frame', async () => {
  const { app } = createApp();
  for (const url of ['/kid', '/kid?view=screen&day=tomorrow', '/kids?view=screen']) {
    const screen = await request(app).get(url).expect(200);
    assert.match(screen.text, /kids-tasks-screen.js/);
    assert.doesNotMatch(screen.text, /app.js|browser-conversation|conversationStart|<form|voice-personas/);
    assert.match(screen.headers['cache-control'], /no-store/);
    if (url.includes('?')) {
      assert.equal(screen.headers['x-frame-options'], 'SAMEORIGIN');
      assert.match(screen.headers['content-security-policy'], /frame-ancestors 'self'/);
    }
  }
  const normal = await request(app).get('/kids').expect(200);
  assert.equal(normal.text, 'NORMAL_KIDS_CONVERSATION');
  assert.match(normal.headers['content-security-policy'], /frame-ancestors 'none'/);
});

test('malformed screen requests never receive the interactive shell', async () => {
  const { app } = createApp();
  for (const route of ['/kid', '/kids']) {
    for (const query of ['?view=other', '?view=screen&view=other']) {
      const response = await request(app).get(route + query).expect(400);
      assert.doesNotMatch(response.text, /NORMAL_KIDS_CONVERSATION/);
    }
  }
});

test('family task target is separate from the interactive Kids Room and ignores model profile selectors', () => {
  const { catalog } = createApp();
  const tasks = catalog.family.parse('kids-tasks day=tomorrow profileId=ignored');
  assert.equal(catalog.family.parse('kids'), null);
  assert.equal(catalog.mode(catalog.parse('kids')), 'link');
  assert.equal(catalog.family.mode(tasks), 'frame');
  assert.equal(catalog.family.url(tasks), '/kid?view=screen&from=nestor&day=tomorrow');
  assert.equal(catalog.family.parse('dad'), null);
});

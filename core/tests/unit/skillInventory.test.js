'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const request = require('supertest');
const { createHash } = require('node:crypto');
const { createOperatorSkillRouter } = require('../../routes/operator-skill');
const { project } = require('../../src/services/skillInventory');

const sha = s => createHash('sha256').update(s).digest('hex');
const bundle = { revision: 'abc1234', files: [{ name: 'SKILL.md', text: 'Core' }] };
const row = { name: 'agentx', source: 'product', local: true, hash: sha('profile'),
  path: 'agentx/SKILL.md', reason: 'never-reveal' };
const release = { revision: 'aaa1234', homeRevision: 'def4567', digest: sha('plan'), retained: [],
  installed: { 'SKILL.md': sha('profile') }, observed: { 'SKILL.md': sha('manual') },
  source: { 'SKILL.md': sha('old'), 'references/served.md': sha('old timestamp') } };
const facts = { observedAt: '2026-11-12T11:22:56Z', schema: 1, profiles: [
  { name: 'test', skills: [row], history: [], release, privateNotes: 'never-reveal' }
] };

test('upstream, private overlay and post-release edit are independent facts', () => {
  const result = project(facts, bundle);
  expect(result.profiles[0].release.files).toEqual([expect.objectContaining({
    name: 'SKILL.md', changed: true, custom: true, update: true
  })]);
  expect(JSON.stringify(result)).not.toContain('never-reveal');
});

test('the inventory is bounded, GET only and independent of caller paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-page-'));
  try {
    const dir = path.join(root, 'config/operator-skill');
    fs.mkdirSync(dir, { recursive: true });
    const app = express();
    app.use('/api', createOperatorSkillRouter({ env: { AGENTX_INSTANCE_ROOT: root }, build: () => bundle }));
    await request(app).get('/api/catalog').expect(404);
    const file = path.join(dir, 'inventory.json');
    fs.writeFileSync(file, JSON.stringify(facts));
    const r = await request(app).get('/api/catalog?path=secret&profile=other').expect(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.data.profiles[0].name).toBe('test');
    await request(app).put('/api/catalog').expect(404);
    await request(app).post('/api/catalog').expect(404);
    fs.writeFileSync(file, 'never-reveal');
    const failure = await request(app).get('/api/catalog').expect(503);
    expect(failure.text).not.toContain('never-reveal');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rejects unexpected paths and malformed observations', () => {
  expect(() => project({ ...facts, profiles: [{ ...facts.profiles[0],
    skills: [{...row, path: '../credentials'}] }] }, bundle)).toThrow();
  expect(() => project({ ...facts, schema: 9 }, bundle)).toThrow();
});

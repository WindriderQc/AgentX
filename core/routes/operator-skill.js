'use strict';

/**
 * GET /api/operator-skill           what this instance would hand out
 * GET /api/operator-skill/download  the skill as a zip, ready to install
 */

const express = require('express');
const { readInventory } = require('../src/services/skillInventory');
const { buildOperatorSkill, archive } = require('../src/services/operatorSkill');
const { createServiceIdentity } = require('../../shared/serviceIdentity');

function createOperatorSkillRouter(options = {}) {
  const router = express.Router();
  // Core may sit behind a TLS-terminating gateway. Record the configured
  // browser origin when available; retain direct HTTP for standalone Core.
  const publicUrl = URL.parse((options.env || process.env).CORE_PUBLIC_URL || '');
  const publicOrigin = publicUrl && ['https:', 'http:'].includes(publicUrl.protocol) && publicUrl.origin;
  const build = (req) => (options.build || buildOperatorSkill)({
    revision: (options.revision || (() => createServiceIdentity({ service: 'agentx-core' }).revision))(),
    origin: publicOrigin || `${req.protocol}://${req.get('host') || 'unknown'}`,
  });
  const missing = (res) => res.status(404).json({
    ok: false, error: { code: 'OPERATOR_SKILL_UNAVAILABLE', message: 'This build does not carry the operator skill.' },
  });

  router.get('/', async (req, res, next) => {
    try {
      const skill = await build(req);
      if (!skill) return missing(res);
      return res.json({ ok: true, data: {
        name: skill.name, revision: skill.revision, generatedAt: skill.generatedAt,
        instanceSheet: skill.instanceSheet, download: `${req.baseUrl}/download`,
        files: skill.files.map(({ name, bytes }) => ({ name, bytes })),
      } });
    } catch (error) { return next(error); }
  });

  router.get('/catalog', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const skill = await build(req);
      if (!skill) return missing(res);
      const data = await readInventory((options.env || process.env).AGENTX_INSTANCE_ROOT, skill);
      if (!data) return res.status(404).json({ ok: false, error: { code: 'INVENTORY_NOT_CONFIGURED' } });
      return res.json({ ok: true, data });
    } catch {
      return res.status(503).json({ ok: false, error: { code: 'INVENTORY_UNAVAILABLE' } });
    }
  });

  router.get('/download', async (req, res, next) => {
    try {
      const skill = await build(req);
      if (!skill) return missing(res);
      const body = archive(skill, new Date(skill.generatedAt));
      const tag = /^[0-9a-f]{7,40}$/.test(skill.revision) ? skill.revision.slice(0, 8) : 'unknown';
      res.set({
        'Content-Type': 'application/zip', 'Content-Length': String(body.length), 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${skill.name}-skill-${tag}.zip"`,
      });
      return res.end(body);
    } catch (error) { return next(error); }
  });

  return router;
}

function mount(app) {
  app.get('/skills', (req, res) => {
    res.render('layouts/main', {
      pageView: '../pages/skills', title: 'AgentX • Skills', pageLanguage: 'fr',
      service: 'core', activePage: 'skills',
      headCss: '<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/css/skills.css">',
      footerJs: '<script src="/js/skills.js"></script>'
    });
  });
  app.use('/api/operator-skill', createOperatorSkillRouter());
}

module.exports = { createOperatorSkillRouter, mount };

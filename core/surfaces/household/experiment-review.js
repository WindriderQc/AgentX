'use strict';

const path = require('node:path');
const ejs = require('ejs');
const { controlResult, validateResult, resultText } = require('../../../shared/experimentResult');
const { review, reviewLayout } = require('../../openui/layouts');

const template = path.join(__dirname, 'pages/experiment-review.ejs');
const modes = { table: 'Tableau', overview: 'Vue d’ensemble', evidence: 'Cas en premier', text: 'Texte' };
const allowed = new Map([['view', ['screen']], ['from', ['nestor']], ['layout', Object.keys(modes)]]);

function selectView(url) {
  const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
  const seen = new Set();
  for (const [key, value] of query) {
    if (seen.has(key) || !allowed.get(key)?.includes(value)) return null;
    seen.add(key);
  }
  return { layout: query.get('layout') || 'table', embedded: seen.has('view'), from: seen.has('from') };
}

function registerExperimentReview({ app, screenPages, read = controlResult, compile = reviewLayout }) {
  app.get('/dad/experiments', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (screenPages.PAGES['experiment-review']?.href !== '/dad/experiments' || req.familyDevice || res.locals.familyDevicePinned) {
      return res.sendStatus(404);
    }
    const view = selectView(req.originalUrl);
    if (!view) return res.sendStatus(400);
    let report;
    try { report = validateResult(read()); }
    catch { return res.status(503).type('text').send('Comparaison indisponible. Le résultat ne peut pas être vérifié.'); }

    // The experiment contract owns every value, reason and decision. Only the
    // order of the three extra panels may come from a reviewed program.
    const program = Object.hasOwn(review, view.layout) && review[view.layout];
    const panels = program ? compile(program) : null;
    const fallback = Boolean(program && !panels);
    const layout = fallback ? 'table' : view.layout;
    const tabs = Object.entries(modes).map(([id, label]) => {
      const params = new URLSearchParams({ layout: id });
      if (view.embedded) params.set('view', 'screen');
      if (view.from) params.set('from', 'nestor');
      return { id, label, href: '/dad/experiments?' + params };
    });
    const decimal = n => n.toFixed(3).replace('.', ',');
    const count = n => n + ' / ' + report.total;
    const metrics = [['MRR@5', 'mrr5', decimal], ['Top 3', 'hits3', count], ['Top 5', 'hits5', count]]
      .map(([label, key, format]) => ({ label, before: format(report.baseline[key]), after: format(report.candidate[key]),
        max: key === 'mrr5' ? 1 : report.total, a: report.baseline[key], b: report.candidate[key] }));
    try {
      const html = await ejs.renderFile(template, { report, text: resultText(report), tabs, metrics, layout, fallback,
        embedded: view.embedded, panels: panels || ['scores', 'cas', 'verdict'] });
      res.type('html').send(html);
    } catch (error) { next(error); }
  });
}

// This command reads a sealed example. It cannot start a search, assert
// browser delivery or wait for OpenUI to parse the optional visual layout.
function controlReply(language) {
  const { criticalLosses } = validateResult(controlResult());
  const id = criticalLosses.join(', ');
  const source = 'core/experiment-review';
  return {
    text: language === 'en'
      ? 'This synthetic test rejects the variant. The critical evidence for case ' + id + ' drops out of the top five.'
      : 'Le contrôle synthétique rejette la variante. La preuve critique du cas ' + id + ' sort des cinq premiers résultats.',
    block: { id: 'b1', kind: 'page', title: 'AutoResearch', body: 'experiment-review' },
    metadata: { routingSource: source }, continuity: { status: 'not-required', source },
    tools: { authority: 'agentx/core', status: 'observed', receipts: [] }
  };
}

module.exports = { registerExperimentReview, controlReply };

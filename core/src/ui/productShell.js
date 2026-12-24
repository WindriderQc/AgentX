'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const ejs = require('ejs');
const { buildProductNavigation } = require('../../../shared/productNavigation');
const { normalizeTrustedRuntimeNavItems } = require('../extensions/trustedRuntimeNavigation');

const views = path.resolve(__dirname, '../../views');
function navigationLocals(app, res, extra = {}) {
  return { ...app.locals, ...res.locals, buildProductNavigation, service: 'core', activePage: '',
    trustedRuntimeNavItems: app.locals.agentxProfile === 'demo' ? []
      : normalizeTrustedRuntimeNavItems(app.locals.trustedRuntimeNavItems), ...extra };
}

function registerProductHome(app) {
  app.get(['/', '/portal', '/ecosystem'], (req, res) => {
    if (req.query.view === 'screen') require('../../../shared/screenView').allowScreenFrame(res);
    return res.render('layouts/main', {
      ...navigationLocals(app, res), pageView: '../pages/home', title: 'AgentX · Home',
      activePage: 'portal', bodyClass: 'product-home', pageLanguage: 'en',
      headCss: '<link rel="stylesheet" href="/css/home.css">',
      footerJs: '<script src="/js/home.js" defer></script>'
    });
  });
}

// The marker belongs to the Household shell. Only a reviewed projection
// reaches the browser, with the native presentation as the fallback.
function nestorMeta() {
  const { nestor, nestorLayout } = require('../../openui/layouts');
  const plan = nestorLayout(nestor.default);
  return plan ? `<meta name="nestor-layouts" content="${ejs.escapeXML(JSON.stringify(plan))}">` : '';
}

// Static surfaces use the same EJS navigation as Core, Benchmark and RAG.
// No public configuration API or client-side catalogue is needed.
function surfacePage(app, file, { activePage, householdControls = false, nestorLayouts = false } = {}) {
  return async (_req, res, next) => {
    try {
      const [source, nav, icons] = await Promise.all([
        fs.readFile(file, 'utf8'),
        res.locals.showNav === false ? '' : ejs.renderFile(path.join(views, 'partials/nav.ejs'), navigationLocals(app, res, { activePage, householdControls })),
        ejs.renderFile(path.join(views, 'partials/app-icons.ejs'))
      ]);
      const assets = icons + '<link rel="stylesheet" href="/css/local-fonts.css">'
        + '<link rel="stylesheet" href="/vendor/fontawesome/6.4.0/css/all.min.css">'
        + '<link rel="stylesheet" href="/css/product-shell.css">';
      const page = nestorLayouts ? source.replace('<!-- nestor-layouts -->', nestorMeta) : source;
      res.type('html').send(page.replace('<!-- product-navigation -->', nav).replace('</head>', assets + '</head>'));
    } catch (error) { next(error); }
  };
}

function householdPage(app, file) {
  const names = { '/voice-lab': 'voice-lab', '/voice-lab/devices': 'voice-lab', '/voice-lab/personas': 'voice-lab', '/voice-personas/debug': 'voice-lab',
    '/device-check': 'device-check', '/lecture/parents': 'dad-family', '/lecture/parents.html': 'dad-family',
    '/voice': 'dad', '/voice.html': 'dad', '/voix': 'dad',
    '/voice-personas': 'dad-memories', '/voice-personas.html': 'dad-memories' };
  return (req, res, next) => {
    const pathname = req.path.replace(/\/+$/, '') || '/';
    return surfacePage(app, file, { nestorLayouts: true, householdControls: !pathname.startsWith('/voice-lab'),
      activePage: names[pathname] || pathname.slice(1).replaceAll('/', '-') })(req, res, next);
  };
}

module.exports = { registerProductHome, surfacePage, householdPage };

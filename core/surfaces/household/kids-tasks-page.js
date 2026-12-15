'use strict';
const path = require('node:path');
const { allowScreenFrame } = require('../../../shared/screenView');

function registerKidsTasksPage(app) {
  app.get(['/kid', '/kids'], (req, res, next) => {
    const { view } = req.query;
    if (view === undefined && /^\/kids\/?$/i.test(req.path)) return next();
    if (view !== undefined && view !== 'screen') return res.status(400).type('text').send('Vue indisponible.');
    if (view === 'screen') allowScreenFrame(res);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(path.join(__dirname, 'public/kids-tasks-screen.html'));
  });
}
module.exports = { registerKidsTasksPage };

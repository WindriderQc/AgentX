'use strict';

const assert = require('node:assert/strict');
const { runView } = require('./nestorIssSceneJourney.cjs');
const display = require('../../surfaces/household/family-display-tool');

const open = "Ouvre l'atelier de maths.";
const reopen = "Rouvre l'atelier de maths.";
const decline = "N'ouvre pas l'atelier de maths.";
const calculation = 'Combien font 84 divisés par 7 ?';
const service = { id: 'math-lab', label: 'Math Lab', mode: 'frame', family: true, href: '/workshop/math-lab.html?level=numbers' };

const fixture = {
  service, open, reopen, leave: [decline, calculation],
  mount(app, pathname) {
    app.get(pathname, (req, res) => {
      assert.equal(req.query.level, 'numbers');
      res.type('html').send('<h1 data-level="numbers">Math Lab</h1>');
    });
  },
  async readScene(frame) {
    const title = frame.getByRole('heading', { name: 'Math Lab' });
    await title.waitFor({ state: 'visible' });
    return title.getAttribute('data-level');
  },
  modelReply(body) {
    const last = body.messages.at(-1);
    if (last.role === 'tool') return 'Voici. <show kind="page">math-lab</show>';
    if (last.content.endsWith(calculation)) return '12';
    if (last.content.endsWith(decline)) return 'D’accord. <show kind="page">math-lab</show>';
    assert.ok([open, reopen].some(text => last.content.endsWith(text)));
    const tool = body.tools.find(t => t.function.name === display.NAME);
    assert.ok(tool.function.parameters.properties.view.enum.includes(service.id));
    return { message: { tool_calls: [{ function: { name: display.NAME, arguments: { view: service.id } } }] } };
  }
};

module.exports = { fixture };
if (require.main === module) runView(fixture).catch(error => { console.error(error); process.exitCode = 1; });

'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function run() {
  const app = express();
  app.use('/chat', express.static(path.resolve(__dirname, '../../public/js/chat')));
  app.get('/', (_req, res) => res.send('<main><select id="thinkingMode"></select><select id="samplingPreset"></select></main>'));
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await new Promise(resolve => server.once('listening', resolve));
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    const result = await page.evaluate(async () => {
      const controls = await import('/chat/chat-generation-controls.js');
      const elements = {
        thinkingMode: document.querySelector('#thinkingMode'), samplingPreset: document.querySelector('#samplingPreset'),
        generationContract: { thinkingValues: [false, 'low', 'high', 'xhigh'], thinkingLevels: ['low', 'high', 'xhigh'],
          defaultThink: 'high', samplingPresets: [{ id: 'direct', label: 'Direct', thinking: 'off', options: { temperature: 0.7 } }] }
      };
      elements.thinkingMode.dataset.preferred = 'on';
      controls.syncGenerationControls(elements);
      const legacy = controls.thinkingRequest(elements);
      const options = { temperature: 2, num_predict: 256 };
      const native = controls.samplingOptions(elements, options);
      elements.samplingPreset.value = 'direct';
      controls.selectGenerationSetting(elements, elements.samplingPreset);
      const recipe = controls.samplingOptions(elements, options);
      const effort = controls.thinkingRequest(elements);
      elements.thinkingMode.value = 'low';
      controls.selectGenerationSetting(elements, elements.thinkingMode);
      const changed = [elements.thinkingMode.value, elements.samplingPreset.value];
      elements.hostInput = { value: 'openclaw' };
      elements.modelSelect = { value: 'openclaw:agent:fixture' };
      controls.syncGenerationControls(elements);
      const agent = controls.thinkingRequest(elements);
      elements.hostInput.value = 'hermes';
      elements.modelSelect.value = 'hermes:agent:fixture';
      elements.numPredict = {};
      elements.numCtx = {};
      const sources = await import('/chat/chat-execution-sources.js');
      sources.syncSourceControls(elements);
      const hermes = { thinking: controls.thinkingRequest(elements), sampling: elements.samplingPreset.disabled,
        tokens: elements.numPredict.disabled, context: elements.numCtx.disabled, label: elements.thinkingMode.selectedOptions[0].textContent };
      return { legacy, native, recipe, effort, changed, agent, hermes };
    });
    assert.deepEqual(result, {
      legacy: { thinkingMode: 'high' }, native: { num_predict: 256 },
      recipe: { num_predict: 256, temperature: 0.7, sampling_preset: 'direct' },
      effort: { thinkingMode: 'off', think: false }, changed: ['low', 'native'], agent: {},
      hermes: { thinking: {}, sampling: true, tokens: true, context: true, label: 'Agent profile' }
    });
    console.log('Playground effort, sampling and native agent controls passed.');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}
run().catch(err => { console.error(err); process.exitCode = 1; });

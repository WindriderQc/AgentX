'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Run the browser module's actual exports without its browser-only imports.
const source = fs.readFileSync(path.resolve(__dirname, '../../public/js/chat/chat-config.js'), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const context = {};
vm.runInNewContext(`${source}\nthis.readResidents = getHostRunningModels; this.chatState = getHostChatState; this.manualOrder = manualHostOrder;`, context);
const read = context.readResidents;
const saved = { loadedModel: 'saved-resident', loadedModels: ['saved-resident', 'saved-embedding'] };

test.each([undefined, {}, { runningModels: [] }, { online: false, runningModels: [] },
  { observation: { status: 'unavailable' }, runningModels: [{ name: 'old-observation' }] },
  { observation: { status: 'stale' }, runningModels: [{ name: 'old-observation' }] }
])('absent, empty or unusable live observation cannot resurrect persisted models: %j', live => {
  expect(read({ ...saved, live })).toEqual([]);
});

test('current observations, including legacy live shapes, stay readable', () => {
  expect(read({ ...saved, live: { online: true, observation: { status: 'fresh' },
    runningModels: [{ name: 'current-resident' }, { model: 'current-embedding' }] } }))
    .toEqual(['current-resident', 'current-embedding']);
  expect(read({ ...saved, live: { runningModels: [{ name: 'legacy-live-resident' }] } }))
    .toEqual(['legacy-live-resident']);
});

test.each([undefined, { online: true, runningModels: [], observation: { status: 'fresh' } },
  { online: true, runningModels: [{ name: 'old-observation' }], observation: { status: 'stale' } }
])('the full manual view never promotes a previous exchange to observed residency: %j', live => {
  const host = 'http://synthetic-host:11434';
  const elements = { hostInput: { value: host }, routingModeSelect: { value: 'manual' },
    modelSelect: { value: 'explicit-model' } };
  const state = { settings: {}, sessionLoadedModel: { host, model: 'last-exchange-model' },
    hostPreferencesByUrl: new Map([[host, { ...saved, live, status: 'ready', pinnedModels: [] }]]) };
  const result = context.chatState(elements, state, {});
  expect(result.available).toBe(true);
  expect(result.runningModels).toEqual([]);
  expect(result.selectedBasis).toBe('selected');
  expect(result.reason).not.toContain('last-exchange-model');
});

test('manual display alphabetizes CPU hosts without changing inventory priority', () => {
  const inventory = [{ name: 'Beta CPU' }, { name: 'Alpha CPU' }];
  expect(context.manualOrder(inventory).map(host => host.name)).toEqual(['Alpha CPU', 'Beta CPU']);
  expect(inventory[0].name).toBe('Beta CPU');
});

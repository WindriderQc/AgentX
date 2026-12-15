'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../../public/js/nerve-center-principal-model.js'), 'utf8');

function card(extra = {}) {
  const window = { NerveCenterShared: { escapeHtml: value => String(value ?? '').replace(/[&<>"']/g, ''), ...extra.shared } };
  vm.runInNewContext(source, { window, document: extra.document || {}, globalThis: {}, Toast: extra.toast, JSON });
  return window.NerveCenterPrincipalModel;
}

const principal = (options, extra = {}) => ({
  available: true, selected: 'standard', model: 'everyday:27b', contextSize: 196608, hostUrl: 'http://host:11434',
  choicesRevision: 2, divergentRoutes: [], options, ...extra
});
const bothSet = () => [
  { value: 'standard', label: 'Standard', model: 'everyday:27b' },
  { value: 'abliterated', label: 'Abliterated', model: 'open:27b' }
];

// A tiny DOM: elements by id, the pick buttons by class, with listeners.
function fakeDom() {
  const element = (extra = {}) => {
    const listeners = {};
    return { hidden: false, disabled: false, textContent: '', innerHTML: '', value: '', dataset: {}, ...extra,
      addEventListener: (type, fn) => { listeners[type] = fn; }, fire: type => listeners[type]?.(), focus() {} };
  };
  const picks = [element({ dataset: { option: 'standard' } }), element({ dataset: { option: 'abliterated' } })];
  const byId = {
    ncPrincipalConfirm: element({ hidden: true }), ncPrincipalApply: element(), ncPrincipalConfirmText: element(),
    ncPrincipalConfirmCancel: element(), ncPrincipalEditor: element({ hidden: true }), ncPrincipalCancel: element(), ncPrincipalSave: element()
  };
  byId.ncPrincipalCard = { querySelectorAll: selector => (selector === '.nc-principal-pick' ? picks : []) };
  return { document: { getElementById: id => byId[id] || null }, byId, picks };
}

describe('Nerve Center principal model card', () => {
  it('shows the model each option names and which one is in use', () => {
    const html = card().build(principal(bothSet()));
    expect(html).toMatch(/aria-checked="true"\s+data-option="standard"/);
    expect(html).toContain('<code class="nc-choice-model">everyday:27b</code>');
    expect(html).toContain('<span class="nc-choice-state">in use</span>');
    expect(html).toContain('open:27b');
    expect(html).toContain('Choose the Abliterated model');
    expect(html).toContain('196K ctx');
    expect(html).not.toContain('Not set');
    expect(html).not.toContain('nc-pop-note');
  });

  it('on a fresh install shows both options unset and nothing to switch to', () => {
    const html = card().build(principal([
      { value: 'standard', label: 'Standard', model: null },
      { value: 'abliterated', label: 'Abliterated', model: null }
    ], { available: false, selected: null, model: null }));
    expect(html.match(/Not set/g)).toHaveLength(2);
    expect(html).toContain('Choose a model installed on http://host:11434 for Standard and Abliterated');
    expect(html).toContain('Configure the principal pin first.');
    expect(html.match(/class="nc-choice-pick nc-principal-pick"[^>]*disabled>/g)).toHaveLength(2);
  });

  it('flags the dock icon when the switch needs attention', () => {
    const tool = card();
    expect(tool.summary(principal(bothSet()))).toEqual({ title: 'Principal model: Standard · everyday:27b', attention: false });
    expect(tool.summary(principal(bothSet(), { divergentRoutes: ['chat'] })).attention).toBe(true);
    expect(tool.summary(principal(bothSet(), { selected: null })).title).toBe('Principal model: none · everyday:27b');
    expect(tool.summary(null)).toBeNull();
  });

  it('switches only after the pick is confirmed, then reloads', async () => {
    const dom = fakeDom();
    const calls = [];
    const toasts = [];
    let reloaded = 0;
    const tool = card({
      document: dom.document,
      toast: { success: text => toasts.push(text), error: text => toasts.push(`error ${text}`) },
      shared: {
        fetchJson: async (url, options) => { calls.push([url, JSON.parse(options.body)]); return { status: 'success', data: { model: 'open:27b' } }; },
        invalidateEcosystemSnapshot: () => {}
      }
    });
    tool.attach(principal(bothSet()), async () => { reloaded += 1; });
    dom.picks[0].fire('click');
    expect(dom.byId.ncPrincipalConfirm.hidden).toBe(true);
    dom.picks[1].fire('click');
    expect(dom.byId.ncPrincipalConfirm.hidden).toBe(false);
    expect(dom.byId.ncPrincipalConfirmText.innerHTML).toContain('<strong>Abliterated</strong>');
    expect(calls).toHaveLength(0);
    await dom.byId.ncPrincipalApply.fire('click');
    expect(calls).toEqual([['/api/nerve-center/principal-model', { selected: 'abliterated', expectedModel: 'everyday:27b' }]]);
    expect(toasts).toEqual(['Principal model: open:27b']);
    expect(reloaded).toBe(1);
  });

  it('saves a choice with the revision it showed, through the choices route', () => {
    expect(source).toContain("'/api/nerve-center/principal-model/choices'");
    expect(source).toContain('expectedRevision: principalModel.choicesRevision');
    expect(source).toContain("'/api/nerve-center/principal-model/installed'");
  });
});

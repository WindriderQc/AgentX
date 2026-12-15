const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../../public/js/nerve-center-runtime-topology.js'), 'utf8');

function card() {
  const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const window = { NerveCenterShared: { escapeHtml } };
  vm.runInNewContext(source, { window, Date });
  return window.NerveCenterRuntimeTopology;
}

const endpoint = (url, role, extra = {}) => ({ url, role, hostName: null, resources: ['gpu-a'], pins: [{ model: 'main:q8', contextSize: 196608 }],
  online: true, pinsResident: true, ready: true, reason: null, ...extra });

describe('Nerve Center runtime topology card', () => {
  it('shows no mode icon when no topology is declared', () => {
    expect(card().build({ configured: false, valid: true, groups: [] })).toBe('');
    expect(card().summary({ configured: false, valid: true, groups: [] })).toBeNull();
  });

  it('reports an invalid declaration without showing its content', () => {
    const topology = { configured: true, valid: false, code: 'runtime_topology_configuration_invalid', groups: [] };
    expect(card().build(topology)).toContain('declaration is invalid');
    expect(card().summary(topology)).toMatchObject({ attention: true, switching: false });
  });

  it('marks the running mode, explains the others and offers no switch', () => {
    const html = card().build({ configured: true, valid: true, observedAt: new Date().toISOString(), groups: [{
      id: 'dual-gpu', label: 'Dual GPU', activeMode: 'pooled', state: 'active', modes: [
        { id: 'lanes', label: 'Two lanes', status: 'inactive', endpoints: [endpoint('http://h:11437', 'conversation', { ready: false, online: false, reason: 'offline' })] },
        { id: 'pooled', label: 'Pooled', status: 'active', endpoints: [endpoint('http://h:11434', 'pooled')] }
      ] }] });
    expect(html).toMatch(/aria-checked="true"\s+data-group="dual-gpu" data-mode="pooled"/);
    expect(html).toContain('<span class="nc-choice-state">running now</span>');
    expect(html).toContain('<span class="nc-choice-state">parked</span>');
    expect(html).toContain('runtime not reachable');
    expect(html).toContain('main:q8 · 196608');
    // Without an actuator every mode is shown but none can be picked.
    expect(html.match(/nc-topology-target"/g)).toHaveLength(2);
    expect(html.match(/data-mode="[^"]+" disabled>/g)).toHaveLength(2);
    expect(html).not.toMatch(/<select|nc-topology-confirm/);
  });

  it('escapes declared labels', () => {
    const html = card().build({ configured: true, valid: true, observedAt: new Date().toISOString(), groups: [{
      id: 'g', label: '<b>x</b>', activeMode: null, state: 'none_active', modes: [] }] });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('No declared mode is running.');
  });
});

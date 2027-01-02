'use strict';

// Turn-bound view selection. It is not an MCP or owner tool, and it cannot
// accept URLs, physical actions, or a target supplied by conversation history.
const NAME = 'family_open_view';
const HANDOFF = 'forge-3d';
// Session grants select capabilities. The registered destination owns its URL.
const shared = ['iss', 'math-lab'];
const learning = [...shared, 'earth', 'ecosystem'];
const grants = new Map([
  ['private/personal_operator/personal', { ids: shared }],
  ['child/kidx_nestor/family', { ids: learning, handoff: true }]
]);
const guidance = 'Use this tool for a requested view in its enum. A page block cannot select one of those views. A selection is a proposal until the browser reports the display. Other questions still need their own answer.';

function resolveView(catalog, body, { frameOnly = false } = {}) {
  const target = catalog.parse(body);
  return target && (!frameOnly || catalog.mode(target) === 'frame')
    ? { id: target.page, target: catalog.canonical(target), title: catalog.label(target) } : null;
}

function forSession({ access, session, catalog, browser, requestsForge, signal, declinedView }) {
  const grant = grants.get([access, session.packId, session.scopeId].join('/'));
  return grant && bind({ catalog, ids: grant.ids, browser: browser && grant.handoff && requestsForge, signal, declinedView });
}

function bind({ catalog, browser, signal, ids = learning, declinedView }) {
  const views = new Map();
  for (const id of ids) {
    const view = resolveView(catalog, id, { frameOnly: true });
    if (view) views.set(id, view);
  }
  if (browser) views.set(HANDOFF, { id: HANDOFF, title: 'Forge 3D' });
  if (!views.size) return null;
  const definition = { type: 'function', function: { name: NAME,
    description: [
      'Open an available digital view requested by the current speaker. Select by meaning, including ordinary Quebec French. Do not call for negation, quotation, discussion or an unrelated action.',
      views.has('iss') && 'ISS opens the international space station 3D scene. Pass times and facts about the sky are separate questions. Opening needs no observer location.',
      views.has('math-lab') && 'For the interactive math workshop or doing math in 3D use Math Lab. Standalone arithmetic needs no workshop.',
      views.has(HANDOFF) && 'Forge opens the separate editor. Ask the speaker to repeat a project creation request inside Forge.',
      'Available: ' + [...views.values()].map(view => view.id + ' = ' + view.title).join('; ')
    ].filter(Boolean).join(' '),
    parameters: { type: 'object', additionalProperties: false, required: ['view'],
      properties: { view: { type: 'string', enum: [...views.keys()] } } } } };
  let selected;
  return {
    definition, has: id => views.has(id),
    get selected() { return signal.aborted ? null : selected; },
    execute(args) {
      if (signal.aborted) return { error: 'TURN_CANCELLED' };
      if (selected) return { error: 'VIEW_ALREADY_SELECTED' };
      const view = args && Object.keys(args).length === 1 ? views.get(args.view) : null;
      if (!view) return { error: 'VIEW_UNAVAILABLE' };
      if (declinedView === '*' || view.id === declinedView) return { error: 'VIEW_DECLINED' };
      selected = view;
      return { view: view.id, status: 'selected', browserApplied: false,
        message: 'Core selected the view. Do not claim it has loaded or that any project was created.' };
    },
  };
}

// A tool-driven drawing can have an operation without the explicit
// familyDrawing flag. Keep the conversation and its live card together.
function handoff(navigation, evidence, display, picture) {
  if (evidence?.status !== 'observed' || navigation?.selected?.id !== HANDOFF || picture) return null;
  if (display.some(block => block.kind === 'image' && (block.source === 'draw' || block.operation?.id))) return null;
  return HANDOFF;
}

function answer(navigation, name, args, at, source = 'model') {
  const value = name === NAME ? navigation.execute(args) : { error: 'UNKNOWN_TOOL' };
  return { message: { role: 'tool', tool_name: name, content: JSON.stringify(value) },
    receipt: { tool: name, ...value, status: value.error ? 'refused' : 'completed', at, source } };
}

// A policy opening (including a completed pass read) and a served tool call
// converge before the one browser presentation. Keep their provenance distinct.
async function present({ navigation, policy, evidence, display, visuals, event, family, language }) {
  if (policy?.target && navigation?.has(policy.id) && !navigation.selected) {
    const { receipt } = answer(navigation, NAME, { view: policy.id }, new Date().toISOString(), 'surface_policy');
    if (receipt.status !== 'completed') return { display, evidence };
    evidence = { ...(evidence || { status: 'observed', authority: 'agentx/core', offered: [] }),
      receipts: [...(evidence?.receipts || []), receipt] };
  }
  const selected = navigation?.selected;
  const view = selected && (policy || evidence?.status === 'observed') ? selected : policy;
  if (!view?.target || display.some(block => block.kind === 'page' && block.body === view.target)) return { display, evidence };
  const block = await visuals.present({ id: 'b' + (display.length + 1), kind: 'page', title: view.title, body: view.target }, { family, language });
  event('show', { block });
  return { display: [...display, block], evidence };
}

module.exports = { NAME, HANDOFF, guidance, resolveView, forSession, bind, handoff, answer, present };

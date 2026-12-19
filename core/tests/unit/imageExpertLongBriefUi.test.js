'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const contract = require('../../public/js/image-brief-constraints');
const source = fs.readFileSync(path.join(__dirname, '../../public/js/image-expert.js'), 'utf8');
const manifest = { version: 1, items: [{ id: 'title', kind: 'exact-text', text: 'EXACT TITLE' }] };
const sessionId = '11111111-1111-4111-8111-111111111111';
class Element {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.value = ''; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 10; }
  get options() { return this.children; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  dispatchEvent(event) { return Promise.all((this.listeners[event.type] || []).map(handler => handler(event))); }
  focus() {}
}
const settle = async () => { for (let count = 0; count < 80; count++) await Promise.resolve(); };
async function expert({ prompt = 'x'.repeat(9958), constraints = manifest, available = true, sessionPending, turnError, delayedFailure = false,
  prepareReferences, references, inspection, savedTurn, savedTurns = [], inspectionFence = null, omitInspectionFence = false,
  referenceCount = 1, inspectionAvailable = true, inspectionSource = 'agentx-vision' } = {}) {
  const elements = new Map(), get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const current = { ready: true, locked: false, prompt, profile: 'quality', width: 1024, height: 576, referenceCount, referenceEpoch: 1, seed: '73', constraints, references };
  const getContext = () => {
    let constraintsInvalid = false;
    try { if (current.prompt.length > contract.MAX_BRIEF) throw Error(); contract.composeBrief(current.prompt, current.constraints); } catch { constraintsInvalid = true; }
    return { ...current, constraintsInvalid };
  };
  const posts = [], sessions = [], turns = [], apply = jest.fn((text, receipt) => { current.prompt = text; current.receipt = receipt; });
  if (savedTurn || savedTurns.length) { sessions.push({ sessionId, label: 'Saved fixture', createdAt: '2026-01-01T00:00:00Z' }); turns.push(...(savedTurn ? [savedTurn] : savedTurns)); }
  let next = 0;
  const fetch = jest.fn(async (url, options) => {
    const body = options.method === 'POST' ? JSON.parse(options.body) : null;
    if (body) posts.push({ url, body });
    let data;
    if (url.endsWith('/status')) data = { available, resources: [], routing: {},
      ...(inspectionAvailable !== null && { referenceInspection: { supported: true, available: inspectionAvailable, source: inspectionSource } }) };
    else if (url.endsWith('/sessions') && body) {
      if (sessionPending) await sessionPending;
      const session = { sessionId, label: 'Fixture', createdAt: '2026-01-01T00:00:00Z' }; sessions.push(session); data = { session };
    } else if (url.endsWith('/sessions')) data = { sessions };
    else if (url.endsWith('/turns') && body) {
      const visualPrompt = 'A condensed scene, retaining the complete intent.';
      const turn = { id: body.clientTurnId, mode: body.mode, input: body.message, context: body.context, state: 'completed', events: [], envelope: {},
        proposal: { visualPrompt, prompt: contract.compose(visualPrompt, body.context.constraints), constraints: body.context.constraints,
          profile: body.context.profile, width: body.context.width, height: body.context.height } };
      if (turnError && !turns.length) { turn.state = 'failed'; turn.error = turnError; delete turn.proposal; }
      if (inspection) turn.inspection = { ...inspection, references: body.context.references || [] };
      turns.push(turn); data = { turn: delayedFailure && turn.state === 'failed' ? { ...turn, state: 'accepted', error: undefined } : turn };
    } else if (url.endsWith('/turns')) data = { turns: turns.slice(-50), ...(!omitInspectionFence && { inspectionFence }) };
    else throw new Error(`Unexpected fixture endpoint: ${url}`);
    return { ok: true, json: async () => ({ ok: true, ...data }) };
  });
  const context = vm.createContext({ document: { getElementById: get, createElement: tag => new Element(tag) }, fetch,
    ImageBriefConstraints: contract, ImageTextPolicy: require('../../public/js/image-text-policy'), Intl, Date, URLSearchParams, location: { search: '' },
    localStorage: { getItem: () => savedTurn || savedTurns.length ? sessionId : '', setItem() {}, removeItem() {} }, crypto: { randomUUID: () => `turn-${++next}` },
    setTimeout: jest.fn(), clearTimeout() {} });
  vm.runInContext(source, context);
  const restoreBrief = jest.fn(saved => { current.prompt = saved.prompt; current.constraints = saved.constraints; });
  const prepare = prepareReferences || jest.fn(async () => current.references || []);
  const controller = context.AgentXImageExpert.mount({ getContext, apply, restoreBrief, prepareReferences: prepare,
    matchReferences: selected => JSON.stringify(selected) === JSON.stringify(current.references) }); await settle();
  const fire = async (id, type = 'click') => { await get(id).dispatchEvent({ type, preventDefault() {} }); await settle(); };
  return { get, fire, current, getContext, controller, posts, turns, apply, restoreBrief, prepare };
}

test('planning retains a 9958-character brief with exact constraints and allows applying an 8000-budget proposal', async () => {
  const ui = await expert(), original = ui.current.prompt;
  expect(ui.get('imagex-plan').disabled).toBe(false);
  expect(ui.get('imagex-planning-help').textContent).toContain('long brief is kept');
  expect(ui.get('imagex-planning-help').textContent).toContain('Chosen format: 1024 × 576');
  await ui.fire('imagex-plan');
  expect(ui.posts).toHaveLength(2);
  expect(ui.posts[1].body).toMatchObject({ mode: 'plan', context: { prompt: original, constraints: manifest, referenceCount: 1 } });
  expect(ui.get('imagex-proposal-original').textContent).toBe(original);
  expect(ui.get('imagex-apply').disabled).toBe(false);
  await ui.fire('imagex-apply');
  expect(ui.apply).toHaveBeenCalledWith('A condensed scene, retaining the complete intent.', { sessionId, turnId: 'turn-1' });
  expect(ui.current.seed).toBe('73'); expect(ui.current.referenceEpoch).toBe(1);
});
test.each([{ label: 'text', prompt: 'x'.repeat(32001) }, { label: 'whitespace', prompt: ' '.repeat(32001) }])('an over-budget $label brief remains intact and refuses before creating a session', async ({ prompt }) => {
  const ui = await expert({ prompt, constraints: undefined });
  expect(ui.get('imagex-plan').disabled).toBe(true);
  await ui.fire('imagex-plan');
  expect(ui.posts).toHaveLength(0); expect(ui.current.prompt).toBe(prompt);
  expect(ui.get('imagex-notice').textContent).toContain('32,000');
});
test('a valid raw brief whose exact constraint block exceeds the planning budget is refused', async () => {
  const ui = await expert({ prompt: 'x'.repeat(31990) });
  await ui.fire('imagex-plan'); expect(ui.posts).toHaveLength(0);
  expect(ui.get('imagex-notice').textContent).toContain('32,000');
});
test.each([{ label: 'text', message: 'x'.repeat(32001) }, { label: 'whitespace', message: ' '.repeat(32001) }])('an over-budget $label advice draft stays intact without blocking brief preparation', async ({ message }) => {
  const ui = await expert(); ui.get('imagex-message').value = message; await ui.fire('imagex-message', 'input');
  expect(ui.get('imagex-plan').disabled).toBe(false); expect(ui.get('imagex-send').disabled).toBe(true);
  await ui.fire('imagex-chat-form', 'submit'); expect(ui.posts).toHaveLength(0);
  await ui.fire('imagex-plan'); expect(ui.posts[1].body.mode).toBe('plan'); expect(ui.get('imagex-message').value).toBe(message);
  expect(ui.get('imagex-message-counter').dataset.invalid).toBe('true');
});
test('a 32000-character consultation message is sent without trimming its whitespace or terminal sentinel', async () => {
  const ui = await expert(), message = '  ' + 'x'.repeat(31989) + ' END \n   ';
  expect(message.length).toBe(32000);
  ui.get('imagex-message').value = message; await ui.fire('imagex-message', 'input');
  expect(ui.get('imagex-send').disabled).toBe(false);
  await ui.fire('imagex-chat-form', 'submit'); expect(ui.posts[1].body.message).toBe(message);
});
test('editing a proposal beyond the final budget preserves the edit and blocks apply including the constraint suffix', async () => {
  const ui = await expert(); await ui.fire('imagex-plan');
  ui.get('imagex-proposal-prompt').value = 'x'.repeat(7990); await ui.fire('imagex-proposal-prompt', 'input');
  expect(ui.get('imagex-apply').disabled).toBe(true);
  await ui.fire('imagex-apply'); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.get('imagex-proposal-prompt').value).toBe('x'.repeat(7990));
});
test('a padded proposal above 8000 raw units stays intact and blocks Apply even when its trimmed composition fits', async () => {
  const ui = await expert({ constraints: { version: 1, items: [] } }); await ui.fire('imagex-plan');
  const prompt = ' '.repeat(20) + 'x'.repeat(7990);
  expect(contract.compose(prompt, ui.current.constraints)).toHaveLength(7990);
  ui.get('imagex-proposal-prompt').value = prompt; await ui.fire('imagex-proposal-prompt', 'input');
  expect(ui.get('imagex-apply').disabled).toBe(true);
  await ui.fire('imagex-apply'); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.get('imagex-proposal-prompt').value).toBe(prompt);
  ui.get('imagex-proposal-prompt').value = 'x'.repeat(7990); await ui.fire('imagex-proposal-prompt', 'input');
  expect(ui.get('imagex-apply').disabled).toBe(false);
});
test.each(['prompt', 'seed', 'referenceEpoch'])('a changed %s still blocks stale proposal application', async field => {
  const ui = await expert(); await ui.fire('imagex-plan');
  ui.current[field] = field === 'referenceEpoch' ? 2 : 'Changed'; ui.controller.refresh();
  expect(ui.get('imagex-apply').disabled).toBe(true);
  await ui.fire('imagex-apply'); expect(ui.apply).not.toHaveBeenCalled();
});
test('invalid exact constraints prevent consultation while preserving their text', async () => {
  const constraints = { version: 1, items: [{ id: 'title', kind: 'exact-text', text: 'x'.repeat(301) }] };
  const ui = await expert({ constraints }); await ui.fire('imagex-plan');
  expect(ui.posts).toHaveLength(0); expect(ui.current.constraints).toEqual(constraints);
  expect(ui.get('imagex-plan').disabled).toBe(true);
});
test('a reference identity changed while creating a session invalidates the original proposal', async () => {
  let release; const sessionPending = new Promise(resolve => { release = resolve; });
  const ui = await expert({ sessionPending }); await ui.fire('imagex-plan');
  ui.current.referenceEpoch += 1; release(); await settle();
  expect(ui.posts).toHaveLength(2); expect(ui.get('imagex-apply').disabled).toBe(true);
});
test('Hermes unavailability explains manual reduction while leaving the complete draft untouched', async () => {
  const ui = await expert({ available: false }), original = ui.current.prompt;
  expect(ui.get('imagex-plan').disabled).toBe(true);
  expect(ui.get('imagex-planning-help').textContent).toContain('unavailable');
  await ui.fire('imagex-plan'); expect(ui.posts).toHaveLength(0); expect(ui.current.prompt).toBe(original);
});

test('brief preparation sends its own instruction and preserves an unrelated advice draft', async () => {
  const ui = await expert();
  ui.get('imagex-message').value = 'A question I have not sent';
  ui.get('imagex-plan-instruction').value = 'Keep the central character';
  await ui.fire('imagex-plan');
  expect(ui.posts[1].body.message).toBe('Keep the central character');
  expect(ui.get('imagex-message').value).toBe('A question I have not sent');
  expect(ui.get('imagex-proposal-panel').hidden).toBe(false);
  expect(ui.get('imagex-proposal-panel').open).toBe(true);
  await ui.fire('imagex-apply');
  expect(ui.get('imagex-proposal-panel').open).toBe(false);
});
test('an oversized planning instruction remains intact and refuses before session creation', async () => {
  const ui = await expert(); ui.get('imagex-plan-instruction').value = 'x'.repeat(32001);
  await ui.fire('imagex-plan-instruction', 'input');
  expect(ui.get('imagex-plan').disabled).toBe(true);
  expect(ui.get('imagex-instruction-counter').textContent).toContain('32');
  await ui.fire('imagex-plan'); expect(ui.posts).toHaveLength(0);
  expect(ui.get('imagex-plan-instruction').value).toHaveLength(32001);
});
test('a ready brief still explains direct creation when Hermes is unavailable', async () => {
  const ui = await expert({ available: false, prompt: 'An owl in a workshop' });
  expect(ui.get('imagex-planning-help').textContent).toContain('create directly');
  expect(ui.posts).toHaveLength(0);
});

test('advice stays accessible during rendering while proposal application is locked', async () => {
  const ui = await expert(); ui.current.locked = true; ui.controller.refresh();
  ui.get('imagex-message').value = 'A question about the recipe'; await ui.fire('imagex-message', 'input');
  expect(ui.get('imagex-send').disabled).toBe(false);
  await ui.fire('imagex-chat-form', 'submit');
  expect(ui.posts[1].body.mode).toBe('consult');
  expect(ui.get('imagex-apply').disabled).toBe(true);
});

test.each([false, true])('a rejected format is explained beside the brief, never left running (accepted response: %s)', async delayedFailure => {
  const ui = await expert({ turnError: 'Image expert changed the requested width', delayedFailure });
  const original = ui.current.prompt;
  await ui.fire('imagex-plan');
  expect(ui.get('imagex-notice').textContent).toContain('chosen width');
  expect(ui.get('imagex-notice').textContent).toContain('1024 × 576');
  expect(ui.get('imagex-notice').textContent).toContain('No image');
  expect(ui.get('imagex-notice').textContent).not.toContain('is working');
  expect(ui.get('imagex-chat-notice').textContent).toBe(ui.get('imagex-notice').textContent);
  expect(ui.get('imagex-proposal-panel').hidden).toBe(true);
  expect(ui.get('imagex-recovery').hidden).toBe(false);
  expect(ui.get('imagex-use-brief').hidden).toBe(true);
  expect(ui.get('imagex-retry').disabled).toBe(false);
  expect(ui.current.prompt).toBe(original); expect(ui.apply).not.toHaveBeenCalled();
  await ui.fire('imagex-retry');
  expect(ui.posts).toHaveLength(3);
  expect(ui.posts[2].body.context).toEqual(ui.posts[1].body.context);
  expect(ui.posts[2].body.message).toBe(ui.posts[1].body.message);
  expect(ui.posts[2].body.clientTurnId).not.toBe(ui.posts[1].body.clientTurnId);
  expect(ui.get('imagex-recovery').hidden).toBe(true);
  expect(ui.get('imagex-notice').textContent).toContain('Proposal ready');
});

test('a failed refinement offers review of a renderable brief and retries the current edited context deliberately', async () => {
  const ui = await expert({ prompt: 'A technological atelier', constraints: { version: 1, items: [] },
    turnError: 'Hermes est indisponible.' });
  await ui.fire('imagex-plan');
  expect(ui.get('imagex-use-brief').hidden).toBe(false);
  expect(ui.get('imagex-recovery-help').textContent).toContain('create directly');
  ui.current.prompt += ', with a routing machine'; ui.current.width = 2048;
  ui.controller.refresh();
  expect(ui.get('imagex-recovery-help').textContent).toContain('brief changed');
  await ui.fire('imagex-retry');
  expect(ui.posts[2].body.context).toMatchObject({ prompt: ui.current.prompt, width: 2048 });
  expect(ui.apply).not.toHaveBeenCalled();
});

test('switching to a new discussion clears a failed refinement and its recovery actions', async () => {
  const ui = await expert({ turnError: 'Image expert changed the requested width' });
  await ui.fire('imagex-plan'); await ui.fire('imagex-new');
  expect(ui.get('imagex-notice').textContent).toBe('');
  expect(ui.get('imagex-chat-notice').textContent).toBe('');
  expect(ui.get('imagex-recovery').hidden).toBe(true);
  expect(ui.posts).toHaveLength(2);
});

test('an empty draft can recover a failed request’s saved brief and constraints without inference or applying a proposal', async () => {
  const ui = await expert({ turnError: 'Image expert changed the requested width' }), original = ui.current.prompt;
  await ui.fire('imagex-plan');
  ui.current.prompt = ''; ui.current.constraints = undefined; ui.controller.refresh();
  expect(ui.get('imagex-restore-brief').hidden).toBe(false);
  expect(ui.get('imagex-retry').disabled).toBe(true);
  await ui.fire('imagex-restore-brief');
  expect(ui.current.prompt).toBe(original); expect(ui.current.constraints).toEqual(manifest);
  expect(ui.posts).toHaveLength(2); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.get('imagex-restore-brief').hidden).toBe(true);
  expect(ui.get('imagex-retry').disabled).toBe(false);
});

test('a padded over-budget draft cannot be offered as directly renderable after failure', async () => {
  const ui = await expert({ prompt: ' '.repeat(20) + 'x'.repeat(7990), constraints: { version: 1, items: [] }, turnError: 'Provider unavailable' });
  await ui.fire('imagex-plan');
  expect(ui.get('imagex-use-brief').hidden).toBe(true);
});

const inspected = [
  { position: 0, kind: 'parent', operationId: 'parent-one', sha256: 'a'.repeat(64), mimeType: 'image/png', byteLength: 12, width: 2, height: 2 },
  { position: 1, kind: 'upload', attachmentId: 'attachment-one', sha256: 'b'.repeat(64), mimeType: 'image/jpeg', byteLength: 14, width: 2, height: 2 }
];
test('explicit reference inspection sends only ordered descriptors and preserves manual Apply/Create', async () => {
  const ui = await expert({ references: inspected, referenceCount: 2, inspection: { state: 'completed', requestId: 'native-request',
    nativeReceipt: { source: 'agentx', runId: 'observed-run' } } });
  const original = ui.current.prompt; ui.get('imagex-message').value = 'An unsent question';
  await ui.fire('imagex-inspect-references');
  expect(ui.prepare).toHaveBeenCalledTimes(1);
  expect(ui.posts[1].body.context).toMatchObject({ references: inspected, inspectReferences: true, referenceCount: 2 });
  expect(JSON.stringify(ui.posts[1].body)).not.toContain('base64');
  expect(ui.current.prompt).toBe(original); expect(ui.get('imagex-message').value).toBe('An unsent question');
  expect(ui.apply).not.toHaveBeenCalled(); expect(ui.get('imagex-apply').disabled).toBe(false);
  expect(ui.get('imagex-inspection-receipt').textContent).toContain('Native run: observed-run');
  expect(ui.get('imagex-inspection-receipt').textContent).toContain('AgentX inspected');
  expect(ui.get('imagex-inspection-receipt').textContent).toContain('Image 2 · upload');
});
test('ordinary refinement remains text-only even when canonical selected references are available', async () => {
  const ui = await expert({ references: inspected, referenceCount: 2 }); await ui.fire('imagex-plan');
  expect(ui.prepare).not.toHaveBeenCalled(); expect(ui.posts[1].body.context.inspectReferences).toBeUndefined();
  expect(ui.posts[1].body.context.references).toBeUndefined();
  expect(ui.get('imagex-inspection-receipt').textContent).toContain('selected pixels were not inspected');
});
test('inspection preparation refusal preserves the complete draft and starts no consultation', async () => {
  const prepareReferences = jest.fn().mockRejectedValue(new Error('Original reference unavailable'));
  const ui = await expert({ prepareReferences }), original = ui.current.prompt;
  ui.get('imagex-plan-instruction').value = 'Keep the lettering'; await ui.fire('imagex-inspect-references');
  expect(ui.posts).toHaveLength(1); expect(ui.current.prompt).toBe(original);
  expect(ui.get('imagex-plan-instruction').value).toBe('Keep the lettering'); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.get('imagex-notice').textContent).toContain('Original reference unavailable');
});
test('equal-count selection drift during asynchronous preparation refuses before a turn is accepted', async () => {
  let release; const prepareReferences = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const ui = await expert({ prepareReferences, references: inspected, referenceCount: 2 });
  await ui.fire('imagex-inspect-references'); ui.current.referenceEpoch++; release(inspected); await settle();
  expect(ui.posts).toHaveLength(1); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.get('imagex-notice').textContent).toContain('references changed');
});
test.each(['replace', 'reorder'])('a persisted inspected proposal refuses equal-count %s after reload', async change => {
  const originalContext = { prompt: 'A workshop', profile: 'quality', width: 1024, height: 576, referenceCount: 2, constraints: manifest,
    inspectReferences: true, references: inspected };
  const savedTurn = { id: 'saved-turn', state: 'completed', mode: 'plan', input: 'Inspect', context: originalContext, events: [], envelope: {},
    inspection: { state: 'completed', references: inspected }, proposal: { visualPrompt: 'A prepared workshop', constraints: manifest,
      profile: 'quality', width: 1024, height: 576 } };
  const selected = change === 'reorder' ? [...inspected].reverse() : [inspected[0], { ...inspected[1], attachmentId: 'attachment-two', sha256: 'c'.repeat(64) }];
  const ui = await expert({ prompt: originalContext.prompt, referenceCount: 2, references: selected, savedTurn });
  expect(ui.get('imagex-apply').disabled).toBe(true); await ui.fire('imagex-apply'); expect(ui.apply).not.toHaveBeenCalled();
  expect(ui.posts).toHaveLength(0); expect(ui.get('imagex-apply-note').textContent).toContain('references changed');
});
test('an unknown inspection reports its original state and offers no replacement inspection or retry', async () => {
  const ui = await expert({ references: inspected, referenceCount: 2, turnError: 'Native result unknown', inspection: { state: 'unknown', requestId: 'original-request' } });
  await ui.fire('imagex-inspect-references');
  expect(ui.get('imagex-notice').textContent).toContain('outcome is unknown');
  expect(ui.get('imagex-inspection-receipt').textContent).toContain('No replacement was launched');
  expect(ui.get('imagex-recovery').hidden).toBe(true); expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  await ui.fire('imagex-inspect-references'); expect(ui.posts).toHaveLength(2); expect(ui.apply).not.toHaveBeenCalled();
});
test('inspection is unavailable with zero references while text-only advice remains available', async () => {
  const ui = await expert({ referenceCount: 0 }); expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  await ui.fire('imagex-inspect-references'); expect(ui.posts).toHaveLength(0); expect(ui.prepare).not.toHaveBeenCalled();
  await ui.fire('imagex-plan'); expect(ui.posts[1].body.context.referenceCount).toBe(0);
});
test('intervening text-only advice and refinement never reopen an earlier unknown inspection', async () => {
  const requestId = 'retained-native-request';
  const savedTurn = { id: 'saved-unknown', state: 'unknown', mode: 'plan', input: 'Inspect selected references', events: [],
    context: { prompt: 'A fixture scene', profile: 'quality', width: 1024, height: 576, referenceCount: 2,
      inspectReferences: true, references: inspected }, inspection: { state: 'unknown', requestId, references: inspected } };
  const ui = await expert({ prompt: savedTurn.context.prompt, constraints: undefined, savedTurn, referenceCount: 2, references: inspected });
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain(requestId);
  ui.get('imagex-message').value = 'A text-only question'; await ui.fire('imagex-chat-form', 'submit');
  expect(ui.posts).toHaveLength(1);
  expect(ui.posts[0].body.context.inspectReferences).toBeUndefined();
  expect(ui.turns[0].inspection).toEqual(savedTurn.inspection);
  expect(ui.turns.at(-1).state).toBe('completed');
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain(requestId);
  expect(ui.get('imagex-retry').disabled).toBe(true);
  await ui.fire('imagex-inspect-references'); await ui.fire('imagex-retry');
  expect(ui.posts).toHaveLength(1); expect(ui.prepare).not.toHaveBeenCalled();
  await ui.fire('imagex-plan');
  expect(ui.posts).toHaveLength(2);
  expect(ui.posts[1].body.context.inspectReferences).toBeUndefined();
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain(requestId);
});
test('the canonical session fence blocks inspection after its original turn leaves the 50-turn reload window', async () => {
  const inspectionFence = { state: 'unknown', requestId: 'retained-native-request', turnId: 'older-than-window' };
  const savedTurns = Array.from({ length: 50 }, (_, index) => ({ id: `recent-${index}`, state: 'completed', mode: 'consult',
    input: 'Recent text-only advice', text: 'Recorded answer', events: [], inspection: { state: 'not-requested' } }));
  const ui = await expert({ prompt: 'A fixture scene', constraints: undefined, savedTurns, inspectionFence, referenceCount: 2, references: inspected });
  expect(ui.turns.every(turn => turn.inspection.state !== 'unknown')).toBe(true);
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain(inspectionFence.requestId);
  ui.get('imagex-message').value = 'Another text-only question'; await ui.fire('imagex-chat-form', 'submit');
  expect(ui.posts).toHaveLength(1); expect(ui.posts[0].body.context.inspectReferences).toBeUndefined();
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  await ui.fire('imagex-inspect-references'); await ui.fire('imagex-retry');
  expect(ui.posts).toHaveLength(1); expect(ui.prepare).not.toHaveBeenCalled();
  await ui.fire('imagex-new'); expect(ui.get('imagex-inspect-references').disabled).toBe(false);
  ui.get('imagex-session').value = sessionId; await ui.fire('imagex-session', 'change');
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain(inspectionFence.requestId);
});
test('a restored session without required fence metadata keeps inspection unavailable while allowing text-only advice', async () => {
  const savedTurns = [{ id: 'recent-text', state: 'completed', mode: 'consult', input: 'Recent advice', text: 'Recorded answer', events: [] }];
  const ui = await expert({ prompt: 'A fixture scene', constraints: undefined, savedTurns, omitInspectionFence: true,
    referenceCount: 2, references: inspected });
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain('unavailable');
  await ui.fire('imagex-inspect-references'); expect(ui.posts).toHaveLength(0); expect(ui.prepare).not.toHaveBeenCalled();
  ui.get('imagex-message').value = 'A text-only question'; await ui.fire('imagex-chat-form', 'submit');
  expect(ui.posts).toHaveLength(1); expect(ui.posts[0].body.context.inspectReferences).toBeUndefined();
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain('unavailable');
});
test.each([{ inspectionAvailable: false }, { inspectionAvailable: null }, { inspectionSource: 'openclaw-main' }])(
  'missing AgentX vision disables inspection without losing advice or the draft (%j)', async override => {
  const ui = await expert({ references: inspected, referenceCount: 2, ...override }), original = ui.current.prompt;
  expect(ui.get('imagex-inspect-references').disabled).toBe(true);
  expect(ui.get('imagex-inspection-help').textContent).toContain('AgentX reference inspection is unavailable');
  await ui.fire('imagex-inspect-references'); expect(ui.posts).toHaveLength(0); expect(ui.prepare).not.toHaveBeenCalled();
  await ui.fire('imagex-plan'); expect(ui.posts[1].body.context.inspectReferences).toBeUndefined(); expect(ui.current.prompt).toBe(original);
});

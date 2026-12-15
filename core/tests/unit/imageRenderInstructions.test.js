'use strict';
const crypto = require('node:crypto');
const constraints = require('../../public/js/image-brief-constraints');
const policy = require('../../public/js/image-text-policy');
const { validate } = require('../../src/services/images/imageService');
const { workflow } = require('../../src/services/images/workflows');
const config = { defaultProfile: 'quick', profiles: { quick: { family: 'klein', maxPixels: 1048576 } } };
const items = { version: 1, items: [
  { id: 'shape', kind: 'required-element', text: 'A blue sphere and three separate modules.' },
  { id: 'layout', kind: 'composition', text: 'Three thin connectors converge on the sphere.' },
  { id: 'word', kind: 'exact-text', text: 'École 💡' }
] };
const labels = [{ id: 'title', text: 'École 💡', placement: 'above the sphere' }];
const choice = strategy => ({ version: 1, enabled: true, strategy, labels });
const request = (textPolicy, protectedItems = items) => ({ actionKey: 'synthetic-render-instructions', prompt: 'A glass scene.',
  width: 1024, height: 1024, seed: 42, constraints: protectedItems, ...(textPolicy && { textPolicy }) });

test.each(['single-pass', 'two-pass'])('%s sends scene rules to both graph families without documentary wrappers', strategy => {
  const input = validate(request(choice(strategy)), config);
  for (const family of ['klein', 'qwen21']) {
    const graph = workflow({ family, steps: 25 }, input.request, [], 'synthetic-operation');
    const rendered = family === 'klein' ? graph.text.inputs.text : graph.text.inputs.prompt;
    expect(rendered).toBe(input.request.prompt);
    expect(rendered.startsWith(policy.block(choice(strategy), items) + '\n\nA glass scene.')).toBe(true);
    expect(rendered).not.toMatch(/CONTRAINTES EXPLICITES|GESTION DES TEXTES|FIN DES|Surface vierge \d|Élément obligatoire|Composition ou relation/);
    expect(rendered).toContain(items.items[0].text);
    expect(rendered).toContain(items.items[1].text);
    if (strategy === 'single-pass') {
      expect(rendered).toContain('«École 💡» (above the sphere)');
      expect(rendered).toContain('Les seules inscriptions visibles');
      expect(rendered).toContain('ne sont jamais imprimées');
    } else {
      expect(rendered).not.toContain('École 💡');
      expect(rendered).toContain('Wordless pictorial illustration');
      expect(rendered).not.toContain('above the sphere');
    }
  }
  expect(input.request.constraints).toEqual(items);
  expect(input.request.textPolicy).toEqual(choice(strategy));
  expect(input.request.visualPrompt).toBe('A glass scene.');
});

test('two-pass title, signature and caption directions stay in typography metadata, not the image graph', () => {
  const selected = { ...choice('two-pass'), labels: [
    { id: 'title', text: 'EXACT TITLE', placement: 'Write a giant title across the upper margin' },
    { id: 'signature', text: 'Exact signature', placement: 'Print a footer and signature below the illustration' }
  ] };
  const input = validate(request(selected), config);
  expect(input.request.textPolicy).toEqual(selected);
  for (const label of selected.labels) {
    expect(input.request.prompt).not.toContain(label.text);
    expect(input.request.prompt).not.toContain(label.placement);
  }
  expect(input.request.prompt).toContain(items.items[0].text);
  expect(input.request.prompt).toContain(items.items[1].text);
});

test('historical two-pass prefix and compact formats retain their graph validation and request identity', () => {
  const selected = choice('two-pass');
  const oldLead = 'Illustration sans aucune lettre ni chiffre, même si la description mentionne des titres. Tous les textes seront posés ensuite en calques. Réserver des surfaces vides sobres, contrastées et assez larges, sans masquer les objets. Marges, panneaux, papiers et écrans sans écriture. Cartouche vierge above the sphere.';
  const active = { version: 1, items: items.items.filter(item => item.kind !== 'exact-text') };
  const rules = constraints.renderBlock(active);
  const first = validate(request(selected), config);
  for (const saved of [oldLead + '\n\nA glass scene.\n\n' + rules, 'A glass scene.\n\n' + rules + '\n\n' + oldLead]) {
    expect(policy.visual(saved, items, selected)).toBe('A glass scene.');
    expect(policy.matchesSavedPrompt(saved, 'A glass scene.', items, selected)).toBe(true);
    expect(policy.matchesSavedPrompt(saved + 'forged', 'A glass scene.', items, selected)).toBe(false);
    expect(validate({ ...request(selected), prompt: saved }, config).requestHash).toBe(first.requestHash);
  }
});

test('constraints-only and no-text consumers also receive no documentary headings', () => {
  for (const selection of [undefined, { version: 1, enabled: false, strategy: 'auto', labels: [] }]) {
    const subset = { version: 1, items: items.items.slice(0, 2) };
    const input = validate(request(selection, subset), config);
    expect(input.request.prompt).not.toMatch(/CONTRAINTES EXPLICITES|GESTION DES TEXTES/);
    for (const item of subset.items) expect(input.request.prompt).toContain(item.text);
  }
});

test('historical request identity and raw/preview replays remain identical', () => {
  const selected = choice('single-pass');
  const legacy = 'A glass scene.\n\nCONTRAINTES EXPLICITES À CONSERVER\n'
    + '- Élément obligatoire : «A blue sphere and three separate modules.»\n'
    + '- Composition ou relation : «Three thin connectors converge on the sphere.»\n'
    + '- Texte exact à afficher : «École 💡»\nFIN DES CONTRAINTES EXPLICITES\n\n'
    + 'GESTION DES TEXTES DANS L’IMAGE\nÉcrire uniquement les textes exacts suivants, sans les reformuler. Leur orthographe et leur placement devront être vérifiés après génération.\n'
    + '- "École 💡" · above the sphere\nFIN DE LA GESTION DES TEXTES';
  expect(policy.identityPrompt('A glass scene.', items, selected)).toBe(legacy);
  const original = validate(request(selected), config);
  const expectedHash = crypto.createHash('sha256').update(JSON.stringify({ prompt: legacy, width: 1024, height: 1024, seed: 42,
    visualPrompt: 'A glass scene.', constraints: items, textPolicy: selected, profile: 'quick', references: [] })).digest('hex');
  expect(original.requestHash).toBe(expectedHash);
  for (const prompt of [legacy, original.request.prompt]) {
    const pasted = validate({ ...request(selected), prompt }, config);
    expect(pasted.request.visualPrompt).toBe('A glass scene.');
    expect(pasted.requestHash).toBe(original.requestHash);
    expect(policy.matchesSavedPrompt(prompt, 'A glass scene.', items, selected)).toBe(true);
  }
  expect(policy.matchesSavedPrompt(legacy + '\nforged', 'A glass scene.', items, selected)).toBe(false);
  expect(validate({ ...request(selected), seed: 43 }, config).requestHash).not.toBe(original.requestHash);
});

test('ordinary user prose ending in a constraint remains the complete visual brief', () => {
  const subset = { version: 1, items: [items.items[0]] };
  const visual = 'A glass scene.\n\n' + items.items[0].text;
  expect(constraints.visual(visual, subset)).toBe(visual);
  expect(constraints.visual(constraints.compose(visual, subset), subset)).toBe(visual);
});

test.each(['single-pass', 'two-pass'])('the previous compact %s format keeps its identity, exact budget and export validation', strategy => {
  const selected = choice(strategy), active = { version: 1, items: items.items.filter(item => item.kind !== 'exact-text') };
  const previous = 'A glass scene.\n\n' + constraints.renderBlock(active) + '\n\n' + policy.block(selected, items);
  const current = policy.compose('A glass scene.', items, selected);
  expect(current.length).toBe(previous.length);
  expect(current).not.toBe(previous);
  expect(policy.visual(previous, items, selected)).toBe('A glass scene.');
  expect(policy.compose(previous, items, selected)).toBe(current);
  expect(policy.matchesSavedPrompt(previous, 'A glass scene.', items, selected)).toBe(true);
  expect(validate({ ...request(selected), prompt: previous }, config).requestHash).toBe(validate(request(selected), config).requestHash);
});

test('accepted legacy budgets cannot become too large merely because rendering instructions changed', () => {
  for (const strategy of ['single-pass', 'two-pass', 'disabled', undefined]) {
    for (const count of [0, 1, 5, 20]) {
      const protectedItems = { version: 1, items: Array.from({ length: count }, (_, i) => ({
        id: 'rule-' + i, kind: i % 2 ? 'composition' : 'required-element', text: 'A separate synthetic module ' + i })) };
      const selected = strategy === undefined ? undefined : strategy === 'disabled'
        ? { version: 1, enabled: false, strategy: 'auto', labels: [] }
        : { ...choice(strategy), labels: Array.from({ length: Math.max(1, count) }, (_, i) => ({ id: 'label-' + i, text: 'Module ' + i, placement: 'near its module' })) };
      const historical = policy.identityPrompt('Scene', protectedItems, selected);
      const rendered = policy.compose('Scene', protectedItems, selected);
      expect(rendered.length).toBeLessThanOrEqual(historical.length);
      const boundary = 'v'.repeat(8000 - historical.length + 'Scene'.length);
      expect(policy.identityPrompt(boundary, protectedItems, selected)).toHaveLength(8000);
      expect(policy.compose(boundary, protectedItems, selected).length).toBeLessThanOrEqual(8000);
    }
  }
});

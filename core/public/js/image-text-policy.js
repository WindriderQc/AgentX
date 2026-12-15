(function (root, factory) {
  var constraints = typeof module === 'object' && module.exports ? require('./image-brief-constraints') : root.ImageBriefConstraints;
  var api = factory(constraints);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ImageTextPolicy = api;
})(typeof window !== 'undefined' ? window : globalThis, function (constraints) {
  'use strict';
  var MAX_LABELS = 20, MAX_TOTAL = 4000;
  var STRATEGIES = { auto: 'Hermes advises', 'single-pass': 'One pass · generated text', 'two-pass': 'Two passes · exact layers' };
  function fail(message) { throw Object.assign(new Error(message), { statusCode: 400 }); }
  function record(value, keys) {
    if (!value || Object.prototype.toString.call(value) !== '[object Object]' || Object.keys(value).some(function (key) { return keys.indexOf(key) < 0; }) || keys.some(function (key) { return !Object.prototype.hasOwnProperty.call(value, key); })) fail('Invalid text preparation.');
  }
  function text(value, maximum, empty) {
    if (typeof value !== 'string' || (!empty && !value.trim()) || Array.from(value).length > maximum) fail('Text or placement too long or empty.');
    for (var character of value) {
      var point = character.codePointAt(0);
      if ((point < 32 && point !== 9 && point !== 10 && point !== 13) || (point >= 0xD800 && point <= 0xDFFF) || point === 0xFFFE || point === 0xFFFF) fail('A label contains an invalid character.');
    }
    return value;
  }
  function labels(value) {
    if (!Array.isArray(value) || value.length > MAX_LABELS) fail('Twenty labels at most.');
    var ids = new Set(), total = 0;
    return value.map(function (item) {
      record(item, ['id', 'text', 'placement']);
      if (typeof item.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(item.id) || ids.has(item.id)) fail('Invalid label identity.');
      ids.add(item.id);
      var clean = { id: item.id, text: text(item.text, 300, false), placement: text(item.placement, 240, true) };
      total += Array.from(clean.text).length + Array.from(clean.placement).length;
      if (total > MAX_TOTAL) fail('The text and placements exceed 4,000 characters.');
      return clean;
    });
  }
  function validate(value) {
    if (value === undefined) return undefined;
    record(value, ['version', 'enabled', 'strategy', 'labels']);
    if (value.version !== 1 || typeof value.enabled !== 'boolean' || typeof value.strategy !== 'string' || !Object.prototype.hasOwnProperty.call(STRATEGIES, value.strategy)) fail('Invalid text choice.');
    return { version: 1, enabled: value.enabled, strategy: value.strategy, labels: labels(value.labels) };
  }
  function known(value, protectedItems) {
    var policy = validate(value), items = constraints.validate(protectedItems);
    if (!policy) return [];
    var exact = (items?.items || []).filter(function (item) { return item.kind === 'exact-text'; });
    if (!policy.enabled && exact.length) fail('The brief contains exact text constraints. Check "Text in the image" or remove these constraints.');
    if (!policy.enabled) return [];
    var result = policy.labels.slice();
    exact.forEach(function (item) {
      if (!result.some(function (label) { return label.text === item.text; })) result.push({ id: 'constraint.' + item.id, text: item.text, placement: '' });
    });
    return labels(result);
  }
  function validatePlan(value, requested, protectedItems) {
    var policy = validate(requested);
    if (!policy?.enabled) {
      if (value !== undefined) fail('Hermes proposed text while text generation is turned off.');
      return undefined;
    }
    record(value, ['version', 'strategy', 'reason', 'labels']);
    if (value.version !== 1 || !['single-pass', 'two-pass'].includes(value.strategy) || (policy.strategy !== 'auto' && value.strategy !== policy.strategy)) fail('Hermes changed the chosen text method.');
    var result = { version: 1, strategy: value.strategy, reason: text(value.reason, 1000, false), labels: labels(value.labels) };
    if (!result.labels.length) fail('Hermes must propose the text to display before preparing the image.');
    known(policy, protectedItems).forEach(function (item) {
      var proposed = result.labels.find(function (label) { return label.id === item.id; });
      if (!proposed || proposed.text !== item.text || (item.placement && proposed.placement !== item.placement)) fail('Hermes changed or omitted an exact text or its requested placement.');
    });
    return result;
  }
  function applyPlan(value, requested, protectedItems) {
    var policy = validate(requested), plan = validatePlan(value, policy, protectedItems);
    return plan ? { version: 1, enabled: true, strategy: plan.strategy, labels: plan.labels } : policy;
  }
  function legacyLetteringBlock(policy, items) {
    var lines;
    if (!policy.enabled) lines = ['Aucun texte dans l’image : aucune lettre, aucun chiffre, aucune étiquette, aucun logo contenant du texte. Utiliser des objets et pictogrammes pour expliquer la scène.', 'Les marges restent sans légendes ni traits d’annotation. Les papiers, panneaux et écrans sont unis ou portent des pictogrammes sans écriture.'];
    else {
      if (policy.strategy === 'single-pass') lines = ['Écrire uniquement les textes exacts suivants, sans les reformuler. Leur orthographe et leur placement devront être vérifiés après génération.'].concat(items.map(function (item) { return '- ' + JSON.stringify(item.text) + (item.placement ? ' · ' + item.placement : ''); }));
      else lines = ['Première passe : illustration sans aucun texte, lettre ou chiffre. Les libellés seront ajoutés ensuite en calques typographiques.', 'Réserver des surfaces vides, sobres, contrastées et assez larges pour les libellés. Préférer des cartouches horizontaux vus de face, près des zones concernées, sans masquer les objets.', 'Les marges restent sans légendes ni traits d’annotation. Les panneaux, papiers et écrans restent vierges ou pictographiques.'].concat(items.map(function (item, index) { return '- Surface vierge ' + (index + 1) + ' : ' + (item.placement || 'près de la zone correspondante décrite dans le brief') + '.'; }));
    }
    return 'GESTION DES TEXTES DANS L’IMAGE\n' + lines.join('\n') + '\nFIN DE LA GESTION DES TEXTES';
  }
  // Exact historical render envelopes remain verifiable without rewriting saved graphs.
  function previousLetteringBlock(policy, items) {
    if (!policy.enabled) return 'Aucun texte dans l’image : aucune lettre, aucun chiffre, aucune étiquette, aucun logo contenant du texte. Utiliser des objets et pictogrammes pour expliquer la scène. Les marges, papiers, panneaux et écrans restent sans écriture.';
    if (policy.strategy === 'single-pass') return 'Les seules inscriptions visibles sont ' + items.map(function (item) {
      return '«' + item.text + '»' + (item.placement ? ' (' + item.placement + ')' : '');
    }).join(' ; ') + '. Aucune autre phrase ni légende. Les règles de composition ne sont jamais imprimées.';
    return 'Illustration sans aucune lettre ni chiffre, même si la description mentionne des titres. Tous les textes seront posés ensuite en calques. Réserver des surfaces vides sobres, contrastées et assez larges, sans masquer les objets. Marges, panneaux, papiers et écrans sans écriture. ' + items.map(function (item) {
      return 'Cartouche vierge ' + (item.placement || 'près de la zone correspondante décrite dans le brief') + '.';
    }).join(' ');
  }
  function letteringBlock(policy, items) {
    if (!policy.enabled || policy.strategy !== 'two-pass') return previousLetteringBlock(policy, items);
    // Caption placements ("title", "signature", etc.) belong to browser typography.
    // Feeding those requests back into the image model encourages it to draw writing.
    return 'Wordless pictorial illustration. Communicate through objects, shapes, colors and connections. All surfaces are plain and unmarked. Leave generous open space around the objects. No writing, letters, numbers, captions, logos or watermarks.';
  }
  function block(value, protectedItems) {
    var policy = validate(value);
    if (!policy) return '';
    var items = known(policy, protectedItems);
    if (policy.enabled && policy.strategy === 'auto') fail('Ask Hermes for advice or choose one or two passes before creating.');
    if (policy.enabled && !items.length) fail('Enter the exact text, or ask Hermes to propose it.');
    return letteringBlock(policy, items);
  }
  function sceneRules(protectedItems, policy, legacy) {
    var active = policy?.enabled && policy.strategy === 'two-pass' && protectedItems ? { version: 1, items: protectedItems.items.filter(function (item) { return item.kind !== 'exact-text'; }) } : protectedItems;
    // Exact-text constraints are already present in the single-pass label list.
    if (!legacy && policy?.enabled && active) active = { version: 1, items: active.items.filter(function (item) { return item.kind !== 'exact-text'; }) };
    return (legacy ? constraints.block : constraints.renderBlock)(active);
  }
  function suffix(protectedItems, policy, labels, legacy) {
    return [sceneRules(protectedItems, policy, legacy), policy ? (legacy ? legacyLetteringBlock : letteringBlock)(policy, labels) : ''].filter(Boolean).join('\n\n');
  }
  function planningBudget(protectedItems, value) {
    var policy = validate(value), items = constraints.validate(protectedItems), labels = known(policy, items);
    var modes = !policy || !policy.enabled ? ['no-text'] : policy.strategy === 'auto' ? ['single-pass', 'two-pass'] : [policy.strategy];
    var limits = {};
    modes.forEach(function (mode) {
      var tail = suffix(items, policy ? { ...policy, strategy: mode } : undefined, labels);
      limits[mode] = Math.max(0, constraints.MAX_PROMPT - (tail ? tail.length + 2 : 0));
    });
    return { version: 1, limit: constraints.MAX_PROMPT, descriptionLimits: limits, labelsMayChange: !!policy?.enabled };
  }
  function visual(prompt, protectedItems, value) {
    var policy = validate(value), items = constraints.validate(protectedItems), labels = known(policy, items);
    var text = constraints.visual(prompt, items);
    if (!policy || (policy.enabled && (policy.strategy === 'auto' || !labels.length))) return text;
    var original = prompt.trim();
    var rules = sceneRules(items, policy);
    for (var lead of [letteringBlock(policy, labels), previousLetteringBlock(policy, labels)]) {
      if (original.startsWith(lead + '\n\n')) {
        var body = original.slice(lead.length + 2);
        if (!rules) return body.trim();
        if (body.endsWith('\n\n' + rules)) return body.slice(0, -rules.length - 2).trim();
      }
    }
    var previousTail = [rules, previousLetteringBlock(policy, labels)].filter(Boolean).join('\n\n');
    for (var tail of [suffix(items, policy, labels), previousTail, suffix(items, policy, labels, true)]) {
      if (tail && original.endsWith('\n\n' + tail)) return original.slice(0, -tail.length - 2).trim();
    }
    return text;
  }
  // The legacy envelope remains the identity serialization for accepted requests.
  // It is not a renderer entry point and must not apply the new render budget.
  function identityPrompt(prompt, protectedItems, value) {
    if (value === undefined) return constraints.identityPrompt(prompt, protectedItems);
    var policy = validate(value), items = constraints.validate(protectedItems), labels = known(policy, items);
    var tail = suffix(items, policy, labels, true);
    return visual(prompt, items, policy) + (tail ? '\n\n' + tail : '');
  }
  function matchesSavedPrompt(rendered, description, protectedItems, value) {
    if (typeof rendered !== 'string' || rendered.length > constraints.MAX_PROMPT) return false;
    var current = inspect(description, protectedItems, value);
    if (current.needsPlan) return false;
    var policy = validate(value), items = constraints.validate(protectedItems), labels = known(policy, items);
    var tail = suffix(items, policy, labels), previous = visual(description, items, policy) + (tail ? '\n\n' + tail : '');
    var rules = sceneRules(items, policy), lead = policy ? previousLetteringBlock(policy, labels) : '';
    var body = visual(description, items, policy), oldTail = [rules, lead].filter(Boolean).join('\n\n');
    var oldPrefix = (lead ? lead + '\n\n' : '') + body + (rules ? '\n\n' + rules : '');
    return rendered === current.prompt || rendered === previous || rendered === oldPrefix
      || rendered === body + (oldTail ? '\n\n' + oldTail : '') || rendered === identityPrompt(description, protectedItems, value);
  }
  function inspect(prompt, protectedItems, value) {
    var policy = validate(value), items = constraints.validate(protectedItems), description = visual(prompt, items, policy), labels = known(policy, items);
    var needsPlan = !!policy?.enabled && (policy.strategy === 'auto' || !labels.length);
    if (needsPlan) return { needsPlan: true, prompt: null, renderUnits: null, visualUnits: description.length, overheadUnits: null, maxVisualUnits: null, remainingUnits: null };
    var tail = suffix(items, policy, labels), overhead = tail ? tail.length + 2 : 0;
    // Establish lettering mode before a dense visual description can request titles.
    // Reordering keeps the exact instruction budget of the previous format.
    var lead = policy ? letteringBlock(policy, labels) : '', rules = sceneRules(items, policy);
    var composed = (lead ? lead + '\n\n' : '') + description + (rules ? '\n\n' + rules : '');
    return { needsPlan: false, prompt: composed, renderUnits: composed.length, visualUnits: description.length, overheadUnits: overhead,
      maxVisualUnits: Math.max(0, constraints.MAX_PROMPT - overhead), remainingUnits: constraints.MAX_PROMPT - composed.length };
  }
  function compose(prompt, protectedItems, value) {
    if (value === undefined) return constraints.compose(prompt, protectedItems);
    var result = inspect(prompt, protectedItems, value);
    if (result.needsPlan) block(value, protectedItems);
    if (result.renderUnits > constraints.MAX_PROMPT) fail('Final render: ' + result.renderUnits + ' / 8,000 characters, including ' + result.overheadUnits + ' of instructions. Shorten the description to at most ' + result.maxVisualUnits + ' characters or refine the brief with Hermes.');
    return result.prompt;
  }
  return { MAX_LABELS: MAX_LABELS, STRATEGIES: Object.freeze(STRATEGIES), validate: validate, known: known, validatePlan: validatePlan, applyPlan: applyPlan, block: block, visual: visual, inspect: inspect, planningBudget: planningBudget, compose: compose,
    identityPrompt: identityPrompt, matchesSavedPrompt: matchesSavedPrompt };
});

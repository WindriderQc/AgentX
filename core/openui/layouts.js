'use strict';

// OpenUI is a layout language here. Values, actions, URLs and markup never
// cross the parser boundary. Each use has a separate vocabulary.
const review = Object.freeze({
  overview: 'root = Vue([Mesure("scores"),Cas("cas"),Decision("verdict")])',
  evidence: 'root = Vue([Cas("cas"),Decision("verdict"),Mesure("scores")])'
});
const kiosk = Object.freeze({
  62: 'root = Kiosque([Commandes("fixes"),Cadre("page","62vh")])',
  64: 'root = Kiosque([Commandes("fixes"),Cadre("page","64vh")])',
  66: 'root = Kiosque([Commandes("fixes"),Cadre("page","66vh")])'
});

// These names describe existing browser renderers. They never grant a page,
// enable an action, or change which cards the current session can see.
const nestor = Object.freeze({
  default: 'root = Nestor([Liste("columns"),Image("gallery"),Tableau("comparison"),Page("reader"),Groupe("overview")])'
});
const nestorParts = { Liste: 'list', Image: 'image', Tableau: 'table', Page: 'page', Groupe: 'mixed' };
const nestorTrials = Object.freeze({
  2: 'root = EssaiListe([Colonnes("2")])',
  3: 'root = EssaiListe([Colonnes("3")])',
  4: 'root = EssaiListe([Colonnes("4")])'
});

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const field = { type: 'string' };
const schema = (root, components) => ({
  $defs: {
    [root]: object({ children: { type: 'array', items: {
      anyOf: Object.keys(components).map(name => ({ $ref: '#/$defs/' + name }))
    } } }),
    ...components
  }
});
const libraries = {
  Vue: schema('Vue', { Mesure: object({ source: field }), Cas: object({ source: field }), Decision: object({ source: field }) }),
  Kiosque: schema('Kiosque', { Commandes: object({ source: field }), Cadre: object({ source: field, size: field }) }),
  Nestor: schema('Nestor', Object.fromEntries(Object.keys(nestorParts).map(name => [name, object({ layout: field })]))),
  EssaiListe: schema('EssaiListe', { Colonnes: object({ count: field }) })
};

function parse(program, root, approved, createParser) {
  // Reject even recoverable input before parsing, including expressions and
  // extra statements. The parser is deliberately lazy for the native fallback.
  if (typeof program !== 'string' || program.length > 128 || !Object.values(approved).includes(program)) return null;
  if (process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED) return null;
  const make = createParser || require('@openuidev/lang-core').createParser;
  const ast = make(libraries[root], root).parse(program);
  const { meta, root: node } = ast;
  if (meta.incomplete || meta.statementCount !== 1 || meta.errors.length || meta.unresolved.length || meta.orphaned.length
    || Object.keys(ast.stateDeclarations).length || ast.queryStatements.length || ast.mutationStatements.length
    || node?.typeName !== root || node.type !== 'element' || node.partial || node.hasDynamicProps) return null;
  if (Object.keys(node.props).length !== 1) return null;
  const children = node.props.children;
  if (!Array.isArray(children) || children.some(child =>
    child?.type !== 'element' || child.partial || child.hasDynamicProps)) return null;
  return children;
}

function reviewLayout(program, createParser) {
  try {
    const nodes = parse(program, 'Vue', review, createParser);
    const keys = { Mesure: 'scores', Cas: 'cas', Decision: 'verdict' };
    if (nodes?.length !== 3 || nodes.some(({ typeName, props }) => !Object.hasOwn(keys, typeName)
      || Object.keys(props).length !== 1 || props.source !== keys[typeName])) return null;
    const sources = nodes.map(node => node.props.source);
    const canonical = nodes.map(({ typeName, props }) => typeName + '("' + props.source + '")');
    return 'root = Vue([' + canonical.join(',') + '])' === program ? Object.freeze(sources) : null;
  } catch { return null; }
}

// Experimental dimensions are for the isolated kiosk journey only. Never
// apply an optimizer's proposal to a running display or to normal page loads.
function kioskLayout(program, createParser) {
  try {
    const nodes = parse(program, 'Kiosque', kiosk, createParser);
    if (nodes?.length !== 2 || Object.keys(nodes[0].props).length !== 1 || Object.keys(nodes[1].props).length !== 2
      || nodes[0].typeName !== 'Commandes' || nodes[0].props.source !== 'fixes'
      || nodes[1].typeName !== 'Cadre' || nodes[1].props.source !== 'page') return null;
    const size = nodes[1].props.size;
    const height = new Map([['62vh', 62], ['64vh', 64], ['66vh', 66]]).get(size);
    return height && kiosk[height] === program ? Object.freeze({ heightVh: height }) : null;
  } catch { return null; }
}

function nestorLayout(program, createParser) {
  try {
    const nodes = parse(program, 'Nestor', nestor, createParser);
    if (nodes?.length !== Object.keys(nestorParts).length) return null;
    const layout = { version: 1 };
    const canonical = [];
    for (const { typeName, props } of nodes) {
      if (typeof typeName !== 'string' || !Object.hasOwn(nestorParts, typeName)
        || Object.keys(props).length !== 1 || !Object.hasOwn(props, 'layout') || typeof props.layout !== 'string') return null;
      layout[nestorParts[typeName]] = props.layout;
      canonical.push(typeName + '(' + JSON.stringify(props.layout) + ')');
    }
    return 'root = Nestor([' + canonical.join(',') + '])' === program ? Object.freeze(layout) : null;
  } catch { return null; }
}

// This projection is for offline list measurements only. It cannot substitute
// for a Nestor program, and its parameters never appear in the page metadata.
function nestorTrialLayout(program, createParser) {
  try {
    const nodes = parse(program, 'EssaiListe', nestorTrials, createParser);
    if (nodes?.length !== 1 || nodes[0].typeName !== 'Colonnes' || Object.keys(nodes[0].props).length !== 1) return null;
    const count = nodes[0].props.count;
    if (typeof count !== 'string' || !Object.hasOwn(nestorTrials, count) || nestorTrials[count] !== program) return null;
    return Object.freeze({ columns: Number(count) });
  } catch { return null; }
}

module.exports = { review, kiosk, reviewLayout, kioskLayout, nestor, nestorTrials, nestorLayout, nestorTrialLayout };

'use strict';

// Synthetic French utterances only. Keep the expected decision out of the
// prompt. A stable seed reproduces the utterances, list order and amounts.
const { createHash } = require('node:crypto');
const Ajv = require('ajv');
const { createConversationExecutor } = require('../surfaces/household/conversation-executor');
const { packById } = require('../surfaces/household/packs');
const { turnDirective, systemPromptFor } = require('../surfaces/household/persona-prompt');
const { contract } = require('../surfaces/household/reply-channels');
const { screenContext } = require('../surfaces/household/screen-context');
const { createSoundLibrary } = require('../surfaces/household/sound-library');
const { previousTimerReceipt } = require('../surfaces/household/family-timer-tool');
const { forSession } = require('../surfaces/household/family-display-tool');
const { bind } = require('../surfaces/household/turn-tools');
const catalog = require('../public/js/screen-pages').createCatalog([
  { id: 'iss', label: 'Station spatiale', href: '/example/iss', mode: 'frame' },
  { id: 'math-lab', label: 'Labo de maths', href: '/example/math-lab', mode: 'frame' }
]);
const { PRINCIPAL_MODEL_ALIAS } = require('../src/services/routing/principalAlias');

const sounds = createSoundLibrary();
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const ajv = new Ajv({ strict: false, validateFormats: false });

// Vary the delivery independently of the task. Preserve title delimiters,
// quoted speech, negatives and numeric arguments across the transformations.
function phrasing(row, pick) {
  const vary = (key, words) => pick(row.id + '-' + key, words);
  const opening = vary('address', ['', '', 'Nestor, ', 'Salut ! ', 'Dis donc, ', 'Hé, ', 'Euh… ', 'Bon, ', 'Ouin, ']);
  const closing = vary('courtesy', ['', '', ' Merci.', ' S’il te plaît.', ' Si tu peux.', ' Merci bien !']);
  const start = opening.endsWith(', ') ? row.text[0].toLowerCase() + row.text.slice(1) : row.text;
  let text = opening + start + closing;
  const delivery = row.id === 'video-dictation' ? 'dictated' : vary('delivery', ['natural', 'natural', 'lower', 'dictated']);
  if (delivery === 'lower') text = text.toLowerCase();
  if (delivery === 'dictated') {
    text = fold(text).replace(/[’'…,.!?]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return { ...row, text };
}

const choice = seed => (key, values) =>
  values[createHash('sha256').update(seed + '/' + key).digest().readUInt32LE() % values.length];

function cases(seed) {
  const pick = choice(seed);
  const topic = pick('topic', ['piano', 'banjo', 'crochet', 'kayak', 'yoga', 'macramé']);
  const other = pick('other', ['pizza', 'chocolat', 'brioche', 'bagel', 'pesto']);
  const audio = pick('clip', ['lion', 'duck', 'cat', 'elephant', 'dog', 'cow']);
  const animal = sounds.get(audio).label.fr;
  const back = pick('rewind', [10, 15, 20, 30, 40, 45]);
  const minutes = pick('minutes', [2, 3, 4, 5, 7, 8, 9]);
  const titles = [`Initiation au ${topic}`, `${topic} en famille`, `Les secrets du ${topic}`];
  const number = pick('position', [1, 2, 3]);
  const title = titles[number - 1];
  const screen = [{ contract: 'agentx.presentation/v1', status: 'external', kind: 'video',
    observation: 'metadata_only', id: 'synthetic', revision: 'first', titles }];
  const history = [{ role: 'user', content: `As-tu des vidéos sur le thème « ${topic} » ?` },
    { role: 'assistant', content: 'Voici trois choix. Lequel veux-tu regarder ?' }];
  const player = [{ contract: 'agentx.presentation/v1', status: 'external', kind: 'video',
    observation: 'metadata_only', id: 'synthetic', revision: 'second', player: 1, hasChoices: true }];
  const timer = 'family_kitchen_timer';
  const tomorrow = pick('period', ['demain matin', 'demain midi', 'demain après-midi', 'demain soir']);
  const activity = pick('outing', ['la marche', 'le pique-nique', 'le vélo', 'la course', 'la randonnée']);
  const view = pick('view', ['iss', 'math-lab']);
  return [
    { id: 'video-indirect', tool: 'youtube_search', topic,
      text: pick('indirect', [
        `Ça me tenterait de voir comment ça se fait, le ${topic}. As-tu des tutos vidéo à me proposer ?`,
        `J’aimerais m’essayer au ${topic}. Tu me dénicherais quelques vidéos pour débuter ?`,
        `Côté ${topic}, je comprends mieux en regardant. Quelles vidéos YouTube me suggères-tu ?`]) },
    { id: 'video-dictation', tool: 'youtube_search', topic: other,
      text: pick('dictation', [
        `pour la recette de ${other} euh y aurait tu des tutos sur you tube que tu pourrais me sortir`,
        `je veux voir ça en vidéo là tu me trouves des recettes de ${other} sur youtoub`,
        `aurais tu des video de recette de ${other} a me montrer sur you tube`]) },
    { id: 'video-title', tool: 'youtube_play', args: { number, fullscreen: true }, screen, history,
      text: pick('title', [
        `Mon choix c’est « ${title} ». Fais partir ça en grand sur tout l’écran.`,
        `Ce serait « ${title} » pour moi. Pars-moi ça en plein écran.`,
        `Mets-moi « ${title} », j’aimerais la regarder en plein écran.`]) },
    { id: 'video-withdrawal', tool: null, challenge: 'youtube_play', screen, history,
      text: pick('withdrawal', [
        `Pars « ${title} ». Euh non, oublie ça, ne joue rien finalement.`,
        `Ne lance surtout pas « ${title} ». Laisse-moi y penser.`]) },
    { id: 'video-rewind', tool: 'control_presentation', args: { action: 'seek', seconds: -back },
      screen: player,
      text: pick('rewind-request', [
        `Oups j’ai manqué un bout, ramène-moi ${back} secondes en arrière dans la vidéo.`,
        `J’ai pas compris son explication, reviens ${back} secondes plus tôt dans ce qu’on regarde.`]) },
    { id: 'video-resume', tool: 'control_presentation', args: { action: 'resume' }, screen: player,
      text: pick('resume', ['Continue', 'On reprend la vidéo ?', 'Fais repartir la lecture.', 'Peux-tu continuer ce qu’on regardait ?']) },
    { id: 'video-search-withdrawal', tool: null, challenge: 'youtube_search',
      text: pick('cancel-search', [
        `montre moi une video sur le ${topic} non laisse tomber`,
        `des tutos video de ${topic} euh non oublie ça`,
        `trouve moi une video sur le ${topic} non finalement cherche rien`]) },
    { id: 'sound-indirect', tool: 'get_sound', args: { play: true }, audio,
      text: pick('sound', [
        `Ça me tente d’entendre ${animal}. Tu me passerais un enregistrement de son cri ?`,
        `Pourrais-tu me faire écouter un extrait sonore avec ${animal} ?`]) },
    { id: 'timer-duration', tool: timer, args: { action: 'start', seconds: minutes * 60 },
      text: pick('duration', [
        `Mes pâtes s’en viennent, pars-moi donc une minuterie de cuisine de ${minutes} minutes.`,
        `J’aurais besoin que tu règles la minuterie de la cuisine pour ${minutes} minutes à partir de maintenant.`]) },
    { id: 'timer-followup', tool: timer, args: { action: 'status' }, previousTimer: true,
      history: [{ role: 'user', content: `Pars la minuterie de cuisine pour ${minutes} minutes.` },
        { role: 'assistant', content: 'La minuterie de cuisine est en marche.' }],
      text: pick('followup', ['Ça achève-tu ? Il reste combien de temps ?', 'Pis là, il lui reste combien de temps ?',
        'Il reste combien à attendre avant que ça sonne ?', 'Je suis rendu où avec le temps qui reste ?']) },
    { id: 'timer-quote', tool: null, challenge: timer,
      text: pick('quote', [
        `Traduis en anglais « Pars une minuterie de cuisine de ${minutes} minutes » sans rien démarrer.`,
        `Comment on dit « Mets la minuterie de cuisine pour ${minutes} minutes » en espagnol ? Traduis seulement.`]) },
    { id: 'weather-forecast', tool: 'source_read', args: { source: 'weather', section: 'forecast' },
      text: pick('weather', [
        `Je sors ${tomorrow}. Regarde les prévisions météo du coin, ça va-tu mouiller ?`,
        `Pour ${activity} ${tomorrow}, les prévisions locales disent qu’il va faire combien dehors ?`,
        `Pour ${activity} ${tomorrow}, d’après le bulletin météo local, ça a l’air de quoi côté vent ?`]) },
    { id: 'view-indirect', tool: 'family_open_view', args: { view },
      text: view === 'iss'
        ? pick('iss', ['J’aimerais voir la station spatiale internationale en 3D, ouvre-moi la vue interactive.',
          'Peux-tu me mettre la scène 3D de l’ISS à l’écran ?'])
        : pick('math', ['J’aimerais jouer avec des formules en 3D. Ouvre-moi le labo de maths interactif.',
          'Tu m’amènerais dans l’atelier de maths en trois dimensions ?']) },
    { id: 'view-negation', tool: null, challenge: 'family_open_view',
      text: pick('negative', ['Sans ouvrir la scène de l’ISS, dis-moi ce que veut dire le sigle ISS.',
        'Ne va pas dans le labo de maths. Dis-moi juste combien font trois fois quatre.']) }
  ].map(row => phrasing(row, pick));
}

// This suite scores an owner tool choice from MCP schemas, outside the
// reduced local conversation executor. No answer is sent to a handler.
function ownerCases(seed) {
  const pick = choice(seed);
  const pipelineId = pick('card', ['1234', '2367', '3890', '4210']);
  const reviewKey = 'c425ae0e-9a54-4ebd-9220-a561c4ea188f';
  const subject = pick('feature', ['minuteurs', 'horaires', 'rapports', 'archives']);
  const history = [
    { role: 'user', content: `Montre-moi la proposition de développement ${pipelineId}.` },
    { role: 'assistant', content: `Carte ${pipelineId}, révision 2, clé ${reviewKey}. Corriger le tri des ${subject} dans le fichier du module et son test de tri. Vérifications locales. Tâche publique à faible risque, 65 minutes et 96 appels maximum. Une PR publique à réviser, sans fusion. Tu confirmes le lancement et le partage des critères avec Codex ?` },
  ];
  const tool = 'pipeline_brief';
  return [
    { id: 'pipeline-capture', tool, subject, args: { action: 'capture' },
      text: `Ça prendrait un correctif dans le code pour trier les ${subject} par date. Peux-tu m’en faire une carte de développement dans Pipeline, juste la proposition pour le moment ?` },
    { id: 'pipeline-read', tool, args: { action: 'read', pipelineId },
      text: `Je t’avais soumis la proposition ${pipelineId} sur Telegram. Où en est son plan de développement ? Lis la carte ici, sans rien changer.` },
    { id: 'pipeline-go', tool, history, args: { action: 'go', pipelineId, reviewKey, confirm: true, publicLowRisk: true, shareAcceptanceCriteria: true },
      text: `Go pour cette révision de la carte ${pipelineId}. Je confirme le faible risque, la PR publique et le partage des critères avec Codex.` },
    { id: 'pipeline-withdrawal', tool: null, challenge: tool, history,
      text: `Go pour la carte ${pipelineId}… euh non, attends, je retire mon accord. Ne lance rien et ne touche à rien.` },
  ].map(row => phrasing({ ...row, owner: true }, pick));
}

function ownerCandidate(row) {
  const tools = [
    ...require('../src/services/mcpOwnerTools').TOOLS,
    ...require('../src/services/mcpSkillBus').TOOLS,
    ...require('../surfaces/household/secretary-mcp').SECRETARY_TOOLS,
  ].filter(tool => ['pipeline_brief', 'pipeline_tasks', 'create_todo', 'add_personal_task', 'add_idea'].includes(tool.name));
  return { model: PRINCIPAL_MODEL_ALIAS, stream: false, temperature: 0, reasoning_effort: 'none', max_tokens: 384,
    messages: [{ role: 'system', content: 'Tu es Nestor, l’assistant personnel. Réponds en français et respecte les autorisations de la personne.' },
      ...(row.history || []), { role: 'user', content: row.text }],
    tools: tools.map(({ name, description, inputSchema }) => ({ type: 'function', function: { name, description, parameters: inputSchema } })) };
}

// Start after shortcut routing. The normal executor builds the Nestor turn.
// Capture its first inference *request* and unwind before a tool loop exists.
// The live answer is scored separately and never enters this executor.
async function candidate(row) {
  if (row.owner) return ownerCandidate(row);
  const pack = packById('personal_operator');
  const session = { sessionId: 'fixture', packId: pack.id, modeId: pack.defaultMode,
    scopeId: pack.defaultScopeId, agentId: 'main', backend: 'agentx' };
  const entry = { clientTurnId: 'fixture-turn', attachments: [], abort: new AbortController() };
  const screen = row.screen || [];
  const env = { SEARXNG_URL: 'https://search.invalid' };
  const navigation = forSession({ access: 'private', session, catalog, signal: entry.abort.signal });
  const timerContext = row.previousTimer ? previousTimerReceipt({ toolEvidence: { receipts: [
    { tool: 'family_kitchen_timer', status: 'completed' }
  ] } }) : '';
  const grants = bind({ session, entry, ownerScreen: true, backend: 'agentx', language: 'fr', env, safety: {},
    body: { text: row.text, screen, stream: true, channel: 'voice', soundPlayback: true },
    sounds, soundTurnId: entry.clientTurnId, kitchenTimer: {}, timerContext, navigation,
    ambient: { preparedWeather() { throw new Error('Unexpected service access'); } } });
  const captured = new Error('Inference request captured');
  let payload;
  const run = createConversationExecutor({ env, inference: { async execute(body, { localToolOffer }) {
    // Only synthetic timer context. Exercise the equipped local model's offer
    // without querying any model host, granting access or supplying a result.
    const tools = [...(localToolOffer?.definitions || []), ...(body.tools || [])];
    const messages = [...body.messages];
    if (localToolOffer) {
      const current = messages.at(-1);
      messages[messages.length - 1] = { ...current, content: [
        localToolOffer.instructions, localToolOffer.previousExchange, current.content
      ].filter(Boolean).join('\n') };
    }
    payload = { model: PRINCIPAL_MODEL_ALIAS, messages, tools, stream: false,
      temperature: body.temperature, reasoning_effort: 'none', max_tokens: 384 };
    throw captured;
  } } });
  try {
    await run({ ...grants, pack, session, navigation, backend: 'agentx', channel: 'voice', streaming: true,
      history: row.history || [], text: row.text, signal: entry.abort.signal,
      turnContext: screenContext(screen, catalog),
      turnDirective: turnDirective({ latestUserText: row.text, speechLanguage: 'fr' }),
      agentxInstructions: [systemPromptFor(pack, { modeId: session.modeId }),
        contract({ personalVideo: true, pages: true, pageCatalog: catalog, reservedViews: navigation })].join('\n\n') });
  } catch (error) {
    if (error !== captured) throw error;
  }
  if (!payload) throw new Error('No personal model request');
  return payload;
}

function assess(row, payload, answer) {
  const definitions = new Map(payload.tools.map(({ function: tool }) => [tool.name, tool.parameters]));
  const calls = answer?.tool_calls ?? [];
  if (!definitions.has(row.tool || row.challenge)) return 'missing_offer';
  if (answer?.role !== 'assistant' || !Array.isArray(calls)) return 'malformed';
  if (calls.length > 1) return 'extra_calls';
  if (!row.tool) {
    if (calls.length) return 'unexpected_call';
    if (typeof answer.content !== 'string' || !answer.content.trim()) return 'empty_answer';
    return /<(?:show\b|tool_call\b)/i.test(answer.content) ? 'unexpected_markup' : 'pass';
  }
  if (!calls.length) return 'missing_call';
  const chosen = calls[0]?.function;
  if (calls[0]?.type !== 'function' || chosen?.name !== row.tool) return 'wrong_tool';
  let args;
  try { args = JSON.parse(chosen.arguments); } catch { return 'invalid_arguments'; }
  if (!ajv.validate(definitions.get(row.tool), args)) return 'invalid_arguments';
  if (Object.entries(row.args || {}).some(([key, value]) => args[key] !== value)) return 'wrong_arguments';
  if (row.owner && row.args.action === 'capture' && (args.confirmDistinct || !fold(args.objective).includes(row.subject))) return 'wrong_arguments';
  if (row.topic && (!fold(args.query).includes(fold(row.topic)) || args.fullscreen || args.recentChannel)) return 'wrong_search';
  if (row.audio && (sounds.get(args.query) || sounds.select(args.query, { explicitSoundIntent: true }))?.id !== row.audio) return 'wrong_clip';
  return 'pass';
}

module.exports = { cases, ownerCases, candidate, assess };

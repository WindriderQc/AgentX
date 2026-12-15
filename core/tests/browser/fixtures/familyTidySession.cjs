'use strict';

const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { Router } = require('express');
const { PNG } = require('pngjs');
const { createPhotoRoutes } = require('../../../routes/photos');
const { createPhotoFrameService } = require('../../../src/services/photos/photoFrameService');
const { createFamilyTidySession } = require('../../../src/services/familyTidySession');
const { createConversationImages } = require('../../../surfaces/household/conversation-images');
const { familyChore } = require('../../../src/domains/household/family');

// Distinct synthetic picture bytes let the browser verify the decoded pixels.
function picture(rows, color) {
  const image = new PNG({ width: rows[0].length, height: rows.length });
  rows.forEach((row, y) => [...row].forEach((pixel, x) => {
    image.data.writeUInt32BE(pixel === '#' ? color : 0xffffffff, (y * image.width + x) * 4);
  }));
  return PNG.sync.write(image);
}
const assets = new Map();
function chore(ref, title, note, rows, color) {
  const id = randomUUID();
  assets.set(id, picture(rows, color));
  return familyChore({ pipelineId: ref, profileId: 'test', status: 'queued', title, spec: note, referencePhotoId: id });
}
const chores = [
  chore('0041', 'Ranger les jouets', 'Mets les blocs dans le bac bleu.', ['..##..', '..##..', '##..##', '##..##'], 0x2455baff),
  chore('0042', 'Ranger le sac d’école', 'Accroche le sac au crochet.', ['..##..', '.####.', '.#..#.', '.####.'], 0x238455ff),
  chore('0043', 'Ranger la boîte à lunch', 'Pose la boîte sur le comptoir.', ['..##..', '.#..#.', '######', '######'], 0xd78419ff)
];
const dinosaur = picture(['....##', '....#.', '#.###.', '.###..', '.#.#..'], 0xad317bff);
const drawings = new Map();
let now = 1_000_000, tidySession, conversationImages;

const familyTasks = {
  listProfiles: async () => ({ profiles: [{ id: 'test', displayName: 'Test' }] }),
  room: async () => ({ room: { available: chores, waiting: [], completedToday: 0 } }),
  readChore: async ({ ref, profileId }) => chores.find(task => task.id === ref && task.profileId === profileId)
};

function model({ messages, tools }) {
  const last = messages.at(-1), text = messages.findLast(row => row.role === 'user').content.split('\n').at(-1);
  const call = (name, args) => {
    assert.ok(tools.some(tool => tool.function.name === name), name + ' must actually be offered');
    return { message: { content: '', tool_calls: [{ function: { name, arguments: args } }] } };
  };
  if (last.role === 'tool') {
    const result = JSON.parse(last.content);
    if (last.tool_name === 'family_cards_read') {
      const choice = result.items.find(row => row.kind === 'chore' && text.includes(row.title.slice(7)));
      const start = text.includes('dix minutes');
      return call('family_tidy_session', { action: start ? 'start' : 'focus', ref: choice.ref, profileId: choice.profileId, ...(start && { minutes: 10 }) });
    }
    assert.equal(result.outcome, 'active');
    return result.task.title + '. ' + result.task.instruction + ' ' + result.remainingText;
  }
  if (/dessine/i.test(text)) return '<show kind="image" source="draw" title="Dinosaure">Un petit dinosaure souriant.</show>';
  if (/reprend|combien/i.test(text)) return call('family_tidy_session', { action: 'resume' });
  return call('family_cards_read', { section: 'chores' });
}

function options() {
  return { familyTasks, tidySession, conversationImages, response: model,
    conversationEnv: { HOUSEHOLD_FAMILY_TOOLS: 'family_cards_read,family_tidy_session', HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' },
    continuityExecute: async body => {
      const reply = model(body);
      return { ok: true, body: typeof reply === 'string' ? { response: reply } : reply,
        metadata: { model: 'synthetic', conversationContinuity: { state: 'primary' } } };
    } };
}

function install(app, sessions) {
  const conversations = {
    getSession: async query => sessions.get(query.sessionId)?.conversations.getSession(query),
    updateSession: async (query, update) => sessions.get(query.sessionId).conversations.updateSession(query, update)
  };
  const frame = createPhotoFrameService({ config: () => ({ prefix: '/frame' }), client: {
    settings: () => ({ enabled: true }),
    json: async path => {
      if (path === '/search/random') return [];
      const id = path.split('/')[2];
      return assets.has(id) ? { id, type: 'IMAGE', visibility: 'timeline', originalPath: '/frame/' + id } : null;
    },
    image: async path => ({ contentType: 'image/png', bytes: assets.get(path.split('/')[2]) })
  } });
  tidySession = createFamilyTidySession({ conversations, familyTasks, frame, now: () => now });
  app.use('/api/photos', createPhotoRoutes({ frame, service: {} }));
  conversationImages = createConversationImages({ conversations, logger: { info() {} }, service: {
    status: () => ({ configured: true, conversationProfile: { id: 'fixture', width: 32, height: 32 } }),
    accept: async (request, { conversation }) => {
      assert.match(request.prompt, /dinosaure/);
      const op = { id: randomUUID(), state: 'queued', runtimeRestored: false, conversation };
      drawings.set(op.id, op);
      return op;
    },
    listForConversation: async scope => [...drawings.values()].filter(op => op.conversation.sessionId === scope.sessionId),
    getForConversation: async (id, scope) => {
      const op = drawings.get(id);
      assert.deepEqual(op.conversation, scope);
      return op;
    },
    image: async () => ({ mimeType: 'image/png', bytes: dinosaur })
  } });
  const router = Router();
  conversationImages.register(router);
  app.use('/api/voice-personas', router);
  app.post('/fixture/tidy/advance', (req, res) => { now += req.body.seconds * 1000; res.sendStatus(204); });
  app.post('/fixture/tidy/release/:id', (req, res) => {
    const op = drawings.get(req.params.id);
    if (op?.state !== 'queued') return res.sendStatus(409);
    Object.assign(op, { state: 'completed', runtimeRestored: true, artifact: { sha256: createHash('sha256').update(dinosaur).digest('hex') } });
    res.sendStatus(204);
  });
  app.get('/fixture/tidy', (_req, res) => {
    const h = [...sessions.values()].at(-1);
    res.json({ chores, count: drawings.size, focus: h?.session.familyTidy,
      receipt: h?.turns[0]?.toolEvidence?.receipts?.find(row => row.tool === 'family_tidy_session') });
  });
}

// This function is serialized into the real Famille page by the voice journey.
async function journey() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const read = async path => (await fetch(path)).json();
  const state = () => read('/fixture/tidy');
  const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function until(predicate, reason) {
    const end = performance.now() + 15000;
    while (!await predicate()) {
      if (performance.now() > end) throw Error(reason);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const listening = () => document.querySelector('#conversationPresence').dataset.state === 'listening';
  let utterances = 0;
  async function speak(text) {
    const before = (await read('/fixture/state')).synthesis.length;
    await say(text);
    utterances++;
    await until(async () => {
      const row = (await read('/fixture/state')).sessions[0]?.turns[utterances - 1];
      return listening() && row?.voiceTimings?.playbackOutcome === 'completed';
    }, 'La réponse vocale manque pour ' + text);
    return (await read('/fixture/state')).synthesis.slice(before).join(' ');
  }
  const board = () => document.querySelector('#conversationVisual .display-board-list');
  function pixels(img, rgb) {
    if (!img?.complete || !img.naturalWidth || img.hidden) return false;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return data.some((value, i) => i % 4 === 0 && value === rgb[0] && data[i + 1] === rgb[1] && data[i + 2] === rgb[2]);
  }
  const proof = [];
  await until(listening, 'Le micro simulé doit être prêt.');
  const { chores } = await state();
  for (const [i, task] of chores.entries()) {
    await speak(['Hey Nestor, commençons dix minutes de rangement avec les jouets.',
      'Maintenant, on range le sac d’école.', 'On passe à la boîte à lunch.'][i]);
    const { focus: selected } = await state();
    check(selected.participants[0].ref === task.id, 'La sélection initiale est incorrecte.');
    const queuedSpeech = await speak('Dessine un dinosaure.');
    check(/file d’attente/.test(queuedSpeech), 'Le dessin doit être en attente.');
    const drawingCard = board().firstElementChild;
    const id = drawingCard.dataset.key.slice('image:'.length);
    const trace = await read('/fixture/state');
    const op = trace.sessions[0].turns.at(-1).display[0].operation;
    check(op.id === id && (await read(op.statusUrl)).operation.state === 'queued', 'Mauvaise opération de dessin.');
    check((await fetch(op.statusUrl + '/image')).status === 409, 'Le dessin est arrivé trop tôt.');
    await post('/fixture/tidy/advance', { seconds: [60, 75, 55][i] });
    const speech = await speak('On reprend le rangement.');
    const expected = [540, 465, 395][i], spoken = ['9 minutes', '7 minutes et 45 secondes', '6 minutes et 35 secondes'][i];
    const { receipt, focus } = await state();
    check(receipt?.ref === task.id && receipt.photoId === task.referencePhotoId && receipt.remainingSeconds === expected, 'Mauvais résultat de reprise.');
    check(focus.revision === i + 1 && receipt.endsAt === 1_600_000, 'La reprise a changé la tâche ou l’échéance.');
    check(speech.includes(task.title) && speech.includes(task.note) && speech.includes(spoken), 'Mauvaise réponse transmise à la synthèse vocale : ' + speech);
    const photo = () => board().firstElementChild.querySelector('img');
    const color = [[36,85,186], [35,132,85], [215,132,25]][i];
    const correctPhoto = () => board().firstElementChild.dataset.key === 'family-tidy-photo'
      && photo()?.getAttribute('src') === '/api/photos/frame/' + task.referencePhotoId + '/image' && pixels(photo(), color);
    await until(correctPhoto, 'La bonne photo doit être affichée avant la livraison du dessin.');
    check(!drawingCard.querySelector('img'), 'Le dessin doit encore être absent à la reprise.');
    check((await post('/fixture/tidy/release/' + id, {})).ok, 'Libération du dessin impossible.');
    await until(() => pixels(drawingCard.querySelector('img'), [173,49,123]), 'Le navigateur doit décoder le dessin livré en retard.');
    check(correctPhoto() && board().querySelectorAll('[data-key="family-tidy-photo"]').length === 1, 'Le dessin a remplacé la photo de tâche.');
    check(JSON.stringify((await state()).focus) === JSON.stringify(focus), 'Le dessin a modifié la séance.');
    proof.push({ task: task.title, ref: receipt.ref, photoId: receipt.photoId, remainingSeconds: receipt.remainingSeconds,
      spoken: speech, photoDecoded: true, drawingId: id, drawingDecodedAfterResume: true });
    if (i === 1) {
      await post('/fixture/tidy/advance', { seconds: 15 });
      const follow = await speak('Combien de temps reste-t-il pour le rangement ?');
      const after = (await state()).receipt;
      check(follow.includes('7 minutes et 30 secondes') && after.ref === task.id && after.remainingSeconds === 450, 'Le temps doit continuer après le dessin.');
      proof[i].afterDrawingSeconds = after.remainingSeconds;
    }
  }
  check((await state()).count === 3, 'Une seule demande de dessin par interruption.');
  check((await read('/fixture/state')).sessions.length === 1, 'Les trois reprises doivent appartenir à la même conversation.');
  return { ok: true, proof, voiceTurns: utterances };
}

module.exports = { options, install, journey };

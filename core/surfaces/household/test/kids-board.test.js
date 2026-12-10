'use strict';
// Kids Room board (/kids): one card per child with large checkboxes, today's
// numbers, ideas and a joke; the page around it has no child picker, no doors
// to pages the navigation already offers, and no grocery list.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const read = name => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');
const window = {};
vm.runInNewContext(read('kids-jokes.js'), { window });
vm.runInNewContext(read('kids-board.js'), { window, Math, Map, Promise, Date });
const board = window.KidsBoard, jokes = window.KidsJokes;
const esc = value => String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));

const leo = { id: 'leo', displayName: 'Léo', avatar: '🦊', ageBand: 'school' };
const mia = { id: 'mia', displayName: 'Mia <3', avatar: '🐙', ageBand: 'little' };
const dishes = { id: '0041', title: 'Vider le lave-vaisselle', note: 'Les verres en haut', stars: 2, cadence: 'daily', dueToday: true };
const plant = { id: '0042', title: 'Arroser Gérard', stars: 1, overdue: true };
const bed = { id: '0043', title: 'Faire mon lit', stars: 1 };
const room = { next: plant, available: [plant, dishes], waiting: [bed], completedToday: 1 };
const clear = { next: null, available: [], waiting: [], completedToday: 3 };

test('today’s numbers count what is left, what waits for Dad and what he approved', () => {
  assert.deepEqual({ ...board.stats(room) }, { todo: 2, waiting: 1, approved: 1, checked: 2, total: 4, stars: 3 });
  assert.deepEqual({ ...board.stats(clear) }, { todo: 0, waiting: 0, approved: 3, checked: 3, total: 3, stars: 0 });
  assert.deepEqual({ ...board.stats() }, { todo: 0, waiting: 0, approved: 0, checked: 0, total: 0, stars: 0 });
});

test('a card shows each open chore as a checkbox and a checked chore as waiting for Dad', () => {
  const html = board.cardHtml(leo, room, esc, { frequency: () => 'chaque jour' });
  assert.match(html, /<h2>Léo<\/h2><p>2 à faire · 1 en attente de Papa<\/p>/);
  assert.match(html, /aria-label="2 sur 4 cochées aujourd’hui" style="--kid-progress:50%"/);
  // Open chores take a check; the late one is marked, and its note stays readable.
  assert.match(html, /class="kid-check is-late">\s*<input type="checkbox" data-kid-check="0042">/);
  assert.match(html, /<input type="checkbox" data-kid-check="0041">[\s\S]*Vider le lave-vaisselle<\/strong><small>Les verres en haut<\/small>/);
  assert.match(html, /aria-label="2 étoiles">★★<\/span><small>aujourd’hui<\/small>/);
  // A check already sent cannot be sent twice or taken back from here.
  assert.match(html, /class="kid-check is-waiting">\s*<input type="checkbox" data-kid-check="0043" checked disabled>/);
  assert.match(html, /Papa vérifie/);
  assert.match(html, /<dt>approuvées aujourd’hui<\/dt>[\s\S]*<dt>en attente de Papa<\/dt>[\s\S]*<dt>étoiles à gagner<\/dt>/);
  assert.doesNotMatch(html, /<button/);
  assert.equal((html.match(/data-kid-check=/g) || []).length, 3);
});

test('a card with nothing left celebrates, and an unreadable room says so without numbers', () => {
  const done = board.cardHtml(mia, clear, esc);
  assert.match(done, /<h2>Mia &lt;3<\/h2><p>All done!<\/p>/);
  assert.match(done, /Plus rien aujourd’hui/); assert.match(done, /--kid-progress:100%/);
  assert.doesNotMatch(done, /type="checkbox"/);
  const checked = board.cardHtml(mia, { available: [], waiting: [bed], completedToday: 0 }, esc);
  assert.match(checked, /<p>Tout est coché<\/p>/);
  const broken = board.cardHtml(mia, null, esc, { error: 'Family <service> is down' });
  assert.match(broken, /Indisponible pour l’instant/); assert.match(broken, /Family &lt;service&gt; is down/);
  assert.doesNotMatch(broken, /kid-stats|kid-joke/);
});

test('ideas put the late chore and the thirsty plant first, each child’s own', () => {
  const plants = [{ nickname: 'Gérard', care: [{ profileId: 'leo', overdue: true, waiting: false }] },
    { nickname: 'Bob', care: [{ profileId: 'mia', dueToday: true, waiting: false }] },
    { nickname: 'Lili', care: [{ profileId: 'leo', dueToday: true, waiting: true }] }];
  const mine = board.ideas(leo, room, { plants });
  assert.equal(mine.length, 2);
  assert.match(mine[0].text, /Commence par « Arroser Gérard » : elle est en retard\./);
  assert.equal(mine[1].href, '/kids/plants?profile=leo'); assert.match(mine[1].text, /^Gérard a besoin de toi dans Ma jungle\.$/);
  assert.deepEqual(Array.from(board.thirstyPlants(plants, 'mia'), entry => entry.nickname), ['Bob']);
  // Nothing left: something to do next, and the sound wall only when it has sounds.
  assert.deepEqual(Array.from(board.ideas(mia, clear), idea => idea.href), ['/lecture']);
  assert.deepEqual(Array.from(board.ideas(mia, clear, { sounds: true }), idea => idea.href), ['/lecture', '/kids/sounds']);
  assert.match(board.ideas(leo, { available: [dishes], waiting: [] })[0].text, /Encore une case à cocher/);
  // Nothing stands out: no idea, and the card leaves the list out.
  assert.deepEqual(Array.from(board.ideas(leo, { available: [dishes, bed], waiting: [] })), []);
  assert.doesNotMatch(board.cardHtml(leo, { available: [dishes, bed], waiting: [] }, esc), /kid-ideas|Hey Nestor/);
  const html = board.cardHtml(leo, room, esc, { plants });
  assert.match(html, /<a href="\/kids\/plants\?profile=leo">/);
});

test('the joke is the child’s own: stable for the day, about a chore or for the age band', () => {
  const day = '2026-12-10';
  const first = board.jokeFor(leo, room, day);
  assert.deepEqual({ ...first }, { ...board.jokeFor(leo, room, day) });
  assert.ok(Object.values(jokes.jokes).flat().map(joke => joke[0]).includes(first.question));
  // Over a month a child with dishes, a plant and a bed hears chore jokes and age jokes, never another band's.
  const themed = new Set([...jokes.jokes.dishes, ...jokes.jokes.plants, ...jokes.jokes.room].map(joke => joke[0]));
  const school = new Set(jokes.jokes.school.map(joke => joke[0]));
  let aboutChores = 0, forAge = 0;
  for (let index = 1; index <= 30; index += 1) {
    const joke = board.jokeFor(leo, room, `2026-11-${String(index).padStart(2, '0')}`);
    assert.ok(joke.themed ? themed.has(joke.question) : school.has(joke.question), joke.question);
    if (joke.themed) aboutChores += 1; else forAge += 1;
  }
  assert.ok(aboutChores > forAge && forAge > 0);
  // Without chores the joke comes from the age band; without a bank there is none.
  const little = new Set(jokes.jokes.little.map(joke => joke[0]));
  assert.ok(little.has(board.jokeFor(mia, clear, day).question));
  assert.equal(board.jokeFor(mia, clear, day, null), null);
  assert.match(board.cardHtml(mia, clear, esc, { joke: { question: 'Q <?>', answer: 'A', themed: false } }), /Une blague pour Mia &lt;3<\/figcaption><p>Q &lt;\?&gt;<\/p>/);
});

test('every joke is a French one with a question and an answer, for every age band and theme', () => {
  assert.deepEqual(Object.keys(jokes).sort(), ['jokes', 'themes']);
  for (const key of ['little', 'school', 'teen', ...Object.keys(jokes.themes)]) {
    assert.ok(jokes.jokes[key]?.length >= 2, key);
    for (const joke of jokes.jokes[key]) assert.ok(joke.length === 2 && joke.every(part => typeof part === 'string' && part.trim()), key);
    // French questions end with a spaced question mark; an English one would not.
    assert.ok(jokes.jokes[key].every(joke => / \?$/.test(joke[0])), key);
  }
  assert.ok(jokes.themes.homework.test('Faire mes devoirs') && jokes.themes.pets.test('Feed the cat') && !jokes.themes.room.test('Sortir le recyclage'));
  // The words of French chore titles reach their theme.
  assert.ok(jokes.themes.homework.test('Lire ou réviser mes leçons') && jokes.themes.room.test('Ranger mon sac et mes souliers') && jokes.themes.dishes.test('Aider à mettre la table'));
});

test('mount draws one card per child, sends a check once and refreshes only that child', async () => {
  const cards = profiles => profiles.map(profile => ({ dataset: { kidCard: profile.id }, innerHTML: '' }));
  const profiles = [leo, mia], children = cards(profiles), calls = [], toasts = [];
  let change;
  const host = { dataset: {}, children, addEventListener: (_name, handler) => { change = handler; }, set innerHTML(_value) {} };
  const rooms = { leo: { ...room }, mia: { ...clear } };
  const api = async (url, options) => {
    calls.push([url, options?.body]);
    if (url.startsWith('/api/family/room')) return { room: rooms[new URL(url, 'http://x').searchParams.get('profileId')] };
    if (url === '/api/family/plants') return { plants: [] };
    if (url === '/api/voice-personas/sounds') throw new Error('offline');
    if (url === '/api/family/chores/check-in') {
      if (JSON.parse(options.body).ref === '0041') throw new Error('Not open');
      rooms.leo = { next: dishes, available: [dishes], waiting: [bed, plant], completedToday: 1 };
      return {};
    }
    throw new Error(url);
  };
  const mounted = board.mount({ host, api, esc, toast: message => toasts.push(message), profiles, today: () => '2026-12-10' });
  await mounted.ready;
  assert.equal(host.dataset.count, '2');
  assert.match(children[0].innerHTML, /<h2>Léo<\/h2>/); assert.match(children[1].innerHTML, /All done!/);
  assert.deepEqual(Array.from(mounted.missions()), ['Léo : « Arroser Gérard »']);
  const box = ref => ({ checked: true, disabled: false, dataset: { kidCheck: ref }, closest(selector) { return selector === '[data-kid-check]' ? this : children[0]; } });
  const before = calls.length, plantBox = box('0042');
  await change({ target: plantBox });
  assert.deepEqual(calls.slice(before), [['/api/family/chores/check-in', '{"profileId":"leo","ref":"0042"}'], ['/api/family/room?profileId=leo', undefined]]);
  assert.match(children[0].innerHTML, /data-kid-check="0042" checked disabled/);
  assert.deepEqual(Array.from(mounted.missions()), ['Léo : « Vider le lave-vaisselle »']);
  // A refused check comes back unchecked, with the reason.
  const refused = box('0041');
  await change({ target: refused });
  assert.equal(refused.checked, false); assert.equal(refused.disabled, false); assert.deepEqual(toasts, ['Not open']);
  mounted.stop();
});

test('the Kids Room page has no child picker, no doors, no AI notice and no grocery list', () => {
  const app = read('app.js'), desk = read('desk-cards.js'), nav = read('household-navigation.js');
  const template = app.slice(app.indexOf('function kidsTemplate()'), app.indexOf('async function loadKids()'));
  assert.doesNotMatch(template, /<select|kidProfile|kids-sound-door|kidPlantDoor|kidSoundDoor|Nestor is an AI|kid-ai-boundary|kid-starters|href="\/lecture"/);
  assert.match(template, /id="kidBoard" class="kid-board"/);
  // Nestor's help is a line of tools above the board and a pop-up, not a section under it.
  assert.doesNotMatch(template, /kids-help|kid-modes|name="kidMode"/);
  assert.ok(template.indexOf('class="kid-tools"') < template.indexOf('id="kidBoard"'));
  assert.match(template, /<button class="kid-tool" type="button" data-kid-mode="\$\{id\}"/);
  assert.match(template, /<dialog id="kidHelp" class="kid-help"/); assert.match(template, /id="kidHelpMic"/);
  // The page speaks French; the mode names stay in English, each with a French line.
  assert.match(template, /Une chose à la fois\./); assert.match(app, /\['practice', '🎯', 'Quiz me', 'Une question à la fois\.'/);
  assert.match(app, /kidLabel\(chore, 'fr'\)/);
  // The five ways of helping are the pack's modes, so each one changes Nestor's instruction.
  const pack = require('../packs').PACKS.find(entry => entry.id === 'kidx_nestor');
  const offered = [...app.matchAll(/^    \['(\w+)', '[^']+', '[^']+', '[^']+', '[^']+'\],?$/gm)].map(match => match[1]);
  assert.deepEqual(offered, pack.modes.map(mode => mode.id));
  assert.ok(pack.modes.every(mode => mode.instruction));
  assert.doesNotMatch(desk, /kidsContent|data-shopping-list="kid"/);
  // The leaf and the speaker moved to the navigation, on both sides of the name.
  assert.match(nav, /\['\/kids\/sounds', 'Sounds', '🔊'\], \['\/kids\/plants', 'Ma jungle', '🌿'\], \['\/panel\/shopping', 'Shopping list'\]/);
  assert.match(nav, /link\.prepend\(side\(\)\); link\.append\(side\(\)\);/);
});

test('the shopping list has its own family page, open on arrival, and has left the panel', () => {
  const app = read('app.js'), shopping = read('household-shopping.js');
  const panel = app.slice(app.indexOf('async function loadPanel()'), app.indexOf('async function loadMemories()'));
  assert.doesNotMatch(panel, /HouseholdShopping/);
  assert.match(app, /if \(location\.pathname === '\/panel\/shopping'\) return await loadShopping\(\);/);
  assert.match(app, /HouseholdShopping\.mount\(\{ host: document\.getElementById\('familyShopping'\), api, esc, standalone: true \}\)/);
  assert.match(shopping, /if \(standalone\) void refresh\(\);/);
  const { allowedForFamilyDevice } = require('../family-device');
  assert.equal(allowedForFamilyDevice({ method: 'GET', path: '/panel/shopping', query: {} }), true);
});

test('a Nestor turn carrying a completed check-in receipt refreshes the board', () => {
  const receipt = status => ({ authority: 'core.family-chores', status: 'observed', receipts: [{ tool: 'family_chore_check_in', status }] });
  assert.equal(board.checkedIn(receipt('completed')), true);
  // A question or a failure changed nothing on the board.
  assert.equal(board.checkedIn(receipt('needs_choice')), false);
  assert.equal(board.checkedIn(receipt('failed')), false);
  assert.equal(board.checkedIn({ receipts: [{ tool: 'family_kitchen_timer', status: 'completed' }] }), false);
  assert.equal(board.checkedIn(null), false);
  const page = read('app.js');
  assert.match(page, /kidsRoom: \{ said: text \}/);
  assert.match(page, /KidsBoard\.checkedIn\(result\.data\.tools\)\) void board\?\.refresh\(\)/);
});

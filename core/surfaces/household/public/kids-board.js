/* Kids Room board (/kids): one card per child, two across, a row added for
   every further pair. A card is read at a glance from across the room: the
   child's chores as large checkboxes (a check asks Dad to approve), today's
   numbers, one or two ideas and a joke picked for that child. The builders
   are pure; mount() binds them to the family API. The card speaks French; a
   few short labels stay in English on purpose, as reading practice. */
(function (root) {
  'use strict';
  const MAX_IDEAS = 2;
  const REFRESH_MS = 60 * 1000;

  function hash(text) {
    let value = 2166136261;
    for (const char of String(text)) value = Math.imul(value ^ char.codePointAt(0), 16777619);
    return value >>> 0;
  }

  /** Today's numbers for one child, from the family room projection. */
  function stats(room = {}) {
    const todo = room.available || [], waiting = room.waiting || [];
    const approved = Math.max(0, Math.floor(Number(room.completedToday) || 0));
    const checked = waiting.length + approved;
    return { todo: todo.length, waiting: waiting.length, approved, checked, total: todo.length + checked,
      stars: todo.reduce((sum, chore) => sum + (Number(chore.stars) || 1), 0) };
  }

  /** Published plants with a chore of this child that is due and not yet checked. */
  function thirstyPlants(plants = [], profileId) {
    return plants.filter(plant => (plant.care || []).some(chore =>
      chore.profileId === profileId && !chore.waiting && (chore.dueToday || chore.overdue)));
  }

  /** At most two things worth doing next, most pressing first. */
  function ideas(profile, room = {}, { plants = [], sounds = false } = {}) {
    const todo = room.available || [], waiting = room.waiting || [], list = [];
    const late = todo.find(chore => chore.overdue);
    if (late) list.push({ icon: '⏰', text: `Commence par « ${late.title} » : elle est en retard.` });
    const thirsty = thirstyPlants(plants, profile.id);
    if (thirsty.length) {
      list.push({ icon: '🌿', href: `/kids/plants?profile=${encodeURIComponent(profile.id)}`,
        text: `${thirsty.map(plant => plant.nickname).join(', ')} ${thirsty.length > 1 ? 'ont' : 'a'} besoin de toi dans Ma jungle.` });
    }
    if (todo.length === 1 && !late) list.push({ icon: '🏁', text: 'Encore une case à cocher et tu as fini.' });
    if (!todo.length) {
      if (waiting.length) list.push({ icon: '👀', text: 'Papa va regarder ce que tu as coché.' });
      list.push({ icon: '📖', href: '/lecture', text: 'Lis une histoire avec Nestor.' });
      if (sounds) list.push({ icon: '🔊', href: '/kids/sounds', text: 'Devine un animal sur le mur des sons.' });
    }
    if (!list.length) list.push({ icon: '💬', text: 'Tu bloques ? Dis « Hey Nestor » et demande la première étape.' });
    return list.slice(0, MAX_IDEAS);
  }

  /**
   * One joke for this child and this day: about one of the child's chores when
   * the bank has one, otherwise for the child's age band. The same child keeps
   * the same joke all day; two children rarely share one.
   */
  function jokeFor(profile, room = {}, day, language, bank = root.KidsJokes) {
    const jokes = bank?.[language === 'en' ? 'en' : 'fr'];
    if (!jokes) return null;
    const titles = [...(room.available || []), ...(room.waiting || [])].map(chore => String(chore.title || ''));
    const themed = Object.entries(bank.themes || {})
      .filter(([, words]) => titles.some(title => words.test(title)))
      .flatMap(([theme]) => jokes[theme] || []);
    const seed = hash(`${profile.id}|${day}`);
    // Two days out of three the joke is about a chore, so the age jokes still come around.
    const pool = themed.length && seed % 3 ? themed : jokes[profile.ageBand] || jokes.school || [];
    const joke = pool[(seed >>> 3) % pool.length];
    return joke ? { question: joke[0], answer: joke[1], themed: pool === themed } : null;
  }

  function choreHtml(chore, esc, { waiting = false, frequency } = {}) {
    const stars = '★'.repeat(Math.max(1, Math.min(5, Number(chore.stars) || 1)));
    const state = waiting ? 'Papa vérifie' : chore.overdue ? 'en retard' : chore.dueToday ? 'aujourd’hui' : frequency?.(chore) || '';
    return `<li><label class="kid-check${waiting ? ' is-waiting' : chore.overdue ? ' is-late' : ''}">
      <input type="checkbox" data-kid-check="${esc(chore.id)}"${waiting ? ' checked disabled' : ''}>
      <span class="kid-check-box" aria-hidden="true"></span>
      <span class="kid-check-text"><strong>${esc(chore.title)}</strong>${chore.note && !waiting ? `<small>${esc(chore.note)}</small>` : ''}</span>
      <span class="kid-check-meta"><span aria-label="${stars.length} étoile${stars.length > 1 ? 's' : ''}">${stars}</span>${state ? `<small>${esc(state)}</small>` : ''}</span>
    </label></li>`;
  }

  /** The inside of one child's card. `room` is null when it could not be read. */
  function cardHtml(profile, room, esc, { plants, sounds, joke, frequency, error } = {}) {
    const head = (status, ring = '') => `<header class="kid-card-head"><span class="kid-avatar" aria-hidden="true">${esc(profile.avatar)}</span>
      <div class="kid-card-name"><h2>${esc(profile.displayName)}</h2><p>${esc(status)}</p></div>${ring}</header>`;
    if (!room) return `${head('Indisponible pour l’instant')}<p class="kid-card-empty">${esc(error || 'Les tâches n’ont pas pu être lues.')}</p>`;
    const count = stats(room), todo = room.available || [], waiting = room.waiting || [];
    const status = count.todo ? `${count.todo} à faire${count.waiting ? ` · ${count.waiting} en attente de Papa` : ''}`
      : count.waiting ? 'Tout est coché' : 'All done!';
    const percent = count.total ? Math.round(count.checked / count.total * 100) : 100;
    const ring = `<div class="kid-ring" role="img" aria-label="${count.checked} sur ${count.total} cochées aujourd’hui" style="--kid-progress:${percent}%"><span><strong>${count.checked}</strong><small>/${count.total}</small></span></div>`;
    const checks = todo.length || waiting.length
      ? `<ul class="kid-checks">${todo.map(chore => choreHtml(chore, esc, { frequency })).join('')}${waiting.map(chore => choreHtml(chore, esc, { waiting: true })).join('')}</ul>`
      : '<p class="kid-card-empty"><span aria-hidden="true">✓</span> Plus rien aujourd’hui. Va jouer, lire ou créer.</p>';
    const tile = (value, label) => `<div><dd>${value}</dd><dt>${label}</dt></div>`;
    const figures = `<dl class="kid-stats">${tile(count.approved, 'approuvées aujourd’hui')}${tile(count.waiting, 'en attente de Papa')}${tile(`${count.stars}<span aria-hidden="true">★</span>`, 'étoiles à gagner')}</dl>`;
    const next = ideas(profile, room, { plants, sounds }).map(idea => {
      const body = `<span aria-hidden="true">${idea.icon}</span><span>${esc(idea.text)}</span>`;
      return `<li>${idea.href ? `<a href="${esc(idea.href)}">${body}</a>` : `<p>${body}</p>`}</li>`;
    }).join('');
    const laugh = joke ? `<figure class="kid-joke"><figcaption>${joke.themed ? 'Une blague sur tes tâches' : `Une blague pour ${esc(profile.displayName)}`}</figcaption><p>${esc(joke.question)}</p><p class="kid-joke-answer">${esc(joke.answer)}</p></figure>` : '';
    return `${head(status, ring)}${checks}${figures}<ul class="kid-ideas" aria-label="Idées">${next}</ul>${laugh}`;
  }

  /** The chore each child would start with, for Nestor's "My task" help. */
  function missions(profiles, rooms) {
    return profiles.map(profile => {
      const next = rooms.get(profile.id)?.next;
      return next ? `${profile.displayName} : « ${next.title} »` : '';
    }).filter(Boolean);
  }

  /** True when a Nestor turn carries Core's receipt of a chore checked in by voice. */
  function checkedIn(tools) {
    return Boolean(tools?.receipts?.some(receipt => receipt.tool === 'family_chore_check_in' && receipt.status === 'completed'));
  }

  function mount({ host, api, esc, toast, profiles, language = 'fr', frequency, today = () => new Date().toLocaleDateString('en-CA') }) {
    const rooms = new Map(), errors = new Map(), drawn = new Map();
    let plants = [], sounds = false, saving = 0;
    host.dataset.count = String(profiles.length);
    host.innerHTML = profiles.map(profile => `<article class="kid-card" data-kid-card="${esc(profile.id)}"></article>`).join('');
    const card = profile => [...host.children].find(node => node.dataset.kidCard === profile.id);
    async function read(profile) {
      try {
        rooms.set(profile.id, (await api(`/api/family/room?profileId=${encodeURIComponent(profile.id)}`)).room);
        errors.delete(profile.id);
      } catch (error) { rooms.delete(profile.id); errors.set(profile.id, error.message); }
    }
    function draw(profile) {
      const room = rooms.get(profile.id) || null;
      const html = cardHtml(profile, room, esc, { plants, sounds, frequency, error: errors.get(profile.id),
        joke: room && jokeFor(profile, room, today(), language) });
      // An unchanged card is left alone so a refresh never moves what a child is looking at.
      if (drawn.get(profile.id) === html) return;
      drawn.set(profile.id, html); card(profile).innerHTML = html;
    }
    async function refresh() {
      await Promise.all(profiles.map(read));
      profiles.forEach(draw);
    }
    host.addEventListener('change', async event => {
      const box = event.target.closest('[data-kid-check]');
      const profile = box && profiles.find(entry => entry.id === box.closest('[data-kid-card]')?.dataset.kidCard);
      if (!profile || !box.checked) return;
      box.disabled = true; saving += 1;
      try {
        await api('/api/family/chores/check-in', { method: 'POST', body: JSON.stringify({ profileId: profile.id, ref: box.dataset.kidCheck }) });
        await read(profile); draw(profile);
      } catch (error) { box.checked = false; box.disabled = false; toast(error.message); }
      finally { saving -= 1; }
    });
    const extras = Promise.all([
      api('/api/family/plants').then(data => { plants = data.plants || []; }, () => {}),
      api('/api/voice-personas/sounds').then(data => { sounds = Boolean(data.sounds?.length); }, () => {})
    ]);
    const ready = extras.then(refresh);
    // Dad approves from another screen: the board catches up by itself.
    const timer = root.setInterval?.(() => { if (!root.document?.hidden && !saving) void refresh(); }, REFRESH_MS);
    return { ready, refresh, missions: () => missions(profiles, rooms), available: () => rooms.size > 0, stop: () => root.clearInterval?.(timer) };
  }

  root.KidsBoard = { mount, stats, ideas, jokeFor, cardHtml, missions, thirstyPlants, checkedIn };
})(typeof window === 'undefined' ? globalThis : window);

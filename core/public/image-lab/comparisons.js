'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const french = navigator.language.toLowerCase().startsWith('fr');
  const label = (en, fr) => french ? fr : en;
  if (french) {
    document.documentElement.lang = 'fr';
    document.title = 'AgentX · Laboratoire d’images';
    for (const root of [document, $('candidate').content]) {
      root.querySelectorAll('[data-fr]').forEach(el => { el.textContent = el.dataset.fr; });
    }
  }
  const text = value => typeof value === 'string' ? value.trim() : '';
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const node = (tag, value) => { const el = document.createElement(tag); el.textContent = value; return el; };
  const join = parts => parts.filter(Boolean).join(' · ');
  const formatTime = value => {
    const milliseconds = Date.parse(text(value));
    return Number.isFinite(milliseconds)
      ? new Date(milliseconds).toLocaleString(navigator.language, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  };
  const name = item => text(item.title) || text(item.id) || label('Untitled', 'Sans titre');
  const facts = (item, parameters = item) => join([
    Number.isInteger(item.width) && Number.isInteger(item.height) && item.width > 0 && item.height > 0
      && item.width + ' × ' + item.height,
    Number.isInteger(parameters?.steps) && parameters.steps + label(' steps', ' étapes'),
    Number.isSafeInteger(parameters?.seed) && label('Seed ', 'Graine ') + parameters.seed
  ]);

  // Only local, passive Lab files can become URLs. Never use catalogue text as markup.
  function file(value, evidence = false) {
    const prefix = '/images/labo/';
    if (typeof value !== 'string' || !value.startsWith(prefix)) return '';
    if (!value.slice(prefix.length).split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))) return '';
    return /\.(png|jpe?g|webp|avif|gif)$/i.test(value) || (evidence && /\.(json|md|csv|txt)$/i.test(value)) ? value : '';
  }

  function link(parent, title, href) {
    if (!href) return;
    const anchor = node('a', title);
    anchor.href = href;
    anchor.rel = 'noopener noreferrer';
    anchor.target = '_blank';
    parent.append(anchor);
    return anchor;
  }

  function showItem(article, item, reference) {
    const get = selector => article.querySelector(selector);
    const preview = file(item.src);
    const original = file(item.original);
    const picture = get('.picture');
    const links = get('.links');
    const title = reference ? label('Starting image', 'Image de départ') : name(item);
    get('h3').textContent = title;
    // A deposited reference can inherit the result's metadata. Never attribute it to the input.
    get('.model').textContent = reference ? '' : text(item.model);
    get('.facts').textContent = reference ? '' : facts(item);
    get('.timing').textContent = !reference && Number.isFinite(item.seconds) && item.seconds >= 0
      ? join([item.seconds.toLocaleString(navigator.language, { maximumFractionDigits: 2 }) + ' s',
        text(item.timeScope) || label('Timing scope unknown', 'Durée sans périmètre précisé')]) : '';
    links.replaceChildren();
    const originalLink = link(links, label('Open original ↗', 'Voir l’original ↗'), original);
    if (!reference) {
      link(links, label('Receipt ↗', 'Reçu ↗'), file(item.receipt, true));
      link(links, label('Workflow ↗', 'Graphe ↗'), file(item.graph, true));
    }
    get('.note').textContent = reference ? '' : text(item.note);
    get('.status').textContent = reference ? '' : text(item.status);
    get('code').textContent = reference || !text(item.sha256) ? '' : 'SHA-256 · ' + text(item.sha256);
    get('details').hidden = reference || ![item.note, item.status, item.sha256].some(text);
    const missing = () => picture.replaceChildren(node('p', label('Image unavailable', 'Image indisponible')));
    if (!preview && !original) return missing();
    const image = document.createElement('img');
    image.alt = title;
    image.onerror = () => {
      if (picture.firstChild !== image) return;
      if (original && image.getAttribute('src') !== original) {
        image.src = original;
      } else {
        originalLink?.remove();
        missing();
      }
    };
    picture.replaceChildren(image);
    image.src = preview || original;
  }

  const review = globalThis.ImageLabBlindReview?.mount({ file, label, name, node, join });
  if (!review) $('blind-help').textContent = label('Blind review unavailable.', 'Comparaison à l’aveugle indisponible.');

  function initialPair(group, count, available = count) {
    const selection = [0, 1].slice(0, available).map(index => {
      const saved = group.defaultPair?.[index];
      return Number.isInteger(saved) && saved >= 0 && saved < count ? saved : index;
    });
    if (selection.length === 2 && selection[0] === selection[1]) selection[1] = selection[0] === 0 ? 1 : 0;
    return selection;
  }

  function showPair(group) {
    const items = group.items.filter(record);
    const count = items.length;
    if (record(group.reference)) items.push(group.reference);
    const pair = $('pair');
    pair.replaceChildren();
    if (!count) {
      review?.reset();
      pair.append(node('p', label('No results in this group.', 'Aucun résultat dans ce groupe.')));
      return;
    }
    const selection = initialPair(group, count, items.length);
    const render = () => {
      review?.select(group.id, selection.map(index => index < count ? items[index] : null));
      selection.forEach((current, side) => {
        const article = pair.children[side];
        if (article.dataset.index === String(current)) return;
        article.dataset.index = article.querySelector('select').value = String(current);
        showItem(article, items[current], current === count);
      });
    };
    selection.forEach((_, side) => {
      const article = $('candidate').content.firstElementChild.cloneNode(true);
      article.querySelector('.letter').textContent = side === 0 ? 'A' : 'B';
      const select = article.querySelector('select');
      select.setAttribute('aria-label', side === 0 ? 'Image A' : 'Image B');
      items.forEach((item, index) => select.add(new Option(index === count
        ? label('Starting image', 'Image de départ') : (index + 1) + ' · ' + name(item), index)));
      select.disabled = items.length === 1;
      select.onchange = () => {
        const next = Number(select.value);
        if (selection[1 - side] === next) selection[1 - side] = selection[side];
        selection[side] = next;
        render();
      };
      pair.append(article);
    });
    render();
  }

  function showGroups(groups, previousId) {
    const select = $('group');
    select.replaceChildren();
    groups.forEach((group, index) => select.add(new Option((index + 1) + ' · ' + name(group), index)));
    function show(index) {
      const group = groups[index];
      select.value = String(index);
      $('previous').disabled = index === 0;
      $('next').disabled = index === groups.length - 1;
      $('group-title').textContent = name(group);
      $('description').textContent = text(group.description);
      $('brief').textContent = text(group.brief);
      $('scope').textContent = text(group.scope);
      $('evidence').replaceChildren();
      link($('evidence'), label('Trial evidence ↗', 'Pièces de l’essai ↗'), file(group.evidence, true));
      $('context').hidden = !text(group.brief) && !text(group.scope) && !$('evidence').childElementCount;
      $('comparisons').dataset.group = text(group.id);
      showPair(group);
    }
    select.onchange = () => show(select.selectedIndex);
    $('previous').onclick = () => show(select.selectedIndex - 1);
    $('next').onclick = () => show(select.selectedIndex + 1);
    show(Math.max(0, groups.findIndex(group => group.id === previousId)));
    $('comparisons').hidden = false;
  }

  async function read(path) {
    const response = await fetch('/images/labo/api/' + path, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Lab data unavailable');
    return response.json();
  }

  async function readGroups() {
    $('summary').textContent = label('Reading archive…', 'Lecture des archives…');
    $('comparisons').hidden = true;
    $('snapshot').textContent = '';
    $('occupancy').textContent = label('Reading…', 'Lecture…');
    try {
      const data = await read('lab');
      if (!Array.isArray(data?.groups)) throw new Error('Missing groups');
      const groups = data.groups.filter(group => record(group) && Array.isArray(group.items));
      const total = groups.reduce((n, group) => n + group.items.filter(record).length, 0);
      $('summary').textContent = groups.length
        ? join([label('Groups ', 'Groupes ') + groups.length, label('Entries ', 'Résultats ') + total])
        : label('No comparison groups available.', 'Aucun groupe de comparaison disponible.');
      const observed = formatTime(data.publishedAtUtc);
      $('snapshot').textContent = observed ? label('Archive snapshot · ', 'Instantané des archives · ') + observed
        : label('Undated archive', 'Archives non datées');
      const core = data.core;
      const hosts = core?.available && record(core.byHost) ? Object.entries(core.byHost) : [];
      $('occupancy').textContent = hosts.length
        ? join([formatTime(core.observedAt), ...hosts.map(([host, state]) => host + ' — ' + (state?.blocked
          ? label('busy or blocked', 'occupé ou bloqué') : label('no block reported', 'aucun blocage signalé')))])
        : label('Live status unavailable.', 'État en direct indisponible.');
      if (groups.length) showGroups(groups, $('comparisons').dataset.group);
    } catch {
      $('summary').textContent = label('Could not read the comparison archive. Check the shared folder or refresh.',
        'Lecture des comparaisons impossible. Vérifiez le dossier partagé ou actualisez.');
      $('occupancy').textContent = label('Live status unavailable.', 'État en direct indisponible.');
    }
  }

  async function readCatalogue(id, title) {
    const target = document.createElement('details');
    const heading = node('summary', title + ' …');
    target.append(heading);
    $('catalogues').append(target);
    try {
      const { catalogue } = await read('recipes/' + id);
      if (catalogue?.id !== id || catalogue.state !== 'prepared_only' || catalogue.automaticDispatch !== false
          || !Array.isArray(catalogue.entries)) throw new Error('Invalid catalogue');
      const entries = catalogue.entries.filter(record);
      heading.textContent = title + ' · ' + entries.length;
      const list = document.createElement('ul');
      for (const entry of entries) {
        const item = node('li', name(entry));
        item.append(node('p', join([text(entry.model), facts(entry, entry.parameters)])));
        list.append(item);
      }
      target.append(list);
    } catch {
      heading.textContent = title + label(' · Unavailable', ' · Indisponible');
      target.append(node('p', label('Could not read this catalogue.', 'Lecture de ce catalogue impossible.')));
    }
  }

  async function refresh() {
    review?.reset();
    $('reload').disabled = true;
    $('catalogues').replaceChildren();
    await Promise.all([readGroups(), readCatalogue('scenes', label('Scenes', 'Scènes')),
      readCatalogue('edit', label('Edits', 'Retouches')), readCatalogue('finish16', label('Finishing', 'Finition'))]);
    $('reload').disabled = false;
  }
  // Blind deep links never build labelled cards or load previews or recipe lists
  // before the reviewer exits, even if the archive or a pair is unavailable.
  let direct = location.hash === '#blind' || location.hash.startsWith('#blind=');
  async function openBlindLink() {
    $('blind-status').textContent = label('Reading archive…', 'Lecture des archives…');
    $('blind-review').hidden = false;
    if (!review) {
      $('blind-status').textContent = $('blind-help').textContent;
      return;
    }
    try {
      const data = await read('lab');
      if (!direct) return;
      const groups = data.groups.filter(group => record(group) && Array.isArray(group.items));
      const ordinal = /^#blind=([1-9][0-9]*)$/.exec(location.hash);
      const group = location.hash === '#blind' ? groups.find(g => g.items.filter(record).length >= 2)
        : ordinal && groups[Number(ordinal[1]) - 1];
      if (!group) {
        $('blind-status').textContent = label('Comparison unavailable. Return to the Lab to choose a pair.',
          'Comparaison indisponible. Revenez au laboratoire pour choisir une paire.');
        return;
      }
      $('comparisons').dataset.group = text(group.id);
      const items = group.items.filter(record);
      review.select(group.id, initialPair(group, items.length).map(index => items[index]));
      if ($('blind-start').disabled) $('blind-status').textContent = $('blind-help').textContent;
      else await review.begin();
    } catch {
      if (direct) $('blind-status').textContent = label('Could not read the comparison. Check the archive or refresh.',
        'Impossible de lire la comparaison. Vérifiez les archives ou actualisez.');
    }
  }

  function browse() {
    $('lab-header').hidden = $('lab-browser').hidden = false;
    $('blind-review').hidden = true;
    refresh();
  }
  $('blind-close').onclick = () => {
    review?.close();
    if (direct) {
      direct = false;
      history.replaceState(null, '', location.pathname + location.search);
      browse();
      $('lab-browser').querySelector('h1').focus();
    } else $('blind-start').focus();
  };
  $('reload').onclick = refresh;
  if (direct) openBlindLink();
  else browse();
})();

'use strict';

// Judge two archived originals entirely in the browser. The control and
// receipt only retain a mapping while the same pair remains selected.
(() => {
  const sides = ['A', 'B'];
  const validHash = /^[a-f0-9]{64}$/i;
  const text = value => typeof value === 'string' ? value.trim() : '';
  const fail = reason => { throw new Error(reason); };
  function selection(groupId, pair, file) {
    if (pair.length !== 2 || !pair.every(Boolean)) fail('pair');
    if (!text(groupId)) fail('identity');
    const entries = pair.map((item, index) => {
      const original = file(item.original);
      if (!original) fail('original');
      const declared = text(item.sha256).toLowerCase();
      if (item.sha256 != null && item.sha256 !== '' && !validHash.test(declared)) fail('hash');
      return { selection: sides[index], itemId: text(item.id) || null, original, declared };
    });
    if (entries[0].original === entries[1].original) fail('duplicate');
    return { groupId, entries };
  }

  async function readOriginal(entry, signal) {
    const response = await fetch(entry.original, { signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' });
    if (!response.ok) fail('original');
    const image = await response.blob();
    if (!/^image\/(png|jpeg|webp|avif|gif)$/i.test(image.type)) fail('original');
    const digest = await crypto.subtle.digest('SHA-256', await image.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const { declared, ...source } = entry;
    if (declared && declared !== sha256) fail('hash');
    return { image, identity: { ...source, sha256, verifiedAgainstCatalogue: Boolean(declared) } };
  }

  function assign(entries) {
    if (entries[0].identity.sha256 === entries[1].identity.sha256) fail('duplicate');
    // Draw after both GETs. The order or duration of the reads cannot label the sides.
    const swap = crypto.getRandomValues(new Uint8Array(1))[0] & 1;
    return { A: entries[swap], B: entries[1 - swap] };
  }

  function mount({ file, label, name, node, join }) {
    const $ = id => document.getElementById(id);
    const start = $('blind-start'), content = $('blind-content'), pair = $('blind-pair');
    const votes = [...$('blind-decision').querySelectorAll('button')], zoom = $('blind-zoom');
    const messages = {
      pair: label('Select two different results. A starting image is ineligible.', 'Choisissez deux résultats différents. Une image de départ ne peut pas participer.'),
      identity: label('This group has no archive ID. Choose another group.', 'Ce groupe n’a pas d’identifiant d’archive. Choisissez un autre groupe.'),
      original: label('Both original images must be available. Check the files and refresh.', 'Les deux originaux doivent être accessibles. Vérifiez les fichiers et actualisez.'),
      hash: label('An archive hash is invalid or does not match the original. Check the catalogue.', 'Une empreinte est invalide ou ne correspond pas au fichier. Vérifiez le catalogue.'),
      duplicate: label('Both selections have the same original. Choose a different result.', 'Les deux choix ont le même original. Choisissez un autre résultat.'),
      crypto: label('Open the Lab over HTTPS to verify the originals.', 'Ouvrez le laboratoire en HTTPS pour vérifier les originaux.'),
      timeout: label('The check timed out. Return to the Lab and try again.', 'Le délai de vérification est dépassé. Revenez au laboratoire et réessayez.')
    };
    let source, active;

    function toggle(open) {
      $('lab-browser').hidden = $('lab-header').hidden = open;
      $('blind-review').hidden = !open;
    }

    function close() {
      if (!active) return;
      active.controller.abort();
      active = null;
      pair.replaceChildren();
      $('blind-identities').replaceChildren();
      $('blind-verdict').textContent = $('blind-status').textContent = '';
      $('blind-result').hidden = content.hidden = true;
      $('blind-decision').hidden = false;
      zoom.value = '0';
      votes.forEach(button => { button.disabled = true; });
      toggle(false);
    }

    function reset() {
      close();
      source = null;
      start.disabled = true;
      $('blind-help').textContent = messages.pair;
    }

    function select(groupId, items) {
      reset();
      try {
        const chosen = selection(groupId, items, file);
        if (!globalThis.crypto?.subtle) fail('crypto');
        source = { ...chosen, items };
        start.disabled = false;
        $('blind-help').textContent = label('Shuffle these two originals and hide the labels until you vote.',
          'Mélangez les deux originaux et masquez leur identité jusqu’au vote.');
      } catch (error) { $('blind-help').textContent = messages[error.message] || messages.original; }
    }

    function ready(run) {
      return run && !run.result && !content.hidden && sides.every(side => run.panels[side].input.value.trim());
    }

    function panel(run, side, bitmap) {
      const article = document.createElement('article'), letter = node('span', side);
      letter.className = 'letter';
      const picture = document.createElement('div'), canvas = document.createElement('canvas');
      picture.className = 'review-picture';
      picture.setAttribute('role', 'region');
      picture.setAttribute('aria-label', label('View ', 'Vue ') + side);
      picture.setAttribute('aria-describedby', 'pan-help');
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'Image ' + side);
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      picture.append(canvas);
      const input = document.createElement('textarea');
      input.id = 'observation-' + side;
      input.rows = 2;
      input.required = true;
      input.maxLength = 2000;
      input.autocomplete = 'off';
      input.placeholder = label('Which detail is present, missing or changed?', 'Quel détail est présent, absent ou modifié ?');
      input.oninput = () => {
        if (active === run) votes.forEach(button => { button.disabled = !ready(run); });
      };
      const heading = node('label', label('Observation for ', 'Observation pour ') + side);
      heading.htmlFor = input.id;
      article.append(letter, picture, heading, input);
      picture.onscroll = () => {
        if (active !== run || zoom.value === '0') return;
        const { left, top } = run.panels[side];
        if (picture.scrollLeft === left && picture.scrollTop === top) return;
        const partner = run.panels[side === 'A' ? 'B' : 'A'];
        const other = partner.picture;
        other.scrollLeft = picture.scrollLeft / Math.max(1, picture.scrollWidth - picture.clientWidth) * (other.scrollWidth - other.clientWidth);
        other.scrollTop = picture.scrollTop / Math.max(1, picture.scrollHeight - picture.clientHeight) * (other.scrollHeight - other.clientHeight);
        partner.left = other.scrollLeft;
        partner.top = other.scrollTop;
      };
      return { article, picture, canvas, input };
    }

    zoom.onchange = () => {
      if (!active || content.hidden) return;
      const scale = Number(zoom.value);
      for (const { picture, canvas } of Object.values(active.panels)) {
        picture.classList.toggle('zoomed', scale !== 0);
        picture.tabIndex = scale ? 0 : -1;
        canvas.style.width = scale ? canvas.width * scale + 'px' : '';
        canvas.style.height = scale ? canvas.height * scale + 'px' : '';
        picture.scrollTo(0, 0);
      }
    };

    async function begin() {
      if (!source || active) return;
      const run = active = { controller: new AbortController(), source, panels: {}, candidates: {} };
      toggle(true);
      $('blind-title').focus();
      $('blind-status').textContent = label('Checking both originals…', 'Vérification des deux originaux…');
      const timeout = setTimeout(() => run.controller.abort(), 30000);
      const signal = run.controller.signal;
      try {
        const entries = await Promise.all(run.source.entries.map(entry => readOriginal(entry, signal)));
        if (active !== run) return;
        const drawn = assign(entries);
        for (const side of sides) {
          const bitmap = await createImageBitmap(drawn[side].image);
          try {
            if (active !== run) return;
            if (signal.aborted) fail('timeout');
            run.panels[side] = panel(run, side, bitmap);
            run.candidates[side] = drawn[side].identity;
          } finally { bitmap.close(); }
        }
        // Reveal both sides in a single paint, with no source URLs on either one.
        pair.replaceChildren(...sides.map(side => run.panels[side].article));
        $('blind-status').textContent = label('Order randomized. Inspect each original before voting.', 'Ordre aléatoire. Examinez chaque original avant de voter.');
        content.hidden = false;
      } catch (error) {
        if (active !== run) return;
        $('blind-status').textContent = signal.aborted ? messages.timeout : messages[error.message] || messages.original;
        run.controller.abort();
      } finally { clearTimeout(timeout); }
    }

    function reveal(button) {
      const run = active;
      if (!ready(run)) return;
      const observations = {};
      for (const side of sides) {
        const { input } = run.panels[side];
        input.readOnly = true;
        observations[side] = input.value.trim();
        const record = run.candidates[side];
        const item = run.source.items[sides.indexOf(record.selection)];
        const detail = document.createElement('article');
        const duration = Number.isFinite(item.seconds) && item.seconds >= 0 ?
          join([item.seconds.toLocaleString(navigator.language) + ' s', text(item.timeScope) || label('Timing scope unknown', 'Durée sans périmètre précisé')]) : '';
        detail.append(node('h3', join([side, name(item)])), node('p', join([text(item.model), duration])),
          node('p', label('Original position ', 'Position initiale ') + record.selection),
          node('code', (record.verifiedAgainstCatalogue ? label('Verified SHA-256', 'SHA-256 vérifié') :
            label('Computed SHA-256, no archived hash', 'SHA-256 calculé, sans empreinte archivée')) + ' · ' + record.sha256));
        $('blind-identities').append(detail);
      }
      const vote = button.dataset.vote;
      run.result = { schema: 'agentx.image-lab-vote.v1', groupId: run.source.groupId, votedAt: new Date().toISOString(),
        vote, observations, candidates: run.candidates };
      $('blind-decision').hidden = true;
      $('blind-status').textContent = label('Vote recorded on this page only.', 'Vote enregistré uniquement sur cette page.');
      $('blind-verdict').textContent = join([label('Your vote', 'Votre vote'), ['A', 'B'].includes(vote) ? vote : button.textContent]);
      $('blind-result').hidden = false;
      $('blind-verdict').focus();
    }

    $('blind-export').onclick = () => {
      if (!active?.result) return;
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(new Blob([JSON.stringify(active.result, null, 2) + '\n'], { type: 'application/json' }));
      anchor.download = 'image-lab-vote.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(anchor.href), 10000);
    };
    votes.forEach(button => { button.onclick = () => reveal(button); });
    start.onclick = begin;
    return { select, reset, begin, close };
  }

  if (typeof module === 'object' && module.exports) module.exports = { selection, readOriginal, assign };
  else globalThis.ImageLabBlindReview = { mount };
})();

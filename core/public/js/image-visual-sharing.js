(function (root) {
  'use strict';

  const roles = { sticker: 'Sticker', background: 'Background' };
  const mats = ['grid', 'light', 'dark'];
  const positive = number => Number.isSafeInteger(number) && number > 0;
  const valid = copy => copy && typeof copy.active === 'boolean' && positive(copy.version) &&
    positive(copy.sourceVersion) && positive(copy.width) && positive(copy.height) &&
    typeof copy.name === 'string' && Array.isArray(copy.aliases) && copy.aliases.every(alias => typeof alias === 'string') &&
    Array.isArray(copy.uses) && copy.uses.length && copy.uses.every(use => Object.hasOwn(roles, use));
  const summary = copy => [
    copy.name + ' · ' + copy.uses.map(use => roles[use]).join(' + '),
    copy.aliases.length ? 'Also called ' + copy.aliases.join(', ') : '',
    'From Workshop v' + copy.sourceVersion
  ].filter(Boolean).join('\n');

  function init({ fetchImpl, requestOptions, listen, refresh, onConflict }) {
    const $ = id => document.getElementById('image-family-' + id);
    const panel = $('panel');
    if (!panel) return null;
    let item, share, controller, proposal, pending, phase = 'idle';
    const path = () => '/api/images/visuals/' + item.id + '/family';
    const locked = () => Boolean(proposal) || phase === 'edit';
    function error(message) {
      $('error').textContent = message;
      $('error').hidden = !message;
      if (message) $('error').scrollIntoView({ block: 'nearest' });
    }
    function resetPreview() {
      for (const key of ['old', 'new']) $(key).removeAttribute('src');
    }
    function show(next) {
      phase = next;
      const active = share?.active, idle = phase === 'idle', review = phase === 'review';
      const loading = phase === 'loading', failed = phase === 'failed', retry = phase === 'retry';
      const withdraw = proposal?.withdraw;
      panel.dataset.active = String(Boolean(active));
      panel.dataset.editing = String(locked());
      $('status').textContent = loading ? 'Checking…' : failed ? 'Unavailable' : retry ? 'Unconfirmed' :
        phase === 'saving' ? 'Saving…' : active ? 'Shared · v' + share.version :
          share ? 'Private · copy withdrawn' : 'Private';
      $('details').hidden = loading || failed || retry || (locked() && !withdraw);
      $('details').textContent = active ? summary(share) + (item.archived ?
        '\nArchiving leaves this copy available in Family.' : share.sourceVersion !== item.version ?
          '\nFamily still uses the earlier version.' : '') :
        item.archived ? 'Restore the original before sharing a copy.' :
          'A separate copy lets Family use this picture. Changes here stay private until you share them.';
      $('actions').hidden = !idle || (item.archived && !active);
      $('edit').hidden = item.archived;
      $('edit').textContent = active ? 'Update Family copy' : 'Share with Family';
      $('withdraw').hidden = !active;
      $('fields').hidden = phase !== 'edit';
      $('review').hidden = !proposal || Boolean(withdraw);
      $('warning').hidden = !withdraw;
      $('controls').hidden = idle || loading;
      $('preview').hidden = phase !== 'edit';
      $('confirm').hidden = !proposal || retry;
      $('confirm').disabled = !review;
      $('confirm').textContent = withdraw ? 'Confirm withdrawal' : active ? 'Confirm update' : 'Confirm sharing';
      $('back').hidden = !proposal || Boolean(withdraw) || Boolean(pending);
      $('cancel').hidden = !locked() || Boolean(pending);
      $('retry').hidden = !failed && !retry;
      $('retry').textContent = retry ? 'Retry the same request' : 'Check Family access again';
      refresh();
    }
    async function select(visual) {
      controller?.abort();
      share = proposal = pending = null;
      item = visual;
      panel.hidden = !item;
      error(''); resetPreview();
      if (!item) { phase = 'idle'; return; }
      const read = new AbortController();
      controller = read;
      show('loading');
      try {
        const response = await fetchImpl(path(), { ...requestOptions, signal: read.signal });
        const data = await response.json();
        if (read.signal.aborted) return;
        if (!response.ok || !data?.ok || (data.share !== null && !valid(data.share))) throw new Error();
        share = data.share;
        show('idle');
      } catch {
        if (read.signal.aborted) return;
        show('failed');
        error('Family access could not be checked. The Workshop original is still available.');
      }
    }
    function edit() {
      if (phase !== 'idle' || item.archived) return;
      // Only the active Family copy can supply public defaults.
      const current = share?.active ? share : null;
      $('name').value = current?.name || '';
      $('aliases').value = current?.aliases.join(', ') || '';
      for (const use of Object.keys(roles)) $(use).checked = current?.uses.includes(use) || false;
      show('edit');
      $('name').focus();
    }
    function mat(value) {
      $('comparison').dataset.mat = value;
      for (const key of mats) $(key).setAttribute('aria-pressed', String(key === value));
    }
    async function loadImage(id, url, source) {
      const image = $(id);
      image.src = url;
      await image.decode();
      if (image.naturalWidth !== source.width || image.naturalHeight !== source.height) throw new Error();
    }
    async function preview() {
      if (phase !== 'edit') return;
      const name = $('name').value.trim();
      const aliases = $('aliases').value.split(',').map(alias => alias.trim()).filter(Boolean);
      const uses = Object.keys(roles).filter(use => $(use).checked);
      if (!name) { error('Choose a name to show in Family.'); $('name').focus(); return; }
      if (aliases.length > 8 || aliases.some(alias => alias.length > 64)) {
        error('Use up to eight aliases of 64 characters each.'); $('aliases').focus(); return;
      }
      if ([name, ...aliases].some(text => !/[\p{L}\p{N}]/u.test(text) || /[<>/\\\p{Cf}]/u.test(text))) {
        error('Use a letter or number in each name and alias. Leave out markup and paths.'); return;
      }
      if (!uses.length) { error('Choose at least one use for Family.'); $('sticker').focus(); return; }
      const candidate = { sourceVersion: item.version, name, aliases, uses };
      proposal = candidate;
      error(''); mat('grid');
      $('before').hidden = !share?.active;
      $('old-info').textContent = share?.active ? summary(share) : '';
      $('new-info').textContent = summary(candidate);
      $('example').textContent = 'Loading the Family preview…';
      show('preview');
      $('review').focus({ preventScroll: true });
      $('review').scrollIntoView({ block: 'nearest' });
      try {
        const images = [loadImage('new', path() + '/preview/' + item.version, item)];
        if (share?.active) images.push(loadImage('old', path() + '/current/' + share.version, share));
        await Promise.all(images);
        if (proposal !== candidate) return;
        $('example').textContent = uses.map(use => use === 'sticker' ? 'Try “Add ' + name + ' as a sticker”.' :
          'Try “Use ' + name + ' as the background”.').join(' ');
        show('review');
      } catch {
        if (proposal !== candidate) return;
        $('example').textContent = '';
        error('Preview unavailable. Check the file size and connection or select the latest version again.');
      }
    }
    function withdraw() {
      if (phase !== 'idle' || !share?.active) return;
      proposal = { withdraw: true };
      show('review');
      $('warning').focus({ preventScroll: true });
      $('warning').scrollIntoView({ block: 'nearest' });
    }
    function leave(back) {
      if (!locked() || pending) return;
      proposal = null;
      resetPreview(); error('');
      show(back ? 'edit' : 'idle');
      $(back ? 'name' : item.archived ? 'withdraw' : 'edit').focus();
    }
    async function send() {
      if (!pending || phase === 'saving') return;
      const request = pending;
      error('');
      show('saving');
      let response, data;
      try {
        response = await fetchImpl(request.url, { ...requestOptions, method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: request.body });
        data = await response.json();
      } catch { /* Keep the exact payload until the server confirms the write. */ }
      if (pending !== request) return;
      if (response?.status >= 400 && response.status < 500 && data?.ok === false) {
        pending = null;
        if ([404, 409].includes(response.status)) {
          onConflict();
          return;
        }
        leave(!proposal.withdraw);
        error(data.message || 'The Family change was refused. Check your selection.');
        return;
      }
      if (!response?.ok || !data?.ok || !valid(data.share) || data.share.version !== request.expectedVersion + 1 ||
          data.share.active !== !proposal.withdraw || (!proposal.withdraw && data.share.sourceVersion !== proposal.sourceVersion)) {
        show('retry');
        error('Change not confirmed. Keep this tab open and retry the same request.');
        return;
      }
      // A replay returns the original receipt. Read again in case another
      // operator changed the copy after that write.
      await select(item);
    }
    function confirm() {
      if (phase !== 'review' || !proposal || pending) return;
      const requestId = root.crypto?.randomUUID?.();
      if (!requestId) { error('Open the Workshop over HTTPS to change Family access.'); return; }
      const expectedVersion = share?.version || 0;
      pending = { expectedVersion, url: path(), body: JSON.stringify({ requestId, expectedVersion, ...proposal }) };
      return send();
    }
    for (const key of mats) listen($(key), 'click', () => mat(key));
    listen($('edit'), 'click', edit);
    listen($('preview'), 'click', preview);
    listen($('withdraw'), 'click', withdraw);
    listen($('confirm'), 'click', confirm);
    listen($('back'), 'click', () => leave(true));
    listen($('cancel'), 'click', () => leave(false));
    listen($('retry'), 'click', () => pending ? send() : select(item));
    return {
      select, locked,
      disable(value) {
        $('edit').disabled = $('withdraw').disabled = value;
        $('retry').disabled = value;
      },
      destroy() {
        controller?.abort();
        pending = proposal = null;
        resetPreview();
      }
    };
  }
  root.ImageVisualSharing = { init };
})(window);

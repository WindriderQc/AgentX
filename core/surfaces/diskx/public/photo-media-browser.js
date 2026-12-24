(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const node = (tag, value, style) => {
    const result = document.createElement(tag);
    if (value) result.textContent = value;
    if (style) result.className = style;
    return result;
  };
  const format = new Intl.NumberFormat('fr-CA');
  const panel = $('media-collection'), items = $('media-cards'), status = $('media-status'), viewer = $('media-viewer');
  const stateLabel = { analyzed:'Analysée dans AgentX', pending:'À analyser dans AgentX', 'identity-unconfirmed':'Empreinte à confirmer' };
  let page = 1, search = '', generation = 0, total = 0, limit = 36;

  function picture(url, name) {
    const img = node('img');
    img.src = url; img.alt = name; img.decoding = 'async'; img.loading = 'lazy';
    img.addEventListener('error', () => img.replaceWith(node('p','Aperçu indisponible','image-missing')));
    return img;
  }

  function tile(row) {
    const box = node('article', '', 'global-photo');
    const intro = node('div', '', 'photo-copy');
    if (row.thumbnail) box.append(picture(row.thumbnail, row.name));
    intro.append(node('h3',row.name),node('p',row.directory === '.' ? 'Images' : row.directory,'photo-meta'),
      node('p',stateLabel[row.state] || 'État inconnu','photo-meta'));
    if (row.description) {
      const details = node('details');
      details.append(node('summary','Description proposée'), node('p',row.description));
      intro.append(details);
    }
    if (row.preview || row.thumbnail) {
      const open = node('button','Voir la photo');
      open.type = 'button';
      open.addEventListener('click', () => {
        $('media-viewer-title').textContent = row.name;
        const img = picture(row.preview || row.thumbnail, row.name);
        img.loading = 'eager';
        $('media-viewer-body').replaceChildren(img);
        viewer.showModal();
      });
      intro.append(open);
    }
    box.append(intro);
    return box;
  }

  function navigation(locked) {
    $('media-previous').disabled = locked || page <= 1;
    $('media-next').disabled = locked || page * limit >= total;
    $('media-page').textContent = total ? 'Page '+format.format(page)+' de '+format.format(Math.ceil(total / limit)) : '';
    $('media-page-input').max = Math.max(1,Math.ceil(total / limit));
    $('media-page-input').value = page;
    $('media-page-input').disabled = locked || total <= limit;
  }

  async function load() {
    const current = ++generation;
    navigation(true); items.replaceChildren(); items.setAttribute('aria-busy','true');
    status.textContent = 'Consultation de l’index Media…';
    try {
      const response = await fetch('/api/phone-media/processing', { method:'POST', cache:'no-store', redirect:'error',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({op:'mediaBrowse',page,search}) });
      const envelope = await response.json(), data = envelope.data;
      if (current !== generation) return;
      if (!response.ok || !envelope.ok || data?.state !== 'indexed') throw Error();
      total = data.total; limit = data.limit;
      if (page > Math.max(1,Math.ceil(total / limit))) {
        page = Math.max(1,Math.ceil(total / limit));
        return load();
      }
      status.textContent = total ? format.format(total)+' fichiers indexés'+(search ? ' pour cette recherche' : '')+
        ' (copies et exclusions comprises). '+format.format(data.results.length)+' affichés sur cette page.'
        : 'Aucun fichier indexé ne correspond.';
      items.replaceChildren(...data.results.map(tile));
      navigation(false);
    } catch {
      if (current !== generation) return;
      status.textContent = 'L’index Media est indisponible. Tu peux réessayer sans lancer d’analyse.';
      total = 0; navigation(true);
    } finally {
      if (current === generation) items.setAttribute('aria-busy','false');
    }
  }

  function switchView() {
    const media = location.hash === '#media';
    const previous = document.body.classList.contains('media-view');
    document.body.classList.toggle('media-view',media);
    panel.hidden = !media;
    $('collection').hidden = media;
    $(media ? 'mode-media' : 'mode-imports').setAttribute('aria-current','true');
    $(media ? 'mode-imports' : 'mode-media').removeAttribute('aria-current');
    if (media && !previous) { $('media-title').focus({preventScroll:true}); void load(); }
    else if (!media && previous) { generation++; items.replaceChildren(); if (viewer.open) viewer.close(); }
  }

  $('media-search').addEventListener('submit', event => {
    event.preventDefault(); search = $('media-query').value.trim(); page = 1; void load();
  });
  $('media-refresh').addEventListener('click', () => void load());
  $('media-previous').addEventListener('click', () => { if (page > 1) { page--; void load(); } });
  $('media-next').addEventListener('click', () => { if (page * limit < total) { page++; void load(); } });
  $('media-jump').addEventListener('submit', event => {
    event.preventDefault();
    page = Math.min(Math.max(1,Math.trunc(Number($('media-page-input').value)) || 1),Math.max(1,Math.ceil(total / limit)));
    void load();
  });
  $('media-viewer-close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('close', () => $('media-viewer-body').replaceChildren());
  window.addEventListener('hashchange',switchView);
  switchView();
})();

(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const scopes = byId('playgroundSettingsScope'), drawer = byId('configDrawer');
  const directory = byId('playgroundSettingsDirectory'), editor = byId('playgroundSettingsEditor');
  const search = byId('playgroundSettingsSearch'), back = byId('playgroundServiceBack');
  const frame = byId('playgroundServiceFrame');
  let opener = null;

  function closeEditor(restoreFocus) {
    if (editor.hidden) return;
    frame.replaceChildren();
    drawer.classList.remove('pg-settings-editing');
    editor.hidden = true;
    directory.hidden = false;
    if (restoreFocus) opener?.focus();
    opener = null;
  }
  for (const button of scopes.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      closeEditor(false);
      for (const choice of scopes.querySelectorAll('button')) {
        const active = button === choice;
        byId(choice.getAttribute('aria-controls')).hidden = !active;
        choice.setAttribute('aria-pressed', String(active));
      }
    });
  }

  const fold = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  search.addEventListener('input', () => {
    const words = fold(search.value).trim().split(/\s+/);
    let any = false;
    for (const group of directory.querySelectorAll('[data-settings-group]')) {
      let matchedGroup = false;
      const heading = group.querySelector('h3').textContent;
      for (const row of group.querySelectorAll('li')) {
        const link = row.querySelector('[data-settings-destination]');
        const terms = fold([heading, link.dataset.settingsDestination, link.textContent, link.pathname].join(' '));
        row.hidden = !words.every(word => terms.includes(word));
        if (!row.hidden) matchedGroup = true;
      }
      group.hidden = !matchedGroup;
      if (matchedGroup) any = true;
    }
    byId('playgroundSettingsEmpty').hidden = any;
  });

  directory.addEventListener('click', event => {
    const link = event.target.closest('a[data-settings-embed]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    opener = link;
    directory.hidden = true;
    editor.hidden = false;
    drawer.classList.add('pg-settings-editing');
    const title = link.querySelector('span').textContent;
    byId('playgroundServiceTitle').textContent = title;
    byId('playgroundServiceTab').href = link.href;
    const iframe = document.createElement('iframe');
    iframe.title = title;
    iframe.tabIndex = 0;
    iframe.allow = "microphone 'none'; camera 'none'";
    url.searchParams.set('view', 'screen');
    iframe.src = url.href;
    frame.replaceChildren(iframe);
    back.focus();
  });
  back.addEventListener('click', () => closeEditor(true));
  new MutationObserver(() => {
    if (drawer.getAttribute('aria-hidden') === 'true') closeEditor(false);
  }).observe(drawer, { attributes: true, attributeFilter: ['aria-hidden'] });
})();

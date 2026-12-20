'use strict';

// Reader identities are per turn. They never enter the session picker or its voice preferences.
(function expose(root) {
  function create({ status, avatar, readers = [], baseVisual }) {
    const profiles = new Map(readers.map(reader => [reader.id, reader]));
    const badges = [];
    let current = null, waiting = false;
    function badge(host, method) {
      if (!host) return;
      const node = host.ownerDocument.createElement('div');
      node.className = 'reader-presence';
      node.hidden = true;
      node.setAttribute('role', 'status');
      node.innerHTML = '<svg viewBox="0 0 40 40" width="36" height="36" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
        + '<path d="M20 11V21M8 28V21H32V28"/><circle cx="20" cy="8" r="4"/><circle cx="8" cy="32" r="4"/><circle cx="32" cy="32" r="4"/></svg>'
        + '<span><strong></strong><small></small></span>';
      host[method](node);
      badges.push(node);
    }
    badge(status, 'after');
    badge(avatar?.sceneBar, 'prepend');
    function render(title, detail, network) {
      for (const node of badges) {
        node.hidden = !title;
        node.dataset.mode = waiting ? 'consult' : 'direct';
        node.querySelector('svg').style.display = network ? '' : 'none';
        node.querySelector('strong').textContent = title || '';
        node.querySelector('small').textContent = detail || '';
      }
    }
    function clear() {
      if (current) avatar?.setVisual(baseVisual());
      current = null; waiting = false;
      render();
    }
    function handle(event, language, onReaction) {
      if (event.type === 'speaker' && event.presentation?.id && event.presentation.id === event.speaker?.agentId) {
        current = event.presentation;
        profiles.set(current.id, current);
        waiting = false;
        render(current.name, current.alias || (language === 'en' ? 'Direct' : 'En direct'), current.network);
        avatar?.setVisual(visual());
      } else if (!current && !waiting && event.type === 'status' && event.phase === 'consultation_requested' && event.name) {
        waiting = true;
        const line = language === 'en' ? 'I’ll ask ' + event.name + '.' : 'Je vais consulter ' + event.name + '.';
        render('Nestor', line);
        // The existing cancellable holding channel yields to the first answer or interruption.
        onReaction?.(line);
      } else if (waiting && ['delta', 'done', 'error'].includes(event.type)) clear();
    }
    const visual = () => current ? { color: current.network ? '#60b5ff' : '#a89bff', style: 'initials' } : null;
    return { handle, clear, visual, profile: id => profiles.get(id) };
  }
  root.ReaderPresence = { create };
  if (typeof module === 'object' && module.exports) module.exports = { create };
})(typeof window === 'undefined' ? globalThis : window);

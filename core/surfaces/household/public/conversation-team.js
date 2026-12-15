'use strict';

// The team bar of the personal space: one card per team member (a native agent
// with its own default personality, so choosing the card also chooses its
// voice), the member the conversation is with, and why settings are locked.
(function exposeConversationTeam(root, factory) {
  const voiceCapture = typeof module === 'object' && module.exports
    ? require('../../../public/js/voice/voice-capture') : root.AgentXVoiceCapture;
  const api = factory(voiceCapture);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ConversationTeam = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, ({ addressedText, controlWords }) => {
  // A personality label reads "Nestor · Majordome": the card shows the first part.
  const shortName = (label) => String(label || '').split(' · ')[0].trim();

  // Members are the personalities that declare an agent available in this space.
  function members(personas = [], agents = []) {
    const known = new Map(agents.map((agent) => [agent.id, agent]));
    return personas.filter((persona) => persona.agentId && known.has(persona.agentId)).map((persona) => {
      const agent = known.get(persona.agentId);
      return { agentId: agent.id, personaId: persona.id,
        name: agent.id === 'main' ? shortName(persona.name) || agent.name : agent.name || shortName(persona.name) };
    });
  }

  // The personalities a conversation with this agent may use: the member's own, the styles
  // declared for it, and the personalities that belong to no member. A general prompt of
  // the library (no kind) is not a personality and is not offered.
  function stylesFor(personas = [], agentId) {
    return personas.filter((persona) => persona.agentId === agentId || persona.styleOf === agentId
      || (!persona.agentId && !persona.styleOf && persona.kind === 'personality'));
  }

  function memberName(list, agents, agentId) {
    const name = list.find((member) => member.agentId === agentId)?.name;
    if (name) return name;
    if (agentId === 'main' || agentId === 'family') return 'Nestor';
    return agents.find((agent) => agent.id === agentId)?.name || agentId || 'Nestor';
  }

  // Why the pickers do nothing while a conversation exists.
  function lockNotice({ locked, busy, name }) {
    if (busy) return 'Settings are locked while Nestor is working.';
    if (!locked) return '';
    return `Conversation in progress with ${name}. The agent, personality and voice stay fixed: use “New conversation” to change them.`;
  }

  function render(nav, { list, activeAgentId, locked, esc }) {
    nav.hidden = list.length < 2;
    nav.innerHTML = '<span class="team-label">Talk with</span>' + list.map((member) => {
      const active = member.agentId === activeAgentId;
      return `<button type="button" class="team-card${active ? ' active' : ''}" data-agent="${esc(member.agentId)}" data-persona="${esc(member.personaId)}" aria-pressed="${active}"${locked && !active ? ' disabled' : ''}>${esc(member.name)}</button>`;
    }).join('');
  }

  function renderSelection({ el, list, agents, activeAgentId, backend, busy, session, localOnly, esc }) {
    const nav = el('conversationTeam'), lock = el('conversationLocked'), newButton = el('conversationLockedNew');
    let notice;
    if (localOnly) {
      nav.hidden = true;
      notice = backend === 'agentx' ? 'Cette conversation utilise le moteur local AgentX / Ollama.'
        : 'Ce fil utilise un moteur natif. Ouvrez un nouveau fil avec AgentX / Ollama pour continuer localement.';
    } else if (backend === 'hermes') {
      nav.hidden = true;
      notice = session ? 'Hermes · start a new conversation to change engines.' : '';
    } else {
      render(nav, { list, activeAgentId, locked: Boolean(session) || busy, esc });
      notice = lockNotice({ locked: Boolean(session), busy: busy && !session, name: memberName(list, agents, activeAgentId) });
    }
    el('conversationLockedText').textContent = notice;
    lock.hidden = !notice;
    newButton.hidden = !session || (localOnly && backend === 'agentx');
    return notice;
  }

  function currentSelection({ session, engine, nativeAgentId, personaId, state }) {
    const backend = session?.backend || engine;
    return { session, backend, agentId: session?.agentId || (backend === 'openclaw' ? nativeAgentId : 'main'),
      personaId: session?.persona?.id || personaId, microphoneOn: state === 'listening' };
  }

  function spokenHandoff(text, list, agentId) {
    const phrase = controlWords(text);
    if (!phrase || phrase.length > 120) return null;
    const wakeRemainder = addressedText(String(text));
    const request = wakeRemainder === null ? /^nestor passe moi (.+)$/.exec(phrase)
      : /^passe moi (.+)$/.exec(controlWords(wakeRemainder));
    const farewell = /^bonne nuit (.+)$/.exec(phrase);
    const name = agentId === 'main' ? request?.[1] : farewell?.[1];
    if (!name) return null;
    const compact = value => controlWords(value || '').replace(/ /g, '');
    const requested = compact(name);
    const matches = list.filter(member => [member.name, member.agentId].some(value => compact(value) === requested));
    if (matches.length !== 1 || matches[0].agentId === 'main') return null;
    if (agentId === 'main') return matches[0];
    return matches[0].agentId === agentId ? list.find(member => member.agentId === 'main') || null : null;
  }

  function mountSwitcher({ hosts, list, current, maySwitch, openMember, onError, signal }) {
    const entries = list.filter((member, index) => list.findIndex(row => row.agentId === member.agentId) === index);
    if (!entries.some(member => member.agentId === 'main') || entries.length < 2) return null;
    const doc = hosts[0]?.ownerDocument;
    if (!doc) return null;
    let nestor = null, switching = false;
    const controls = hosts.filter(Boolean).map(host => {
      const details = doc.createElement('details'), label = doc.createElement('summary'), menu = doc.createElement('div');
      details.className = 'conversation-agent-switch';
      menu.className = 'conversation-agent-options';
      details.append(label, menu);
      const options = entries.map(member => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = member.name;
        button.addEventListener('click', () => choose(member, { button, label }));
        menu.append(button);
        return { member, button };
      });
      label.addEventListener('click', update);
      details.addEventListener('toggle', () => {
        if (details.open) {
          for (const control of controls) if (control.details !== details) control.details.open = false;
          update();
        }
      });
      details.addEventListener('keydown', event => {
        if (event.key === 'Escape' && details.open) { details.open = false; label.focus(); event.stopPropagation(); }
      });
      host.append(details);
      return { details, label, options };
    });
    function update() {
      const { agentId } = current(), active = entries.find(member => member.agentId === agentId);
      const available = !switching && maySwitch();
      for (const { label, options } of controls) {
        label.textContent = active ? `Agent · ${active.name}` : 'Agent';
        for (const { member, button } of options) button.disabled = !available || member.agentId === agentId;
      }
    }
    async function choose(member, { button, label, spoken = false } = {}) {
      const source = current();
      if (switching || !maySwitch() || member.agentId === source.agentId) return;
      if (source.agentId === 'main') nestor = source;
      switching = true;
      for (const { details } of controls) details.open = false;
      label?.focus();
      update();
      try { await openMember(member, { nestor, microphoneOn: source.microphoneOn, button, spoken }); }
      catch (error) { onError(error); }
      finally { switching = false; update(); }
    }
    doc.addEventListener('click', event => {
      for (const { details } of controls) if (!details.contains(event.target)) details.open = false;
    }, { signal });
    update();
    function localControl(text) {
      const target = spokenHandoff(text, entries, current().agentId);
      if (!target) return null;
      if (switching || !maySwitch(true)) return { addressed: true, status: 'Le passage vocal est indisponible pour le moment.' };
      return { addressed: true, afterListening: () => choose(target, { spoken: true }) };
    }
    return { update, localControl };
  }

  return Object.freeze({ members, stylesFor, memberName, lockNotice, render, renderSelection, currentSelection, spokenHandoff, mountSwitcher });
}));

import { selectedTurn } from './chat-selection.js';
/**
 * Chat history — loadHistoryList, loadConversation, search/filters
 */
import { sanitizeHTML } from './chat-messaging.js';
export { initHistorySearch } from './chat-history-search.js';

export function renderHistoryState(elements, state, title, detail = '') {
  const container = elements?.historyList;
  if (!container) return;
  container.innerHTML = '';

  const panel = document.createElement('div');
  panel.className = 'history-list-state';
  panel.dataset.state = state;
  panel.setAttribute('role', state === 'error' ? 'alert' : 'status');

  const heading = document.createElement('strong');
  heading.textContent = title;
  panel.appendChild(heading);

  if (detail) {
    const description = document.createElement('span');
    description.textContent = detail;
    panel.appendChild(description);
  }

  container.appendChild(panel);
}

export async function loadHistoryList(elements, state) {
  // While a search or filter is active, refreshes keep showing its results.
  if (state.historySearch?.active()) return state.historySearch.run();
  renderHistoryState(elements, 'loading', 'Loading conversation history…');
  try {
    const res = await fetch('/api/history');
    if (!res.ok) throw new Error(`History request failed: ${res.status}`);
    const { data } = await res.json();
    if (Array.isArray(data) && state.hermesProfiles?.length) {
      try {
        const native = await fetch('/api/playground/hermes/sessions', { cache: 'no-store' });
        if (native.ok) {
          const { sessions } = await native.json();
          for (const item of sessions) data.push({ id: item.conversationId, profileId: item.profileId, title: 'Hermes · ' + item.name, date: item.date });
          data.sort((a, b) => new Date(b.date) - new Date(a.date));
        }
      } catch { /* Public history stays available when the private source is offline. */ }
    }
    elements.historyList.innerHTML = '';
    if (!Array.isArray(data)) throw new Error('History response was invalid');
    if (data.length === 0) {
      renderHistoryState(
        elements,
        'empty',
        'No conversations yet',
        'Start a chat and it will appear here.'
      );
      return [];
    }

    renderHistoryItems(elements, state, data);
    return data;
  } catch (err) {
    console.error('Failed to load history', err);
    renderHistoryState(
      elements,
      'error',
      'Conversation history unavailable',
      'Your current chat still works. Try reopening History in a moment.'
    );
    return [];
  }
}

// Renders one row per conversation: { id, title, date, qualityScore? }.
export function renderHistoryItems(elements, state, data) {
  elements.historyList.innerHTML = '';
  data.forEach(item => {
    const div = document.createElement('div');
    div.className = 'history-item';
    if (state.conversationId === item.id || state.hermesThread?.id === item.id) div.classList.add('active');
    if (item.profileId) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'title history-open-btn';
      button.textContent = item.title + ' · ' + new Date(item.date).toLocaleString();
      button.onclick = () => openHermesHistory(item, elements, state);
      div.appendChild(button);
      elements.historyList.appendChild(div);
      return;
    }

    let scoreBadge = '';
    if (item.qualityScore != null) {
      const color = item.qualityScore >= 80 ? '#22c55e' : item.qualityScore >= 60 ? '#eab308' : item.qualityScore >= 40 ? '#f59e0b' : '#ef4444';
      scoreBadge = `<span class="quality-badge" style="background:${color};color:#000;padding:1px 5px;border-radius:3px;font-size:0.65rem;font-weight:700;margin-left:6px;" title="Quality: ${item.qualityScore}/100">${item.qualityScore}</span>`;
    }

    div.innerHTML = `
      <div class="history-item-header">
        <button type="button" class="title history-open-btn" aria-current="${state.conversationId === item.id ? 'true' : 'false'}">${sanitizeHTML(item.title)}${scoreBadge}</button>
        <div class="history-item-actions">
          <button type="button" class="history-menu-btn ghost" title="More actions" aria-label="More actions" aria-haspopup="menu" data-id="${item.id}" style="padding:2px 6px;font-size:0.7rem;flex-shrink:0;">
            <i class="fas fa-ellipsis-v" aria-hidden="true"></i>
          </button>
        </div>
      </div>
      <div class="date">${new Date(item.date).toLocaleString()}</div>
    `;

    // Click to load conversation
    div.querySelector('.title').parentElement.addEventListener('click', (e) => {
      if (!e.target.closest('.history-menu-btn')) {
        state._helpers.loadConversation(item.id);
      }
    });

    // Context menu button
    div.querySelector('.history-menu-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      showHistoryContextMenu(e.currentTarget, item, state, elements);
    });

    elements.historyList.appendChild(div);
  });
}

async function openHermesHistory(item, elements, state) {
  const helpers = state._helpers;
  detachActiveReply(state, elements, { keepDraft: true });
  const epoch = state.viewEpoch;
  try {
    const response = await fetch('/api/playground/hermes/sessions/' + encodeURIComponent(item.profileId) + '/' + encodeURIComponent(item.id), { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const { turns } = await response.json();
    if (state.viewEpoch !== epoch) return;
    state.history = [];
    state.conversationId = null;
    state.hermesThread = { id: item.id, profileId: item.profileId };
    const model = 'hermes:agent:' + item.profileId;
    state.threadSelection = { mode: 'manual', host: 'hermes', model, native: model, persona: '', version: '' };
    state.stats = { messages: 0, replies: 0 };
    elements.chatWindow.replaceChildren();
    for (const turn of turns) {
      helpers.appendMessage({ role: 'user', id: turn.turnId, content: turn.text });
      helpers.appendMessage({ role: 'assistant', content: turn.outcome === 'completed' ? turn.reply : 'Turn ended without a confirmed reply.', routingInfo: { model: turn.model } });
    }
    const destination = document.getElementById('benchRoute');
    if (destination && destination.value !== model) {
      destination.value = model;
      destination.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } catch { if (state.viewEpoch === epoch) helpers.setFeedback('Private conversation unavailable.', 'error'); }
}

function showHistoryContextMenu(btn, item, state, elements) {
  // Remove any existing context menu
  const existing = document.querySelector('.history-context-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.className = 'history-context-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <button type="button" role="menuitem" class="ctx-menu-item" data-action="rename"><i class="fas fa-pen" aria-hidden="true"></i> Rename</button>
    <button type="button" role="menuitem" class="ctx-menu-item" data-action="export"><i class="fas fa-download" aria-hidden="true"></i> Export</button>
    <button type="button" role="menuitem" class="ctx-menu-item ctx-menu-danger" data-action="delete"><i class="fas fa-trash" aria-hidden="true"></i> Delete</button>
  `;

  // Position near the button, kept inside the viewport.
  const rect = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.left = `${Math.max(8, rect.left - 100)}px`;
  menu.style.zIndex = '9999';

  document.body.appendChild(menu);
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('[role="menuitem"]')?.focus();

  const dismiss = (restoreFocus) => {
    menu.remove();
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', closeMenu);
    document.removeEventListener('keydown', closeMenu);
    if (restoreFocus) btn.focus();
  };
  // Close on outside click or Escape; Escape returns focus to the button.
  const closeMenu = (e) => {
    if (e.type === 'keydown' ? e.key !== 'Escape' : menu.contains(e.target)) return;
    dismiss(e.type === 'keydown');
  };
  setTimeout(() => document.addEventListener('click', closeMenu), 0);
  document.addEventListener('keydown', closeMenu);

  // Actions
  menu.addEventListener('click', async (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    dismiss(false);

    if (action === 'rename') {
      const newTitle = prompt('Rename conversation:', item.title);
      if (newTitle && newTitle.trim()) {
        try {
          const response = await fetch(`/api/history/${item.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: newTitle.trim() }),
            credentials: 'include'
          });
          if (!response.ok) throw new Error(`Rename request failed: ${response.status}`);
          state._helpers.loadHistoryList();
          if (typeof Toast !== 'undefined') Toast.success('Conversation renamed');
        } catch (err) {
          console.error('Rename failed:', err);
          if (typeof Toast !== 'undefined') Toast.error('Could not rename conversation. Please try again.');
        }
      }
    } else if (action === 'export') {
      try {
        const res = await fetch(`/api/history/${item.id}`);
        const responseData = await res.json();
        const conv = responseData.data || responseData;
        if (conv && conv.messages) {
          let md = `# ${conv.title || 'Conversation'}\n\n`;
          md += `Model: ${conv.model || 'unknown'}\nDate: ${new Date(conv.createdAt).toLocaleString()}\n\n---\n\n`;
          conv.messages.forEach(m => {
            md += `**${m.role === 'user' ? 'You' : 'AgentX'}:**\n${m.content}\n\n`;
          });
          const blob = new Blob([md], { type: 'text/markdown' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `${(conv.title || 'conversation').replace(/[^a-z0-9]/gi, '_')}.md`;
          a.click();
          URL.revokeObjectURL(a.href);
          if (typeof Toast !== 'undefined') Toast.success('Conversation exported');
        }
      } catch (err) {
        console.error('Export failed:', err);
      }
    } else if (action === 'delete') {
      if (confirm('Delete this conversation? This cannot be undone.')) {
        try {
          const response = await fetch(`/api/history/${item.id}`, { method: 'DELETE', credentials: 'include' });
          if (!response.ok) throw new Error(`Delete request failed: ${response.status}`);
          if (state.conversationId === item.id) {
            state.conversationId = null;
            state._helpers.clearChat();
          }
          state._helpers.loadHistoryList();
          if (typeof Toast !== 'undefined') Toast.success('Conversation deleted');
        } catch (err) {
          console.error('Delete failed:', err);
          if (typeof Toast !== 'undefined') Toast.error('Could not delete conversation. Please try again.');
        }
      }
    }
  });
}

/**
 * A reply still streaming belongs to the conversation it was sent in. When
 * the view switches (new chat, another conversation) it is detached: the
 * request keeps running so the server still saves it, but it no longer
 * writes into the new view or holds the Send button as Stop.
 */
export function detachActiveReply(state, elements, { keepDraft = false } = {}) {
  if (state.hermesThread) state.streamAbortController?.abort();
  state.viewEpoch = (state.viewEpoch || 0) + 1;
  state.screenCapture?.reset({ keepDraft });
  state.preparingAttachments = null;
  if (!state.streamAbortController && !state.sending) return;
  state.streamAbortController = null;
  state.streamStopRequestedController = null;
  state.sending = false;
  elements.sendBtn.disabled = false;
  elements.sendBtn.textContent = 'Send';
}

export async function loadConversation(id, state, elements, helpers, preserveModelSelection = false) {
  const entering = id !== state.conversationId || !preserveModelSelection;
  if (id !== state.conversationId) detachActiveReply(state, elements);
  const epoch = state.viewEpoch;
  try {
    const res = await fetch(`/api/history/${id}`);
    if (!res.ok) {
      if (res.status === 404) {
        console.warn(`Conversation ${id} not found.`);
        // The active conversation vanished (archived or deleted): say so and
        // keep its id, so the next send is refused instead of silently forking.
        if (id === state.conversationId) {
          helpers.setFeedback?.('This conversation is archived or no longer exists. Start a new chat to continue.', 'error');
        }
        return false;
      }
      throw new Error(`Failed to load conversation: ${res.status}`);
    }
    const responseData = await res.json();
    if (state.viewEpoch !== epoch) return false;
    const data = responseData.data || responseData;
    if (!data || !data._id) throw new Error('Invalid conversation data received');

    state.hermesThread = null;
    state.conversationId = data._id;
    state.history = [];
    elements.chatWindow.innerHTML = '';
    state.stats.messages = 0;
    state.stats.replies = 0;

    helpers.updateConversationStats(data);

    // Highlight active history item
    document.querySelectorAll('.history-item').forEach(el => el.classList.remove('active'));
    const activeItem = document.querySelector(`.history-item [data-id="${id}"]`)?.closest('.history-item');
    if (activeItem) activeItem.classList.add('active');

    if (!Array.isArray(data.messages)) return false;
    data.messages.forEach(msg => {
      helpers.appendMessage({
        role: msg.role,
        content: msg.content,
        answerBlocks: msg.answerBlocks,
        attachments: msg.attachments,
        createdAt: msg.createdAt,
        id: msg._id,
        feedback: msg.feedback,
        stats: msg.stats,
        cost: msg.cost,
        metadata: msg.metadata || null,
        retryUserMessageId: msg.metadata?.retryable === true ? msg.metadata?.sourceUserMessageId || null : null,
        sourceUserMessageId: msg.metadata?.sourceUserMessageId || null,
        routingInfo: msg.metadata?.routingInfo || msg.stats?.meta?.routingInfo || null,
        ragSources: msg.ragSources,
        webSearchResults: msg.metadata?.webSearchResults || null
      }, { persist: true, count: true });
    });

    if (!preserveModelSelection && data.model) {
      const modelExists = Array.from(elements.modelSelect.options).some(opt => opt.value === data.model && !opt.disabled);
      if (modelExists) elements.modelSelect.value = data.model;
    }

    if (entering || !state.threadSelection) {
      const current = selectedTurn(elements);
      const last = [...data.messages].reverse().find(turn => turn.role === 'assistant');
      const model = last?.metadata?.model || data.model || '';
      const native = model.startsWith('openclaw:agent:') ? model : '';
      state.threadSelection = { ...current, native,
        model: native || (current.mode === 'manual' ? model : ''),
        persona: native ? '' : data.promptName === 'None' ? '__playground_none__' : data.promptName || current.persona };
    }
    return true;
  } catch (err) {
    console.error('Failed to load conversation', err);
    return false;
  }
}

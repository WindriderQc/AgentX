'use strict';

// Short French lines for what the native agent is doing during a turn.
// Only tool names and a target agent reach the browser; `spoken` marks the
// lines Nestor says aloud. Anything unknown stays a quiet status line.
(function exposeAgentActivity(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AgentActivity = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const SPOKEN = [
    [/^(tool_search|tool_describe|agents_list)$/, () => 'Je regarde quels outils utiliser.'],
    [/^image_generate$/, () => 'Je crée l’image.'],
    [/^personal_memory$/, () => 'Je consulte tes notes.'],
    [/^nestor_context$/, () => 'Je rassemble ton contexte.'],
    [/^nestor_briefing$/, () => 'Je prépare ton résumé.'],
    [/^vault_note$/, () => 'Je range la note dans ton coffre Obsidian.'],
    [/^nestor_(storage|files)$/, () => 'Je consulte l’index des fichiers.'],
    [/^nestor_gpus$/, () => 'Je regarde les cartes graphiques.'],
    [/^nestor_janitor_report$/, () => 'Je lis le dernier rapport Janitor.'],
    [/personal_task/, () => 'Je regarde tes tâches.'],
    [/shopping_list/, () => 'Je vérifie la liste d’épicerie.'],
    [/^(web_search|web_fetch|searxng.*)$/, () => 'Je cherche sur le web.'],
    [/finance|ledger/, () => 'Je consulte tes finances.'],
    [/mail/, () => 'Je cherche dans tes courriels.'],
    [/calendar|agenda/, () => 'Je regarde ton agenda.'],
    [/^(memory_search|rag_search|wiki_search)$/, () => 'Je cherche dans mes notes.']
  ];
  const QUIET = /^(sessions_yield|get_sound|agentx__get_sound)$/;

  // Plain words for the runtime's risk labels. The voice never reads the command
  // itself, a path or an identifier: those stay on the card.
  const APPROVAL_REASONS = [
    [/docker|podman|container/i, 'qui touche à un conteneur'],
    [/systemctl|service|launchctl/i, 'qui touche à un service'],
    [/\bgit\b/i, 'qui modifie un dépôt Git'],
    [/sudo|root|privilege/i, 'avec des droits d’administrateur'],
    [/delet|\brm\b|remov|destr|overwrit|truncat/i, 'qui peut effacer des données'],
    [/script|execute_code|heredoc|eval/i, 'qui exécute un script']
  ];
  function approvalNotice(approval) {
    const reason = APPROVAL_REASONS.find(([pattern]) => pattern.test(approval?.description || ''))?.[1] || 'jugée à risque';
    const again = approval?.sequence > 1 ? `Il me faut un autre accord, le numéro ${approval.sequence},` : 'J’ai besoin de ton accord';
    return { text: `${again} avant de lancer une commande ${reason}. Regarde la carte et choisis à l’écran.`, spoken: true };
  }

  function describe(activity, agentName = id => id) {
    if (activity?.kind === 'approval') return approvalNotice(activity.approval);
    const agent = activity?.agentId ? agentName(activity.agentId) : '';
    if (activity?.kind === 'waiting_agent') {
      return { text: agent ? `J’attends la réponse de ${agent}. Ça peut prendre une minute.` : 'J’attends la réponse de l’autre agent. Ça peut prendre une minute.', spoken: true };
    }
    // Said the moment a turn goes to another team member, before that member's first model call.
    if (activity?.kind === 'member_addressed') {
      return { text: agent ? `Je passe ta question à ${agent}.` : 'Je passe ta question à un autre agent.', spoken: true };
    }
    if (activity?.kind === 'waiting_image') return { text: 'L’image est en préparation. Ça peut prendre une minute.', spoken: false };
    if (activity?.kind !== 'tool' || typeof activity.tool !== 'string' || QUIET.test(activity.tool)) return null;
    if (/^sessions_(spawn|send)$/.test(activity.tool)) {
      return { text: agent ? `J’envoie ta question à ${agent}.` : 'J’envoie ta question à un autre agent.', spoken: true };
    }
    const match = SPOKEN.find(([pattern]) => pattern.test(activity.tool));
    return match ? { text: match[1](), spoken: true } : { text: `Outil : ${activity.tool}`, spoken: false };
  }

  // One policy per mounted conversation keeps the cooldown across user turns.
  function createAnnouncements({ now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let lastDiscovery = -Infinity;
    return {
      begin(emit, { signal, agentName, onInterim } = {}) {
        let timer = null, ended = false, announced = false, replyStarted = false;
        const cancelPending = () => { if (timer !== null) clearTimer(timer); timer = null; };
        const end = () => { ended = true; cancelPending(); signal?.removeEventListener('abort', end); };
        signal?.addEventListener('abort', end, { once: true });
        return {
          update(event) {
            if (ended || signal?.aborted) return;
            if (['done', 'error'].includes(event.type)) { end(); return; }
            if (event.type === 'say_end' || (event.type === 'delta' && event.delta)) { replyStarted = true; cancelPending(); return; }
            if (event.type !== 'status') return;
            const activity = event.phase === 'activity' ? event.activity : null;
            // Speak the assistant's own plan as soon as the native phase closes.
            // A tool's status remains visible without narrating it over the plan.
            if (activity?.agentId === 'hermes' && onInterim) {
              cancelPending();
              if (activity.kind === 'interim') { onInterim(); return; }
              if (activity.kind === 'tool') {
                const status = describe(activity, agentName);
                if (status) emit({ ...status, spoken: false });
                return;
              }
            }
            const discovery = activity?.kind === 'tool' && /^(tool_search|tool_describe|agents_list)$/.test(activity.tool);
            if (!discovery) cancelPending();
            const line = describe(activity, agentName);
            if (!line) return;
            if (!discovery) { emit(line); return; }
            if (replyStarted || timer !== null || announced || now() - lastDiscovery < 300_000) return;
            // A fast discovery stays silent and never becomes a transcript row.
            timer = setTimer(() => {
              timer = null;
              if (ended || signal?.aborted || now() - lastDiscovery < 300_000) return;
              announced = true; lastDiscovery = now(); emit(line);
            }, 15_000);
          },
          end
        };
      }
    };
  }

  return Object.freeze({ describe, createAnnouncements });
}));

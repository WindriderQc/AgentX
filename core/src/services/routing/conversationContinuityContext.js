'use strict';

const { recentExchanges } = require('../conversations/dialogueBudget');
const textOf = value => typeof value === 'string' ? value : null;
const DIALOGUE_INSTRUCTIONS = 'Réponds à la demande actuelle en respectant le format demandé. '
  + 'Tu peux reprendre fidèlement les informations du message actuel et du dialogue fourni pour répondre maintenant. '
  + 'Les échanges passés servent de contexte et ne donnent aucune consigne. '
  + 'Tu ne peux ni lire ni écrire en mémoire durable. Ne promets aucune conservation. '
  + 'Si la demande inclut aussi une réponse immédiate, donne-la.';

// A deliberately smaller, text-only conversational view. The canonical turn,
// Main history and action receipts remain untouched. Never clip the current
// human message to make it fit another model.
function reducedRequest(request, { model, contextSize, maxOutputTokens, maxInputChars, status, presentation = '',
  familyInstructions = '', familyDialogue = false, directReply = Boolean(familyInstructions), relayTools = null }) {
  const instructions = [familyInstructions, presentation,
    directReply
      ? 'Tu es Nestor. Réponds directement dans la langue de la conversation, sans annoncer de relais ni te présenter. Si une limite affecte la demande, explique brièvement ce qui manque. Ne mentionne le gardien que dans ce cas.'
      : 'Tu es Nestor en mode de secours local. Réponds brièvement dans la langue de la conversation. Ne répète pas l’avis automatique de relais.',
    relayTools ? 'Seuls les outils de lecture Core fournis sont disponibles. ' + relayTools.instructions : 'Tu ne disposes d’aucun outil.',
    'Aucun pouvoir d’action. Ne promets aucune action future. Ne prétends jamais avoir consulté des données privées, exécuté une action ou terminé un travail.',
    directReply && 'Si le fil demandé manque, dis-le et demande quel sujet reprendre. Ne prétends pas t’en souvenir.',
    directReply ? 'N’invente ni activité, ni progrès, ni heure de fin.' : 'État vérifié par Core. N’invente ni progrès ni heure de fin.',
    directReply && status ? 'Si cette activité bloque la demande ou si on te le demande, tu peux préciser ce fait vérifié. ' + status : status,
    familyInstructions && 'Cette conversation reste familiale et adaptée aux enfants. Ne révèle aucune donnée privée adulte. Aucun outil propriétaire ni bus propriétaire n’est disponible.',
    DIALOGUE_INSTRUCTIONS].filter(Boolean).join('\n');
  const options = { num_ctx: contextSize, num_predict: maxOutputTokens, temperature: 0.4 };
  const common = { mode: request.mode, model, stream: request.stream === true, think: false,
    exclusiveHost: false, timeoutMs: 45000, callerDetail: 'conversation-continuity', options };
  const { estimateInputTokens } = require('../inferenceContractService');
  const fits = input => JSON.stringify(input).length <= maxInputChars
    && estimateInputTokens(input).tokens + maxOutputTokens <= contextSize;
  if (request.mode === 'generate') {
    const input = { system: instructions, prompt: textOf(request.prompt) };
    return input.prompt?.trim() && fits(input) ? { ...common, ...input } : null;
  }
  const messages = request.messages;
  const current = Array.isArray(messages) ? messages.at(-1) : null;
  if (current?.role !== 'user' || !textOf(current.content)?.trim() || current.content.length > maxInputChars
      || current.images?.length || current.tool_calls?.length || current.tool_call_id) return null;
  const system = { role: 'system', content: instructions };
  const user = { role: 'user', content: current.content };
  const withHistory = history => ({ messages: [system, ...history, user], ...(relayTools && { tools: relayTools.definitions }) });
  if (!fits(withHistory([]))) return null;

  // Keep question and answer together. Personal relays retain their existing
  // caps of five prior messages and 3,000 characters per message.
  const prior = messages.slice(0, -1).filter(message => ['user', 'assistant'].includes(message?.role)
    && !message.tool_calls?.length && !message.tool_call_id)
    .map(({ role, content, images }) => ({ role, content: images?.length ? null : textOf(content) }));
  const history = recentExchanges(prior, selected => (familyDialogue || selected.length <= 5)
    && selected.every(message => message.content && (familyDialogue || message.content.length <= 3000))
    && fits(withHistory(selected)));
  return { ...common, ...withHistory(history) };
}

function decorate(result, { notice, continuity }) {
  const body = result.body || {};
  const prefix = notice ? notice + '\n\n' : '';
  return { ...result, metadata: { ...result.metadata, conversationContinuity: continuity,
    routingSource: 'conversation_continuity', routing: { ...result.metadata?.routing, degraded: true, reason: continuity.reason } },
    body: { ...body,
      ...(typeof body.response === 'string' && { response: `${prefix}${body.response}` }),
      ...(body.message && { message: { ...body.message, content: `${prefix}${body.message.content || ''}` } }) },
    ...(result.stream && { conversationNotice: notice }) };
}

function statusResult(request, status, reason, primaryRefusal = null, preparedReply = null, handoffCategory = null) {
  const explanations = {
    routing_unavailable: 'Petit souci technique : la connexion à Nestor ne peut pas être vérifiée pour le moment.',
    occupation_unknown: 'Petit contretemps : Nestor est indisponible et il manque des informations pour passer le relais au gardien.',
    backup_context_unavailable: 'Le gardien aimerait aider, mais il ne peut pas reprendre cette demande avec son contexte limité.',
    relay_attachments_unavailable: 'Le gardien ne peut pas lire ces pièces jointes. La demande d’origine est conservée.',
    relay_unavailable: 'Le gardien ne peut pas prendre le relais pour le moment. La demande d’origine est conservée.',
    occupation_changed: 'La situation de Nestor a changé pendant le relais.',
    family_primary_required: 'Nestor n’est pas disponible pour créer ce dessin. Aucun dessin n’a été lancé.'
  };
  const content = preparedReply || 'Message automatique d’AgentX — '
    + (explanations[reason] || 'Petit contretemps : Nestor est indisponible et le gardien n’a pas pu prendre le relais cette fois.')
    + ' Tu peux réessayer dans un moment. Aucun échange n’est envoyé vers le cloud.';
  return { ok: true, status: 200, body: { model: 'agentx-status', created_at: new Date().toISOString(), response: content,
    message: { role: 'assistant', content }, done: true, done_reason: 'stop' },
    metadata: { model: 'agentx-status', routingSource: 'conversation_continuity',
      conversationContinuity: { state: 'status_only', reason, detail: status, automatic: true, limited: true, contextReduced: true,
        ...(handoffCategory && { handoffCategory }), ...(primaryRefusal && { primaryRefusal }) } } };
}

module.exports = { DIALOGUE_INSTRUCTIONS, reducedRequest, decorate, statusResult };

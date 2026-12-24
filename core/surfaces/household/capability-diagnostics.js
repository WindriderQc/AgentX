'use strict';

// Turn-bound observations only. This never goes into the prompt, session,
// tool evidence, audit or native input (including explicit-input-only Hermes).
const { deniedSubject, candidates } = require('../../src/services/conversations/capabilityDenial');
const control = require('../../src/services/presentationControl');
const bindings = new WeakMap();

function remember(entry, { backend, ownerScreen, youtube, soundEnabled, personalSound, personalWeather, spoken, navigation }) {
  if (!ownerScreen || entry.ephemeral || !['agentx', 'hermes'].includes(backend)) return;
  const media = [...(youtube?.names || []), ...(soundEnabled ? ['get_sound'] : [])];
  const consultation = spoken ? [
    ...media, ...(personalSound?.names || []), ...(personalWeather?.names || []),
    ...(spoken.personalReads?.names || []), ...(navigation ? [require('./family-display-tool').NAME] : [])
  ] : [];
  const playback = youtube?.definitions?.some(t => t.function?.name === control.name
    && t.function.parameters?.properties?.action?.enum?.includes('pause'));
  bindings.set(entry, { backend, media, consultation, playback });
}

const basis = {
  offered: 'Core offered the tool on this turn.',
  consultation: 'The voice assistant could have consulted these tools.',
  delivery: 'Core enabled this action for the turn. Check the native profile.',
  catalogue: 'Core lists the tool. Verify native installation and permissions.'
};

function catalogue() {
  const { mergeTools } = require('./secretary-mcp');
  const core = mergeTools({ result: { tools: require('../../src/services/mcpSkillBus').TOOLS } });
  const publicTools = require('../../integrations/runtime-bridges/ecosystem-snapshot-mcp').mergeTools(core);
  return [...require('../graphysx/center').appendTool(publicTools).result.tools, ...require('../../src/services/mcpOwnerTools').TOOLS].map(item => item.name);
}

function eligible(binding, evidence) {
  const { backend, consultation, media } = binding;
  if (backend === 'agentx' && evidence.authority === 'agentx/core') {
    const direct = evidence.spokenDialogue === 'direct';
    const offer = direct ? consultation : evidence.offered;
    if (!Array.isArray(offer)) return null;
    const registered = [...catalogue(), require('./family-display-tool').NAME,
      ...require('./family-tool-registry').TOOLS.map(item => item.name)];
    return { names: registered.filter(name => offer.includes(name)), source: direct ? 'consultation' : 'offered' };
  }
  if (backend !== 'hermes' || evidence.authority !== 'hermes') return null;
  // Hermes reports calls, not the native profile's grant list. A match with
  // the published owner catalogue is a discovery check only. No enabled
  // search, picker, player or clip means no alert about those capabilities.
  const contextual = new Set(['get_sound', control.name, ...require('../../src/services/youtubeTools').definitions.map(t => t.name)]);
  const names = catalogue().filter(name => !contextual.has(name) || media.includes(name));
  if (Array.isArray(evidence.offered)) return { names: names.filter(name => evidence.offered.includes(name)), source: 'offered' };
  return { names, source: 'catalogue' };
}

function observe({ entry, session, channel, userText, replyText, safety, toolEvidence: evidence }) {
  const binding = bindings.get(entry);
  bindings.delete(entry);
  if (!binding || entry.ephemeral || session.ephemeral || session.llmx || entry.workId || entry.detached || entry.attachments?.length
      || entry.abort?.signal.aborted || session.scopeId !== 'personal' || session.packId !== 'personal_operator'
      || session.agentId && session.agentId !== 'main' || safety?.flagIds?.length || safety?.deterministicEscalation
      || evidence?.status !== 'observed' || evidence.conversationRelay || !Array.isArray(evidence.receipts)
      || evidence.receipts.some(r => r.status !== 'completed' || !['tool_search', 'tool_describe'].includes(r.tool))) return;
  const claim = deniedSubject(replyText);
  if (!claim) return;
  const available = eligible(binding, evidence);
  if (!available?.names.length) return;
  const matched = candidates(available.names, claim, userText, binding.playback);
  if (!matched.length) return;
  const source = available.source === 'catalogue' && matched.every(name => binding.media.includes(name)) ? 'delivery' : available.source;
  const { backend } = binding;
  return require('../../src/services/alertService').evaluateEvent({
    source: 'nestor', component: 'nestor', metric: 'possible_capability_denial', value: 1,
    additionalData: { backend, channel: channel === 'voice' ? 'voice' : 'text', tools: matched.join(', '),
      basis: basis[source], incidentKey: [backend, source, ...matched].join('/') }
  });
}

// Never affect delivery, retry the turn or log the contents of a failure.
function published(options) {
  try { observe(options)?.catch(() => {}); } catch { /* advisory only */ }
}

module.exports = { remember, published };

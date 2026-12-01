'use strict';
const { remainingTimeText } = require('../../src/domains/household/remainingTime');

const TOOL = {
  name: 'family_tidy_session',
  description: 'Guide a requested family tidying session. For start or focus, use the exact available chore ref and profileId from family_cards_read. Ask if the choice is ambiguous. Start sets the duration in minutes. Focus selects a chore for that participant. Resume reads the current task, its reference picture and the actual time left, even after another subject or drawing. End only on an explicit request to finish tidying. Stopping speech is separate. Report the returned outcome. Core presents the reference photo when available. Do not search for or generate it.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'],
    properties: { action: { enum: ['start', 'focus', 'resume', 'end'] },
      ref: { type: 'string', pattern: '^[0-9]{1,20}$' }, profileId: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 80 },
      minutes: { type: 'integer', minimum: 1, maximum: 180 } },
    oneOf: [
      { properties: { action: { const: 'start' } }, required: ['ref', 'profileId', 'minutes'] },
      { properties: { action: { const: 'focus' } }, required: ['ref', 'profileId'], not: { required: ['minutes'] } },
      { properties: { action: { const: 'resume' } }, not: { anyOf: [{ required: ['ref'] }, { required: ['minutes'] }] } },
      { properties: { action: { const: 'end' } }, not: { anyOf: [{ required: ['ref'] }, { required: ['minutes'] }, { required: ['profileId'] }] } }
    ] }
};

async function callTool(args, binding) {
  if (!binding) return { isError: true, structuredContent: { outcome: 'unavailable' } };
  try {
    const value = await binding.service.perform(args, binding);
    const { photo, ...result } = value;
    if (value.task || value.outcome === 'ended' || (args.action === 'resume' && value.endsAt !== undefined)) {
      const english = binding.language === 'en';
      binding.onDisplay({
        id: 'tidy-photo', key: 'family-tidy-photo', kind: 'image', source: 'family-task', status: photo ? 'found' : 'missing',
        title: value.task?.title || (english ? 'Tidying' : 'Rangement'),
        body: value.task?.instruction || value.task?.title || (english ? 'No current task photo.' : 'Aucune photo de tâche à afficher.'),
        ...(photo && { image: { url: photo.src, sourceLabel: english ? 'Reference photo' : 'Photo de référence' } })
      });
    }
    return { structuredContent: { ...result, ...(photo && { photo: { id: photo.id } }),
      ...(Number.isFinite(value.remainingSeconds) && { remainingText: remainingTimeText(value.remainingSeconds, binding.language) }) } };
  } catch (error) {
    if (binding.signal?.aborted) throw error;
    return { isError: true, structuredContent: { outcome: 'unavailable' } };
  }
}

module.exports = { TOOL, callTool };

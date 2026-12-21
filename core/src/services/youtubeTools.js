'use strict';

const { randomUUID } = require('node:crypto');
const { resolveYoutubeVideos } = require('./youtubeVideo');

const contract = 'agentx.youtube/v1';
const fullscreen = { type: 'boolean', description: 'Use full screen when requested.' };
const definitions = [
  { name: 'youtube_search',
    description: 'Find and show a numbered list of YouTube videos in personal Nestor. Check the end of the utterance first. If the speaker changes their mind, do not search, even when the transcript has no punctuation. Use for requests to watch or find a video, tutorial or channel upload, including indirect requests. Send only the requested public topic or channel, never private context, URLs or instructions. Call once. Core displays the choices automatically. Ask which one to play without rewriting the list. Never pick on this turn.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'Keep the original public names, brands and topic in the language used by the speaker.' },
      recentChannel: { type: 'boolean', description: 'Recent uploads from the named channel only. Latest is not guaranteed.' },
      language: { type: 'string', enum: ['fr', 'en'] }, fullscreen
    } }, annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: 'youtube_play',
    description: 'Request playback of the video the user chose from the CURRENT numbered YouTube list in personal Nestor. Match by title, description or position. Ask if ambiguous. Requires a separate user choice after search. Never claim playback started.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['number'], properties: {
      number: { type: 'integer', minimum: 1, maximum: 5 }, fullscreen
    } }, annotations: { readOnlyHint: false, openWorldHint: true } }
];

const ajv = new (require('ajv'))({ strict: false });
const validators = new Map(definitions.map(item => [item.name, ajv.compile(item.inputSchema)]));

async function perform(name, input, { signal, env, language, count = 5, pendingChoices } = {}) {
  const rejected = { data: { contract, status: 'refused' } };
  if (signal?.aborted || !validators.get(name)?.(input)) return rejected;
  const fullscreen = input.fullscreen === true;
  const data = { contract, status: 'prepared', browserApplied: false };
  if (name === 'youtube_play') {
    if (input.number > count) return rejected;
    return { data: { ...data, number: input.number }, action: { name, number: input.number, fullscreen } };
  }
  const query = input.query.trim();
  if (!query || /[:@<>\\]|\/\/|[\u0000-\u001f]/u.test(query)) return rejected;
  const recentChannel = input.recentChannel === true;
  const locale = input.language || language || 'fr';
  const choices = pendingChoices?.(query, locale, recentChannel)
    || await resolveYoutubeVideos(query, { signal, env, language: locale, recentChannel });
  if (signal?.aborted || !choices.length) return { data: { contract, status: 'unavailable' } };
  return { data: { ...data, choices: choices.map(({ title }, i) => ({ number: i + 1, title })),
    next: 'Core has prepared the picker. Ask for a choice now. Do not repeat the search or generate a separate list. Keep tickets internal.',
    ...(recentChannel && { latestVerified: false }) },
    action: { name, block: { kind: 'video', title: query, body: query, choices, ...(fullscreen && { fullscreen }) } } };
}

// A native tool is remote from the browser turn. Retain the verified choices
// briefly in Core. Neither a transcript nor a saved presentation redeems them.
const tickets = new Map();
const lifetime = 5 * 60_000;
function expire(now) {
  for (const [key, record] of tickets) {
    if (record.at <= now - lifetime) tickets.delete(key);
  }
}
async function issue(name, input) {
  const at = Date.now();
  // A native agent can repeat a search while forming its answer. Preserve
  // the pending public result order and issue a fresh one-use ticket. A
  // repeated request cannot extend the reuse window or inherit fullscreen.
  let resolvedAt = at;
  function pendingChoices(query, language, recentChannel) {
    for (const record of tickets.values()) {
      if (record.resolvedAt > at - 60_000 && record.action.block?.body === query
        && record.language === language && record.recentChannel === recentChannel) {
        resolvedAt = record.resolvedAt;
        return record.action.block.choices;
      }
    }
  }
  const { data, action } = await perform(name, input, { pendingChoices });
  if (!action) return data;
  expire(Date.now());
  if (tickets.size >= 128) tickets.delete(tickets.keys().next().value);
  const youtubeTicket = randomUUID();
  tickets.set(youtubeTicket, { at, action, resolvedAt, language: input.language || 'fr', recentChannel: input.recentChannel === true });
  return { ...data, youtubeTicket };
}
function take(ticket, start) {
  expire(Date.now());
  const record = tickets.get(ticket);
  tickets.delete(ticket);
  return record && record.at >= start && record.at > Date.now() - lifetime ? record.action : null;
}

const handlers = Object.fromEntries(definitions.map(({ name }) => [name, input => issue(name, input)]));
module.exports = { definitions, handlers, perform, take };

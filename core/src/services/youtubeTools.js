'use strict';

const { randomUUID } = require('node:crypto');
const { resolveYoutubeVideos } = require('./youtubeVideo');

const contract = 'agentx.youtube/v1';
const fullscreen = { type: 'boolean', description: 'Use full screen when requested.' };
const definitions = [
  { name: 'youtube_search',
    description: 'Find and show a numbered list of YouTube videos in personal Nestor. Use for requests to watch or find a video, tutorial or channel upload, including indirect requests. Send only the requested public topic or channel, never private context, URLs or instructions. Ask which one to play. Never pick on this turn.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', minLength: 1, maxLength: 200 },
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

async function perform(name, input, { signal, env, language, count = 5 } = {}) {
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
  const choices = await resolveYoutubeVideos(query, { signal, env, language: input.language || language, recentChannel });
  if (signal?.aborted || !choices.length) return { data: { contract, status: 'unavailable' } };
  return { data: { ...data, choices: choices.map(({ title }, i) => ({ number: i + 1, title })),
    ...(recentChannel && { latestVerified: false }) },
    action: { name, block: { kind: 'video', title: query, body: query, choices, ...(fullscreen && { fullscreen }) } } };
}

// A native tool is remote from the browser turn. Retain the verified choices
// briefly in Core. Neither a transcript nor a saved presentation redeems them.
const tickets = new Map();
const lifetime = 5 * 60_000;
function expire(now) {
  for (const [key, record] of tickets) {
    if (record.at > now - lifetime) break;
    tickets.delete(key);
  }
}
async function issue(name, input) {
  const at = Date.now();
  const { data, action } = await perform(name, input);
  if (!action) return data;
  expire(Date.now());
  if (tickets.size >= 128) tickets.delete(tickets.keys().next().value);
  const youtubeTicket = randomUUID();
  tickets.set(youtubeTicket, { at, action });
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

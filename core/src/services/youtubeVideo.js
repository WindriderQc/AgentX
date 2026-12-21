'use strict';

const { youtubeUrl } = require('./transcriptionContract');

const MAX_QUERY = 200;
const MAX_CANDIDATES = 25;
const MAX_CHOICES = 5;
const TIMEOUT_MS = 4000;

// Share Core's HTTPS and video ID checks with transcription. Extra forms are
// for display only. Neither user URLs nor search result URLs are fetched.
function videoId(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.pathname === '/watch/') url.pathname = '/watch';
    if (url.pathname === '/watch' && url.searchParams.getAll('v').length !== 1) return null;
    const embed = /^\/embed\/([\w-]{11})$/.exec(url.pathname);
    if (embed) {
      if (['www.youtube-nocookie.com', 'youtube-nocookie.com'].includes(url.hostname)) url.hostname = 'www.youtube.com';
      url.pathname = '/watch';
      url.search = '?v=' + embed[1];
    }
    return new URL(youtubeUrl(url.href)).searchParams.get('v');
  } catch { return null; }
}

const FILLER = new Set(('a an and for how make me of on show the to video videos youtube '
  + 'au aux comment d dans de des du en et faire l la le les moi montre pour sur un une').split(' '));

const HOW_TO = /\b(?:comment|how[\s-]+to|(?:tuto(?:riel)?|tutorial|recette|recipe|guide)s?|pas[\s-]+[aà][\s-]+pas|step[\s-]+by[\s-]+step)\b/i;

function terms(text) {
  const words = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(words.filter(word => !FILLER.has(word)).map(word => word.length > 4 ? word.replace(/s$/, '') : word));
}

// An episode title often omits its publisher. Keep the whole channel name
// (including stopwords) distinct from similarly named clips channels.
function channelKey(name) {
  return name.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function fromChannel(author, key) {
  if (!key || typeof author !== 'string' || author.length > 500) return false;
  const name = channelKey(author);
  // YouTube names the lead channel first on collaborative uploads.
  return name === key || name.startsWith(key + ' et ') || name.startsWith(key + ' and ');
}

// General search can return unrelated videos, generic "- YouTube" titles,
// and redirects. Prefer topical matches, then instructional titles for how-to
// requests, then the provider's own order.
function rankedVideos(results, { wanted, howTo, channel, timeRange }) {
  if (!Array.isArray(results)) return [];
  const videos = [];
  const now = Date.now();
  const earliest = now - (timeRange === 'week' ? 7 : 31) * 86400000;
  for (const row of results.slice(0, MAX_CANDIDATES)) {
    const id = videoId(row?.url);
    if (!id || typeof row.title !== 'string') continue;
    const title = row.title.slice(0, 500).replace(/<[^>]*>|[<>\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title || /^[-–— ]*youtube$/i.test(title)) continue;
    const publisher = fromChannel(row.author, channel);
    if (timeRange) {
      if (!publisher) continue;
      const published = typeof row.publishedDate === 'string' ? Date.parse(row.publishedDate) : NaN;
      // Some providers only filter by window and return no timestamp.
      if (published < earliest || published > now) continue;
      videos.push({ id, title, rank: published || 0 });
      continue;
    }
    const words = terms(title);
    const matches = publisher ? wanted.size : [...wanted].filter(word => words.has(word)).length;
    if (matches < Math.min(wanted.size, 2)) continue;
    const rank = 2 * matches + Number(howTo && HOW_TO.test(title));
    videos.push({ id, title, rank });
  }
  return videos.sort((a, b) => b.rank - a.rank);
}

async function searchVideos(input, minimum, { env = process.env, fetchImpl = globalThis.fetch, language = 'fr', signal, recentChannel = false, onTopicMiss } = {}) {
  if (signal?.aborted || typeof input !== 'string' || input.length > 2048) return [];
  const query = input.trim();
  const id = videoId(query);
  if (id) return recentChannel ? [] : [{ id, title: 'YouTube' }];

  // Never forward a refused URL, markup, or SearXNG engine override as a topic.
  if (!query || query.length > MAX_QUERY || /[:<>@\\]|\/\/|\w\.\p{L}{2,}\b|(?:^|\s)!\S/iu.test(query)) return [];
  const base = String(env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
  // A tutorial about a different topic can share both a format and one
  // noun. Reserve format matches for ranking unless the query is just a format.
  const topic = terms(query.split(HOW_TO).join(' '));
  const wanted = topic.size ? topic : terms(query);
  const channel = channelKey(query);
  if (!base || !channel || (!recentChannel && !wanted.size)) return [];

  // "engines" alone selects YouTube. Adding "categories=videos" would also
  // select all the other video engines. A targeted web search may supplement
  // a short list, but never reorder or relabel the first engine's choices.
  const choices = new Map();
  // Only the YouTube engine provides a time window and publisher. Never
  // substitute a web result mentioning the channel for a recent upload.
  const searches = recentChannel
    ? ['week', 'month'].map(time_range => ({ engines: 'youtube', q: query, time_range }))
    : [{ engines: 'youtube', q: query }, { categories: 'general', q: 'site:youtube.com ' + query }];
  let completed = 0;
  for (const search of searches) {
    if (signal?.aborted) return [];
    const params = new URLSearchParams({ ...search, format: 'json', safesearch: '1',
      language: /^en\b/i.test(language) ? 'en' : 'fr' });
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetchImpl(`${base}/search?${params}`, { redirect: 'error', signal: requestSignal });
      if (!response.ok || requestSignal.aborted) continue;
      const body = await response.json();
      if (requestSignal.aborted) continue;
      const ranking = { wanted, howTo: HOW_TO.test(query), channel, timeRange: search.time_range };
      for (const { id, title } of rankedVideos(body?.results, ranking)) {
        if (!choices.has(id)) choices.set(id, { id, title });
        if (choices.size === MAX_CHOICES) break;
      }
      if (Array.isArray(body?.results) && (body.results.length || !body.unresponsive_engines?.length)) completed++;
      if (choices.size >= (recentChannel ? 1 : minimum)) break;
    } catch { /* Keep earlier matches and keep queries out of logs. */ }
  }
  // A refused query or transport failure is not evidence of a misunderstood topic.
  if (!signal?.aborted && !recentChannel && !choices.size && completed === searches.length) onTopicMiss?.(query);
  return signal?.aborted ? [] : [...choices.values()];
}

function resolveYoutubeVideos(input, options) {
  return searchVideos(input, 3, options);
}

async function resolveYoutubeVideo(input, options) {
  const [video] = await searchVideos(input, 1, options);
  return video || null;
}

module.exports = { resolveYoutubeVideo, resolveYoutubeVideos };

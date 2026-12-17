'use strict';

const { youtubeUrl } = require('./transcriptionContract');

const MAX_QUERY = 200;
const MAX_RESULTS = 25;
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

const HOW_TO = /\b(?:comment|how[\s-]+to|tuto(?:riel)?|tutorial|recette|recipe|guide|pas à pas|step[\s-]+by[\s-]+step)\b/i;

function terms(text) {
  const words = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(words.filter(word => !FILLER.has(word)).map(word => word.length > 4 ? word.replace(/s$/, '') : word));
}

// General search can return unrelated videos, generic "- YouTube" titles,
// and redirects. Prefer topical matches, then instructional titles for how-to
// requests, then the provider's own order.
function bestVideo(results, wanted, howTo) {
  if (!Array.isArray(results)) return null;
  let best = null, score = 0;
  for (const row of results.slice(0, MAX_RESULTS)) {
    const id = videoId(row?.url);
    if (!id || typeof row.title !== 'string') continue;
    const title = row.title.slice(0, 500).replace(/<[^>]*>|[<>\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    const words = terms(title);
    const matches = [...wanted].filter(word => words.has(word)).length;
    if (matches < Math.min(wanted.size, 2)) continue;
    const rank = 2 * matches + Number(howTo && HOW_TO.test(title));
    if (rank > score) {
      best = { id, title };
      score = rank;
    }
  }
  return best;
}

async function resolveYoutubeVideo(input, { env = process.env, fetchImpl = globalThis.fetch, language = 'fr', signal } = {}) {
  if (signal?.aborted || typeof input !== 'string' || input.length > 2048) return null;
  const query = input.trim();
  const id = videoId(query);
  if (id) return { id, title: 'YouTube' };

  // Never forward a refused URL, markup, or SearXNG engine override as a topic.
  if (!query || query.length > MAX_QUERY || /[:<>@\\]|\/\/|\w\.\p{L}{2,}\b|(?:^|\s)!\S/iu.test(query)) return null;
  const base = String(env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
  const wanted = terms(query);
  if (!base || !wanted.size) return null;

  // "engines" alone selects YouTube. Adding "categories=videos" would also
  // select all the other video engines. Fall back once if the engine is absent.
  for (const search of [{ engines: 'youtube', q: query }, { categories: 'general', q: 'site:youtube.com ' + query }]) {
    if (signal?.aborted) return null;
    const params = new URLSearchParams({ ...search, format: 'json', safesearch: '1',
      language: /^en\b/i.test(language) ? 'en' : 'fr' });
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetchImpl(`${base}/search?${params}`, { redirect: 'error', signal: requestSignal });
      if (!response.ok || requestSignal.aborted) continue;
      const body = await response.json();
      if (requestSignal.aborted) continue;
      const video = bestVideo(body?.results, wanted, HOW_TO.test(query));
      if (video) return video;
    } catch { /* A search outage leaves the card unresolved. Keep queries out of logs. */ }
  }
  return null;
}

module.exports = { resolveYoutubeVideo };

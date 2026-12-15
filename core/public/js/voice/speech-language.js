'use strict';

(function exposeSpeechLanguage(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) { root.AgentXSpeech = api; root.NestorSpeech = api; }
}(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const spokenTime = typeof module === 'object' && module.exports ? require('./spoken-time') : globalThis.AgentXSpokenTime;
  const frenchClockText = text => spokenTime?.frenchClockText(text) ?? String(text || '');
  const frenchDateTimeText = text => spokenTime?.frenchDateTimeText(text) ?? String(text || '');
  const DEFAULT_LANGUAGE = 'en';
  const PROFILES = Object.freeze({
    en: Object.freeze({
      language: 'en',
      locale: 'en-CA',
      nativeLanguage: 'en-us',
      nativeVoice: 'af_heart',
      label: 'English'
    }),
    fr: Object.freeze({
      language: 'fr',
      locale: 'fr-CA',
      nativeLanguage: 'fr-fr',
      nativeVoice: 'ff_siwis',
      label: 'Français'
    })
  });

  // Both lists are function words only, and deliberately exclude anything that
  // is a word in the other language -- "a", "on", "son", "me", "part" all mean
  // something on both sides and would score for whichever list claimed them.
  // The original lists were built for long operator briefings and scored a
  // child's "quel bruit fait la vache?" as 0-0, which fell through to English
  // and spoke French text in an English voice.
  const FRENCH_WORDS = new Set([
    'alors', 'aide', 'au', 'aux', 'avec', 'bonjour', 'ce', 'ceci', 'cet', 'cette',
    'comment', 'dans', 'des', 'dit', 'du', 'elle', 'elles', 'est', 'et', 'faire',
    'fais', 'fait', 'font', 'français', 'ils', 'je', 'la', 'le', 'les', 'lui',
    'maintenant', 'merci', 'mes', 'moi', 'mon', 'ne', 'nous', 'oui', 'pas',
    'peut', 'peux', 'plus', 'pour', 'pourquoi', 'quand', 'que', 'quel', 'quelle',
    'qui', 'quoi', 'salut', 'sans', 'sont', 'sur', 'ta', 'tes', 'toi', 'ton', 'tout',
    'très', 'tu', 'un', 'une', 'vous'
  ]);
  const ENGLISH_WORDS = new Set([
    'and', 'answer', 'are', 'ask', 'brief', 'can', 'could', 'day', 'do', 'does',
    'english', 'for', 'from', 'hello', 'house', 'how', 'is', 'it', 'like',
    'make', 'memory', 'my', 'needs', 'now', 'of', 'operations', 'please',
    'priorities', 'ready', 'review', 'sound', 'sounds', 'that', 'the', 'them',
    'then', 'they', 'this', 'to', 'today', 'top', 'want', 'was', 'were', 'what',
    'why', 'will', 'with', 'would', 'you', 'your'
  ]);

  function normalizeSpeechLanguage(value) {
    const language = String(value || '').trim().toLowerCase().replace('_', '-');
    if (language === 'en' || language.startsWith('en-')) return 'en';
    if (language === 'fr' || language.startsWith('fr-')) return 'fr';
    return '';
  }

  function scoreSpeechLanguage(text) {
    const source = String(text || '').toLowerCase();
    const words = source.normalize('NFKC').match(/[\p{L}']+/gu) || [];
    let french = /[àâçéèêëîïôùûüÿœæ]/u.test(source) ? 3 : 0;
    let english = 0;
    for (const word of words) {
      if (FRENCH_WORDS.has(word)) french += 1;
      if (ENGLISH_WORDS.has(word)) english += 1;
    }
    return { french, english, language: french === english ? '' : english > french ? 'en' : 'fr', decided: french !== english };
  }

  function detectSpeechLanguage(text, hint = '') {
    const explicit = explicitSpeechLanguage(hint);
    if (explicit) return explicit;
    return scoreSpeechLanguage(text).language || DEFAULT_LANGUAGE;
  }

  function speechProfile(text, hint = '') {
    return PROFILES[detectSpeechLanguage(text, hint)];
  }

  // Recognition preferences cannot override the language of generated words.
  // Ambiguous fragments (host names, OK) inherit the previous spoken clause.
  function replySpeechLanguage(text, fallback = '') {
    const score = scoreSpeechLanguage(text);
    return score.decided ? score.language : explicitSpeechLanguage(fallback) || DEFAULT_LANGUAGE;
  }

  // A language the person chose, as opposed to an automatic mode (auto, fr-en).
  function explicitSpeechLanguage(value) {
    const language = String(value || '').trim().toLowerCase().replace('_', '-');
    return ['fr-en', 'en-fr'].includes(language) ? '' : normalizeSpeechLanguage(language);
  }

  // One voice per turn: a franglais reply must not switch speakers between
  // clauses. A chosen French or English preference wins. In automatic mode the
  // language recognized in the user's speech decides, then the words they
  // used, then the supplied conversation or installation fallback.
  function turnSpeechLanguage(text, recognized = '', preferred = '', fallback = '') {
    const chosen = explicitSpeechLanguage(preferred);
    if (chosen) return chosen;
    const score = scoreSpeechLanguage(text);
    return score.language || explicitSpeechLanguage(fallback) || explicitSpeechLanguage(recognized) || DEFAULT_LANGUAGE;
  }

  function withoutMediaReferences(text) {
    return String(text || '').replace(/\bMEDIA:\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s<>]+)/g, '').trim();
  }

  // Presentation-only cleanup at the speech boundary. Never rewrite the stored
  // reply, translate technical identifiers, or remove ordinary words (e.g. chouette).
  function speechText(text, { readAloud = false } = {}) {
    const source = withoutMediaReferences(text);
    return (readAloud ? source.replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, '') : source.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ''))
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, url => {
        // A help resource must remain audible even when supplied as a URL.
        const host = url.match(/^https?:\/\/(?:www\.)?(suicide\.ca|988\.ca)(?=[/:?#\s]|$)/i)?.[1];
        return host || '';
      })
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_row, body) => {
        const cells = body.split('|').map(cell => cell.trim()).filter(Boolean);
        // Tables are visual/technical material by default. Keep help contacts
        // audible without exposing unrelated cells from another table row.
        const contact = /\b(?:911|9[ -]?8[ -]?8|8[ -]?1[ -]?1|1[ -]?866[ -]?(?:APPELLE|277[ -]?3553))\b|\b(?:suicide|988)\.ca\b/i;
        return (readAloud || cells.some(cell => contact.test(cell))) && !cells.every(cell => /^:?-{3,}:?$/.test(cell)) ? cells.join('. ') : '';
      })
      .replace(/[0-9#*]\uFE0F?\u20E3/gu, '')
      .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F\u{E0020}-\u{E007F}]/gu, '')
      .replace(/\\([_*`])/g, '$1')
      .replace(/^[ \t]*```(?:[\w+-]+)?[ \t]*$/gm, '')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/(\*\*|__)(\S(?:[\s\S]*?\S)?)\1/g, '$2')
      .replace(/(^|\s)([*_])(\S(?:[^\n]*?\S)?)\2(?=\s|[.,!?;:]|$)/g, '$1$3')
      .replace(/^[ \t]*(?:#{1,6}\s+|>\s+|[-*•]\s+)/gm, '')
      .replace(/^[ \t]*\d{1,3}[.)][ \t]+(?=\S)/gm, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  function transcriptionLanguage(value) {
    return explicitSpeechLanguage(value) || 'fr-en';
  }

  function synthesisText(value, provider = 'kokoro') {
    const text = speechText(value);
    if (provider && provider !== 'kokoro') return text;
    // Kokoro's sentence splitter otherwise sends a closing quote on its own.
    // That fragment has no phonemes and fails the entire PCM stream.
    return text.replace(/([.!?\n])(?:[ \t]*[»”"])+(?=\s|$|[.!?,;:])/g, '$1').trim();
  }

  // Lossless transport segmentation. This chooses request boundaries, never a summary.
  function splitSpeechText(value, maxLength = 4000) {
    if (!Number.isInteger(maxLength) || maxLength < 2) throw new TypeError('Invalid speech segment size');
    const text = String(value || ''), chunks = [];
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + maxLength, text.length);
      if (end < text.length) {
        const candidate = text.slice(start, end);
        const boundary = candidate.lastIndexOf(' ');
        if (boundary >= maxLength / 2) end = start + boundary + 1;
        // A UTF-16 surrogate pair belongs to the same request.
        if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
      }
      chunks.push(text.slice(start, end)); start = end;
    }
    return chunks;
  }

  function pickBrowserVoice(voices, profile, { localOnly = false } = {}) {
    const expected = normalizeSpeechLanguage(profile?.language);
    if (!expected) return null;
    const matches = Array.from(voices || []).filter(voice => normalizeSpeechLanguage(voice.lang) === expected);
    // A network voice can match the region even when the service is unreachable.
    // Prefer installed voices in the requested language, then rank by locale.
    const local = matches.filter(voice => voice.localService === true);
    const candidates = local.length || localOnly ? local : matches;
    const locale = String(profile.locale || '').toLowerCase().replace('_', '-');
    return candidates.find(voice => String(voice.lang || '').toLowerCase().replace('_', '-') === locale)
      || candidates[0] || null;
  }

  return Object.freeze({
    frenchDateTimeText, frenchClockText,
    DEFAULT_LANGUAGE, PROFILES,
    detectSpeechLanguage,
    normalizeSpeechLanguage,
    scoreSpeechLanguage,
    replySpeechLanguage,
    explicitSpeechLanguage,
    turnSpeechLanguage,
    speechText,
    synthesisText,
    splitSpeechText,
    withoutMediaReferences,
    transcriptionLanguage,
    pickBrowserVoice,
    speechProfile
  });
}));

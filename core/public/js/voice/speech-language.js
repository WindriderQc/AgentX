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
    'consulte', 'consulter', 'demande', 'demander',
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

  // A dotted number can be the answer itself. Look for an adjacent numbered
  // line before interpreting it as markup. A closing parenthesis is explicit.
  const listMarker = /^[ \t]*\d{1,3}[.)][ \t]+(?=\S)/gm;
  const numberedLine = /^[ \t]*\d{1,3}[.)][ \t]+\S/;
  function cleanListMarker(marker, offset, body) {
    if (marker.includes(')')) return '';
    const prev = body.lastIndexOf('\n', offset - 2) + 1;
    const next = body.indexOf('\n', offset);
    if (offset > 0 && numberedLine.test(body.slice(prev, offset))) return '';
    if (next >= 0 && numberedLine.test(body.slice(next + 1))) return '';
    return marker;
  }

  // Keep the lookahead across deltas, even when one list item forms a full
  // sentence. The final flush still speaks an ambiguous standalone answer.
  function speechListStream() {
    let nextMarker = null;
    return function prepare(text) {
      const marker = numberedLine.exec(text)?.[0];
      const continued = Boolean(marker && nextMarker === marker);
      nextMarker = null;
      if (!marker) return text;
      const lineEnd = text.indexOf('\n');
      if (lineEnd >= 0) {
        const rest = text.slice(lineEnd + 1);
        if (!continued && /^[ \t]*\d{0,3}[.)]?[ \t]*$/.test(rest) && text.length <= 240) return null;
        nextMarker = numberedLine.exec(rest)?.[0];
      }
      return continued || nextMarker ? text.replace(/^[ \t]*\d{1,3}[.)][ \t]+/, '') : text;
    };
  }

  // Presentation-only cleanup at the speech boundary. Never rewrite the stored
  // reply, translate technical identifiers, or remove ordinary words (e.g. chouette).
  function speechText(text, { readAloud = false } = {}) {
    const source = withoutMediaReferences(text);
    // A lone signed value is also valid Markdown. Keep its sign, while
    // retaining normal list cleanup for prose and multi-line bullet lists.
    if (loneNegative.test(source)) return source.replace(/^-[ \t]+/, '-');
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
      .replace(listMarker, cleanListMarker)
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // Only the final audio projection expands these case-sensitive symbols.
  // Each (s) marks a word that agrees with the absolute value in French.
  const frenchUnits = {
    '%': 'pour cent', '°': 'degré(s)', '°C': 'degré(s) Celsius', '°F': 'degré(s) Fahrenheit',
    '℃': 'degré(s) Celsius', '℉': 'degré(s) Fahrenheit',
    'km/h': 'kilomètre(s) par heure', 'm/s': 'mètre(s) par seconde', 'mm/h': 'millimètre(s) par heure',
    km: 'kilomètre(s)', m: 'mètre(s)', cm: 'centimètre(s)', mm: 'millimètre(s)',
    'm²': 'mètre(s) carré(s)', 'km²': 'kilomètre(s) carré(s)', 'm³': 'mètre(s) cube(s)',
    kg: 'kilogramme(s)', g: 'gramme(s)', mg: 'milligramme(s)', 'µg': 'microgramme(s)',
    L: 'litre(s)', l: 'litre(s)', mL: 'millilitre(s)', ml: 'millilitre(s)', cL: 'centilitre(s)', cl: 'centilitre(s)',
    h: 'heure(s)', min: 'minute(s)', s: 'seconde(s)', ms: 'milliseconde(s)',
    W: 'watt(s)', kW: 'kilowatt(s)', Wh: 'wattheure(s)', kWh: 'kilowattheure(s)',
    V: 'volt(s)', A: 'ampère(s)', mA: 'milliampère(s)', Hz: 'hertz', kHz: 'kilohertz',
    Pa: 'pascal(s)', hPa: 'hectopascal(s)', kPa: 'kilopascal(s)'
  };
  const unitSpace = /[ \t\u00a0\u202f]*/.source;
  const symbols = Object.keys(frenchUnits).sort((a, b) => b.length - a.length).join('|');
  // Bound both ends so a component of a date, version, IP, range or an
  // unsupported compound unit cannot become a separate measurement.
  const measurement = new RegExp(
    /(?<![\p{L}\p{N}_@/#\\.+−-])(?<!\d[,:])/.source +
    '(?:([+−-])' + unitSpace + ')?' +
    /(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,](\d+))?/.source +
    '(?:' + unitSpace + '(°' + unitSpace + '[CcFf]|' + symbols + '))?' +
    /(?![\p{L}\p{N}_@/\\+−'’-]|[,:]\d|\.[\p{L}\p{N}])/.source, 'gu'
  );
  const loneNegative = new RegExp('^(?=-[ \\t]+[0-9])' + measurement.source + '[.!?]?$', 'u');

  function frenchSynthesisText(text) {
    const timed = frenchClockText(text);
    const number = spokenTime?.frenchNumber;
    if (!number) return timed;
    return timed.replace(measurement, (raw, sign, integer, fraction, symbol, offset) => {
      if (!sign && !fraction && !symbol) return raw;
      const before = timed.slice(Math.max(0, offset - 24), offset);
      if (/\b(?:version|code|identifiant|référence|ip)[ :]*$/iu.test(before)) return raw;
      if (symbol?.startsWith('°')) symbol = symbol.replace(/\s/g, '').toUpperCase();
      const digits = integer.replace(/\s/g, '');
      if (digits.length > 6 || /^0\d/.test(digits)) return raw;
      const value = Number(digits);
      let whole = number(value);
      if (['h', 'min', 's', 'ms'].includes(symbol)) whole = whole.replace(/\bun$/, 'une');
      let prefix = sign ? (sign === '+' ? 'plus ' : 'moins ') : '';
      if (prefix && before.toLowerCase().endsWith(prefix)) prefix = '';
      // Never round or trim a trailing zero through a floating-point conversion.
      const decimals = fraction ? ' virgule ' + Array.from(fraction, digit => number(Number(digit))).join(' ') : '';
      const unit = symbol ? ' ' + frenchUnits[symbol].replaceAll('(s)', value < 2 ? '' : 's') : '';
      return prefix + whole + decimals + unit;
    });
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

  function nextSpeechChunkLength(pending, first = false, earlyClause = false) {
    // Media paths stay whole for the final speech cleanup, including quoted
    // paths containing punctuation or spaces. Never stream their fragments.
    const mediaAt = pending.search(/\bMEDIA:/);
    const text = mediaAt < 0 ? pending : pending.slice(0, mediaAt);
    const minimum = first ? 1 : 35, maximum = 240;
    const abbreviation = /\b(?:M|Mme|Mlle|Mr|Mrs|Ms|Dr|Dre|Pr|Prof|St|Ste|etc|e\.g|i\.e)\.$/i;
    // A period needs following whitespace: at a token boundary it may still
    // become a decimal or a URL. Closing quotes/Markdown belong to the clause.
    const boundaries = /[;:—](?=[ \t])|[.!?]+(?:[ \t]*["'»”’)*_])*(?:\s+|$)/g;
    for (const match of text.matchAll(boundaries)) {
      if (/[;:—]/.test(match[0][0]) && !(first && earlyClause && canSpeakOpening(text, match.index))) continue;
      const punctuationEnd = match.index + match[0].search(/["'»”’)*_\s]|$/);
      if (text[match.index] === '.') {
        if (!/\s/.test(match[0]) || abbreviation.test(text.slice(0, punctuationEnd))) continue;
        if (/(?:^|\s)\p{L}\.$/u.test(text.slice(0, punctuationEnd))) continue;
        if (/(?:^|\n)[ \t]*\d{1,3}\.$/.test(text.slice(0, punctuationEnd))) continue;
      }
      const end = match.index + match[0].length;
      if (end > maximum) break;
      const clause = text.slice(0, end);
      if (['**', '__', '`'].some(marker => clause.split(marker).length % 2 === 0)) continue;
      if (end >= minimum) return end;
    }
    // Long unpunctuated prose cannot postpone speech indefinitely. Prefer a
    // word boundary and retain the tail for the next delta or final flush.
    if (text.length > maximum) {
      const end = speechWordBoundary(text, maximum);
      if (end > 0) return end + 1;
    }
    return 0;
  }

  // A natural pause can release the opening while the sentence is still streaming.
  function canSpeakOpening(text, index) {
    const prefix = text.slice(0, index);
    if (index < 36 || !/\p{L}/u.test(prefix) || /[\n|<>\x60()[\]{}]/.test(prefix)) return false;
    if (/(?:https?:\/\/|www\.|\bMEDIA:)/i.test(prefix) || /\d\s*$/.test(prefix)) return false;
    return !/^[ \t]*\d{1,3}[.)]\s/.test(prefix) && prefix.trim().split(/\s+/).length >= 6;
  }

  // A unit may still be in the next streaming delta. Keep the preceding
  // numeric word with it whenever there is an earlier space to split at.
  const trailingValue = new RegExp(' (?:[+−-]|' + measurement.source + ')$', 'u');
  function speechWordBoundary(text, limit = text.length) {
    const space = text.lastIndexOf(' ', limit);
    if (space <= 0) return space;
    const tail = trailingValue.exec(text.slice(0, space).trimEnd());
    return tail?.index > 0 ? tail.index : space;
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
        const boundary = speechWordBoundary(candidate);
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
    // Prefer a named higher-quality local voice over a basic synthesizer,
    // even if only the latter advertises the exact regional locale.
    const local = matches.filter(voice => voice.localService === true);
    const enhanced = local.filter(voice => /\b(?:natural|neural|enhanced|premium|piper)\b/i.test(voice.name));
    const candidates = enhanced.length ? enhanced : local.length || localOnly ? local : matches;
    const locale = String(profile.locale || '').toLowerCase().replace('_', '-');
    return candidates.find(voice => String(voice.lang || '').toLowerCase().replace('_', '-') === locale)
      || candidates[0] || null;
  }

  return Object.freeze({
    frenchDateTimeText, frenchClockText, frenchSynthesisText,
    DEFAULT_LANGUAGE, PROFILES,
    detectSpeechLanguage,
    normalizeSpeechLanguage,
    scoreSpeechLanguage,
    replySpeechLanguage,
    explicitSpeechLanguage,
    turnSpeechLanguage,
    speechText,
    synthesisText,
    speechListStream,
    nextSpeechChunkLength,
    speechWordBoundary,
    splitSpeechText,
    withoutMediaReferences,
    transcriptionLanguage,
    pickBrowserVoice,
    speechProfile
  });
}));

'use strict';

// A conversation reply has two audiences: the ear and the eye (#166, #167).
// The model marks what belongs on screen with <show kind="…" title="…">…</show>;
// everything outside those blocks starts in the spoken channel. A deterministic net then
// diverts what a model still left in its spoken text but nobody should hear
// read aloud: code, tables, lists longer than three items, links, paths and
// key-like tokens. Speech (browser TTS and native VoiX) only ever receives the
// spoken channel. Conversational prose stays spoken in full; documents use explicit screen
// blocks with a useful spoken summary. Explicit readings include every block.

const path = require('node:path');
const spokenPresentation = require('../../../public/js/voice/spoken-presentation');
const screenPages = require('../../../public/js/screen-pages');
const markdownLinks = require('../../../public/js/markdown-links');
const mathExpression = require('../../../public/js/math-expression');

const KINDS = Object.freeze(['text', 'list', 'table', 'code', 'link', 'secret', 'image', 'math']);
const LIMITS = Object.freeze({ blocks: 20, body: 8000, title: 120, spokenListItems: 3, token: 24, openTag: 300 });
const ON_SCREEN = Object.freeze({ fr: '(à l’écran)', en: '(on screen)' });
const NOT_DRAWN = Object.freeze({ fr: 'Formule non tracée', en: 'Formula not drawn' });
const ONLY_SHOWN = Object.freeze({ fr: 'Je te propose ce contenu à l’écran.', en: 'Here is the content for your screen.' });
const OPEN = /<show\b([^>]*)>/i;
const OPEN_UNFINISHED = /<show\b[^>]*$/i;
const CLOSE = /<\/show\s*>/i;
const STRAY_CLOSE = /<\/show\s*>/gi;
// Hermes sometimes labels a public status report <state>. It is not our
// presentation protocol. Keep its payload out of speech while qualifying it.
const REPORT_OPEN = /<state\s*>/i;
const REPORT_CLOSE = /<\/state\s*>/i;
const REPORT_STRAY_CLOSE = /<\/(?:show|state)\s*>/gi;
const REPORT_HEADING = /^(?:\s*\*\*)?(?:santé globale|état global|overall health|overall status)\s*:/i;
const LINE = Object.freeze({
  fence: /^\s*```/,
  list: /^\s*(?:[-*•+]|\d{1,2}[.)])\s+\S/,
  table: /^\s*\|/
});

function plainReply(value, max = Infinity) {
  return String(value || '').trim().slice(0, max)
    .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
    .replace(/^(?:#{1,6}|>)\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .trim();
}

function languageOf(value) {
  return String(value || '').toLowerCase().startsWith('en') ? 'en' : 'fr';
}

function attributes(source) {
  const values = {};
  for (const [, name, value] of String(source || '').matchAll(/([a-z]+)\s*=\s*"([^"]*)"/gi)) values[name.toLowerCase()] = value;
  const kind = KINDS.includes(values.kind) || values.kind === 'consult' || values.kind === 'page' ? values.kind : 'text';
  return { kind, title: values.title?.trim().slice(0, LIMITS.title) || '',
    ...(kind === 'image' ? { source: String(values.source || '').trim().toLowerCase().slice(0, 20),
      // A drawing may name a picture already on screen by its number (#1026).
      ...(/^[1-9]$/.test(String(values.from || '').trim()) ? { from: Number(values.from.trim()) } : {}) } : {}) };
}

// The longest end of `text` that could still become `marker`, so a tag split
// across two stream deltas is held back instead of being spoken as "<sh".
function heldPrefix(text, marker) {
  const lower = text.toLowerCase();
  for (let length = Math.min(marker.length - 1, lower.length); length > 0; length -= 1) {
    if (marker.startsWith(lower.slice(-length))) return length;
  }
  return 0;
}

// Only tokens that are unambiguous to a listener as noise: a URL, a path, or a
// long run that mixes letters and digits (keys, hashes, UUIDs). Long ordinary
// words ("anticonstitutionnellement") contain no digit and stay spoken.
function tokenKind(core) {
  if (/^(?:https?:\/\/|www\.)\S+/i.test(core)) return 'link';
  if (/^(?:~?\/[\w.@-]+){2,}\/?$/.test(core) || /^[A-Za-z]:\\\S+/.test(core)) return 'code';
  if (core.length >= LIMITS.token && /\d/.test(core) && /[A-Za-z]/.test(core)) return /[.:]/.test(core) ? 'code' : 'secret';
  return '';
}

// Public model tags can be long without being credentials. Speak the known
// family and size; the namespace and exact quantization stay on screen.
function modelLabel(core) {
  const match = /^(?:[a-z0-9_.-]+\/)?((?:gemma|qwen|llama|mistral|phi|deepseek)[a-z0-9_.-]*):(\d+(?:\.\d+)?[bm])(?:[-_.][a-z0-9_.-]+)?$/i.exec(core);
  return match ? `${match[1].replace(/[-_]+/g, ' ')} ${match[2]}` : '';
}

// Recover a useful spoken answer when an unmarked long list slips through.
// Remove noisy tokens before shortening, so even a partial key cannot be read.
function listSummary(lines, lang) {
  const items = lines.slice(0, LIMITS.spokenListItems).map(row => {
    const text = plainReply(row.replace(/^\s*(?:[-*•+]|\d{1,2}[.)])\s+/, ''), LIMITS.body)
      .split(/\s+/).map(word => {
        const core = word.replace(/^[(«“"']+|[.,;:!?)»”"']+$/g, '');
        return modelLabel(core) || (!tokenKind(core) ? word : '');
      }).filter(Boolean).join(' ');
    return text.length <= 160 ? text : text.slice(0, 160).replace(/\s+\S*$/, '') + '…';
  }).filter(Boolean);
  return items.length ? (lang === 'en' ? 'First items: ' : 'Les premiers éléments : ') + items.join('; ') + '. ' : '';
}

function spokenTable(lines) {
  return lines.map(row => row.replace(/^\s*\||\|\s*$/g, '').split('|').map(cell => cell.trim()).filter(Boolean).join('. ')).join('\n');
}

function createReplyChannels({ allowSecrets = false, allowMath = false, allowPages = false, canonicalPageTitles = false, pageTarget = null, initialPage = false, pageCatalog = screenPages, reservedViews = null, answerForPage = null, projectCompletedSpeech = null, language = 'fr', readAloud = false, speakFullLists = false, allowLegacyReport = false, onSay = () => {}, onShowStart, onShow = () => {}, onWritten = () => {}, onConsult = () => {} } = {}) {
  const lang = languageOf(language);
  const display = [];
  // Ordered, safe presentation evidence. Raw model protocol and hidden reasoning
  // are not a written answer. Display bodies retain their existing owner.
  const writtenSegments = [];
  let writtenSequence = 0;
  const writtenEvent = (segment, block) => onWritten({ version: 1, revision: 1, sequence: ++writtenSequence, segment,
    ...(block ? { block: storedDisplay([block])[0] } : {}) });
  let pending = '', inShow = false, legacyReport = false, showAttributes = null, received = false, ended = false, speechSettled = false;
  let line = '', prose = false, group = null, spoken = '';

  const retainText = text => {
    if (!text) return;
    const previous = writtenSegments.at(-1);
    if (previous?.kind === 'text') previous.text += text;
    else writtenSegments.push({ kind: 'text', text });
    writtenEvent({ kind: 'text', text });
  };
  const emit = (text, retain = true) => {
    text = text.replace(/[ \t]{2,}/g, ' ');
    if (retain) retainText(text);
    // Spoken projections have independent spacing; reading a block must not
    // consume the whitespace of the prose that follows it in writing.
    if (/[ \t]$/.test(spoken)) text = text.replace(/^[ \t]+/, '');
    if (!text) return;
    spoken += text;
    if (!projectCompletedSpeech) onSay(text);
  };
  const addBlock = (kind, title, body, extra = {}, retain = true) => {
    const content = String(body || '').replace(/^\n+|\s+$/g, '');
    if (!content.trim()) return false;
    if (kind === 'secret' && !allowSecrets) return false;
    // A reading is a projection of a block already retained and displayed.
    // Token cleanup during that reading must not create a second card/source.
    if (!retain) return true;
    // A consult block is a request to Core (#41), never something to display or to store.
    if (kind === 'consult') { onConsult({ member: title, question: content }); return false; }
    // A page names a Core page and a bounded focus (#924); Core builds the address.
    const target = kind === 'page' && allowPages ? pageCatalog.parse(pageTarget || content) : null;
    if (kind === 'page' && (!target || reservedViews?.has(target.page) || pageTarget && display.some(row => row.kind === 'page'))) return false;
    // A math block (#1270) is drawn only when its formula passes the shared grammar.
    // Otherwise it stays readable as code, titled so nobody mistakes it for a picture.
    if (kind === 'math') {
      const plot = allowMath ? mathExpression.parsePlot(content) : null;
      if (!plot?.ok) return addBlock('code', [NOT_DRAWN[lang], title].filter(Boolean).join(' : '), content, extra, retain);
      body = plot.text;
    }
    const block = { id: 'b' + (display.length + 1), kind, title: target ? canonicalPageTitles ? pageCatalog.label(target) : title || pageCatalog.label(target) : title,
      body: target ? pageCatalog.canonical(target) : kind === 'math' ? body : content, ...extra };
    display.push(block);
    if (retain) { const segment = { kind: 'display', blockId: block.id }; writtenSegments.push(segment); writtenEvent(segment, block); }
    onShow(block);
    return true;
  };
  const screenCue = shown => (shown ? ON_SCREEN[lang] : '');
  const say = emit;
  const showBlock = (body, partial = false) => {
    const { kind, title, source, from } = showAttributes;
    addBlock(kind, title, body, { ...(source === undefined ? {} : { source }), ...(from ? { from } : {}), ...(partial ? { partial: true } : {}) });
    if (readAloud && !['secret', 'consult', 'image', 'page', 'math'].includes(kind)) {
      say('\n', false);
      speakProse((kind === 'table' ? spokenTable(body.split('\n')) : body) + '\n', false);
    }
  };

  const showLegacyReport = (body, partial = false) => {
    const content = body.trim();
    // Do not promote arbitrary or nested internal state to the transcript.
    if (content.length > LIMITS.body || !REPORT_HEADING.test(content)
        || (content.match(/^\s*\*\*[^*\n]{2,120}\*\*/gm) || []).length < 3
        || /<\/?(?:state|think|analysis|system|tool)\b/i.test(content)) return;
    const heading = content.split('\n', 1)[0].trim();
    if (!readAloud && !partial && heading.length <= 160 && !spoken.includes(plainReply(heading))) {
      // A brief fact taken verbatim from the report, not a new health verdict.
      speakProse(' ' + plainReply(heading) + '\n', false);
    }
    showBlock(content, partial);
  };

  // Clean tokens before presentation so private values never enter the prose block.
  const speakTokens = (text, retain = true) => {
    // Flush preceding prose before a diverted token. Building the whole spoken
    // line first would record its links/paths before the text that introduced them.
    let prose = '';
    const flush = () => { say(prose, retain); prose = ''; };
    for (const word of text.split(/(\s+)/)) {
      // A harness file reference keeps its existing handling (speech drops it),
      // except a generated picture, which becomes an image block (#168).
      const media = /^MEDIA:["']?(\/[^"'\s]+?\.(?:png|jpe?g|webp|gif))["']?[.,;:!?)]*$/i.exec(word);
      if (media) { flush(); addBlock('image', '', path.posix.basename(media[1]), { source: 'generated', ref: media[1] }, retain); continue; }
      if (/^MEDIA:/.test(word)) { flush(); say(word, false); continue; }
      const core = word.replace(/^[(«“"']+/, '').replace(/[.,;:!?)»”"']+$/, '');
      const resource = core.match(/^https?:\/\/(?:www\.)?(suicide\.ca|988\.ca)(?=[/:?#]|$)/i)?.[1];
      const kind = core ? tokenKind(core) : '';
      if (!kind) { prose += word; continue; }
      const at = word.indexOf(core);
      prose += word.slice(0, at); flush();
      const model = kind === 'code' ? modelLabel(core) : '';
      const shown = addBlock(kind, '', core, {}, retain);
      // Cues, shortened model names and safety resource names are speech
      // projections of the referenced block, never another written source.
      say(resource || (model ? readAloud ? core : model : screenCue(shown)), false);
      prose += word.slice(at + core.length);
    }
    flush();
  };
  const speakProse = (text, retain = true) => {
    let offset = 0;
    for (const link of markdownLinks.scan(text).links) {
      speakTokens(text.slice(offset, link.start), retain);
      const shown = addBlock('link', plainReply(link.label).slice(0, LIMITS.title), link.url, {}, retain);
      const resource = link.url.match(/^https?:\/\/(?:www\.)?(suicide\.ca|988\.ca)(?=[/:?#]|$)/i)?.[1];
      say(resource || screenCue(shown), false);
      offset = link.end;
    }
    speakTokens(text.slice(offset), retain);
  };
  const closeGroup = () => {
    if (!group) return;
    const { kind, lines } = group;
    group = null;
    if (readAloud) {
      const complete = (kind === 'code' ? lines.filter(row => !LINE.fence.test(row)) : lines).join('\n');
      addBlock(kind, '', complete);
      retainText('\n');
      speakProse((kind === 'table' ? spokenTable(lines) : complete) + '\n', false); return;
    }
    if (kind === 'list' && lines.length <= LIMITS.spokenListItems) { speakProse(lines.join('\n') + '\n'); return; }
    const body = kind === 'code' ? lines.filter(row => !LINE.fence.test(row)).join('\n') : lines.join('\n');
    const shown = addBlock(kind, '', body);
    retainText('\n');
    if (kind === 'table' && lines.some(spokenPresentation.hasSafetyContent)) {
      speakProse(spokenTable(lines.filter(spokenPresentation.hasSafetyContent)) + '\n', false); return;
    }
    if (kind === 'list') {
      // Keep the same written card and token filtering. A deferred reader can
      // distinguish prose bullets from patch lines only before summarization.
      if (speakFullLists) { speakProse(body + '\n', false); return; }
      say(listSummary(lines, lang), false);
      if (shown) say((lang === 'en' ? 'The full list is on screen.' : 'La liste complète est à l’écran.') + '\n', false);
    } else if (shown) say(screenCue(true) + '\n', false);
  };

  // Line structure decides lists, tables and code; everything else is prose.
  const feedSpoken = (text, sealLine = false) => {
    line += text;
    while (line) {
      const newline = line.indexOf('\n');
      const complete = newline >= 0 || ended || sealLine;
      const head = newline >= 0 ? line.slice(0, newline) : line;
      if (group?.kind === 'code') {
        if (!complete) return;
        group.lines.push(head);
        line = newline >= 0 ? line.slice(newline + 1) : '';
        if (group.lines.length > 1 && LINE.fence.test(head)) closeGroup();
        continue;
      }
      if (!prose) {
        if (!complete && head.trimStart().length < 4) return;
        const kind = LINE.fence.test(head) ? 'code' : LINE.table.test(head) ? 'table' : LINE.list.test(head) ? 'list' : '';
        if (kind) {
          if (!complete) return;
          if (group && group.kind !== kind) closeGroup();
          group ||= { kind, lines: [] };
          group.lines.push(head);
          line = newline >= 0 ? line.slice(newline + 1) : '';
          continue;
        }
        if (!head.trim()) {
          if (!complete) return;
          line = newline >= 0 ? line.slice(newline + 1) : '';
          if (!group) say('\n');
          continue;
        }
        closeGroup();
        prose = true;
      }
      if (newline >= 0) {
        speakProse(line.slice(0, newline + 1));
        line = line.slice(newline + 1);
        prose = false;
        continue;
      }
      let boundary = complete ? line.length : line.search(/\s\S*$/);
      if (!complete) {
        // A label may contain spaces. Keep the entire link until its closing
        // parenthesis arrives; neither its URL nor Markdown reaches speech.
        const { links, pending } = markdownLinks.scan(line);
        if (pending >= 0) boundary = Math.min(boundary, pending);
        for (const link of links) if (link.start < boundary && link.end > boundary) boundary = link.start;
      }
      if (boundary <= 0) return;
      speakProse(line.slice(0, boundary));
      // Speech can use the delimiter now, while the next token is still being
      // checked. emit() coalesces it when the written stream receives it later.
      if (!ended && line[boundary] === ' ' && spoken.endsWith('.')) emit(' ', false);
      line = line.slice(boundary);
      if (complete) prose = false;
    }
  };

  const process = () => {
    const clean = text => text.replace(allowLegacyReport ? REPORT_STRAY_CLOSE : STRAY_CLOSE, '');
    while (pending) {
      if (inShow) {
        const finish = legacyReport ? showLegacyReport : showBlock;
        const marker = legacyReport ? '</state>' : '</show>';
        const close = (legacyReport ? REPORT_CLOSE : CLOSE).exec(pending);
        if (!close) {
          if (!ended) return;
          const tail = heldPrefix(pending, marker);
          finish(tail > 1 ? pending.slice(0, -tail) : pending, true);
          pending = '';
          return;
        }
        finish(pending.slice(0, close.index));
        pending = pending.slice(close.index + close[0].length);
        inShow = false;
        continue;
      }
      let open = OPEN.exec(pending);
      const report = allowLegacyReport && REPORT_OPEN.exec(pending);
      legacyReport = !!report && (!open || report.index < open.index);
      if (legacyReport) open = report;
      if (open) {
        // Even a one-word answer belongs before the screen block.
        feedSpoken(clean(pending.slice(0, open.index)), true);
        closeGroup();
        onShowStart?.();
        showAttributes = legacyReport ? {kind:'text',title:lang === 'en' ? 'Detailed status report' : 'Bilan détaillé'} : attributes(open[1]);
        pending = pending.slice(open.index + open[0].length);
        inShow = true;
        continue;
      }
      const unfinished = OPEN_UNFINISHED.exec(pending);
      let hold = unfinished && pending.length - unfinished.index <= LIMITS.openTag
        ? pending.length - unfinished.index
        : Math.max(heldPrefix(pending, '<show'), heldPrefix(pending, '</show>'));
      if (allowLegacyReport) hold = Math.max(hold, heldPrefix(pending, '<state'), heldPrefix(pending, '</state>'),
        (/<state\s*$/i.exec(pending)?.[0].length || 0));
      // Drop a truncated tag at end-of-stream. A lone comparison sign is prose.
      if (ended && hold === 1) hold = 0;
      feedSpoken(clean(pending.slice(0, pending.length - hold)));
      pending = ended ? '' : pending.slice(pending.length - hold);
      return;
    }
  };

  // A requested tour can mount while the native speaker is preparing the
  // first sentence. Apply the same parser and one-page rule as a model block.
  if (initialPage && pageTarget) addBlock('page', '', pageTarget);
  return {
    get received() { return received; },
    push(delta) {
      if (ended || !delta) return;
      received = true;
      pending += String(delta);
      process();
    },
    streamSpeech() {
      if (!projectCompletedSpeech) return;
      projectCompletedSpeech = null;
      if (spoken) onSay(spoken);
    },
    // A confirmed public phase ends the last prose token even if the next
    // delta won't arrive until a tool returns. Leave incomplete markup held.
    releaseInterimSpeech() {
      if (ended || inShow || pending || group) return;
      feedSpoken('', true);
    },
    releaseSpeechPrefix() {
      if (!ended || speechSettled) return;
      if (projectCompletedSpeech) {
        spoken = projectCompletedSpeech(spoken.trim());
        projectCompletedSpeech = null;
        if (spoken) onSay(spoken);
      }
      // The model's text has ended, but Core may append a later receipt. A
      // delimiter lets the browser speak the completed sentence now instead
      // of waiting to see whether its last period belongs to another token.
      if (spoken && !/\s$/.test(spoken)) emit(' ', false);
    },
    end({ fallbackPage, completed = false, deferSpeech = false, finalNotice = '' } = {}) {
      if (!ended) {
        ended = true;
        process();
        feedSpoken('');
        closeGroup();
        if (fallbackPage && !display.some(block => block.kind === 'page' && !block.partial && block.body === fallbackPage)) {
          addBlock('page', '', fallbackPage);
        }
        // A page is a complement (#924): if the model spoke no figure, Core adds the
        // answer it read for the shown focus instead of leaving a screen pointer.
        const page = answerForPage && !/\d/.test(spoken) ? display.find(block => block.kind === 'page') : null;
        const answer = page ? String(answerForPage(page) || '').trim() : '';
        if (answer) emit((spoken.trim() ? ' ' : '') + answer);
      }
      if (!deferSpeech && !speechSettled) {
        speechSettled = true;
        if (finalNotice) emit((spoken.trim() ? ' ' : '') + finalNotice);
        else if (!spoken.trim() && display.length) emit(ONLY_SHOWN[lang], false);
        // Only a settled turn selects and publishes deferred speech. Closing a
        // partial turn for its written audit must not speak a completed answer.
        if (projectCompletedSpeech && completed) {
          spoken = projectCompletedSpeech(spoken.trim());
          if (spoken) onSay(spoken);
        }
      }
      return { say: spoken.replace(/\n{3,}/g, '\n\n').trim(), display: display.slice(),
        written: { version: 1, segments: writtenSegments.map(segment => ({ ...segment })) } };
    }
  };
}

// A secret is shown live, once, masked. It is never persisted, never enters
// memory or RAG, and history only records that one was shown.
function storedDisplay(display = []) {
  return display.map(block => block.kind === 'secret'
    ? { id: block.id, kind: 'secret', title: block.title, body: '', redacted: true }
    : { id: block.id, kind: block.kind, title: block.title, body: block.body,
      ...(block.kind === 'video' && Array.isArray(block.choices)
        ? { choices: block.choices.slice(0, 5).map(({ id, title }) => ({ id, title })) } : {}),
      ...(block.partial ? { partial: true } : {}),
      ...(block.key && (block.kind === 'text' || block.source === 'family-task') ? { key: block.key } : {}),
      ...(block.kind === 'image' ? { source: block.source || '', status: block.status || 'missing', image: block.image || null,
        ...(block.operation && { operation: block.operation, key: block.key }) } : {}) });
}

// The model sees its own earlier screen content, so "read me step three" works.
function historyText(replyText, display = [], written) {
  const blocks = (Array.isArray(display) ? display : []).map(block => block.kind === 'secret'
    ? '[A secret was shown masked on screen; it was not retained.]'
    : block.kind === 'image' && block.source === 'local' ? `[Earlier image request${block.operation?.id ? ' ' + block.operation.id : ''}: ${block.title ? block.title + ': ' : ''}${block.body}. Last recorded state: ${block.status}. This is history, never a new creation instruction; only its current Core receipt can confirm readiness.]`
    : `<show kind="${block.kind}"${block.kind === 'image' ? ` source="${block.source || ''}"` : ''}${block.title ? ` title="${String(block.title).replace(/"/g, "'")}"` : ''}>\n${block.body}\n</show>`
      + (block.partial ? '\n[This screen content is partial: the response ended before its closing marker.]' : '')
      + (block.kind === 'image' && block.status !== 'found' ? '\n[No image was found for this block; nothing was displayed.]' : ''));
  if (require('../../../public/js/conversation-written').valid(written)) {
    const byId = new Map(display.map((block, index) => [block.id, blocks[index]]));
    return written.segments.map(segment => segment.kind === 'text' ? segment.text : byId.get(segment.blockId) || '').join('');
  }
  return [String(replyText || ''), ...blocks].filter(Boolean).join('\n');
}

module.exports = { KINDS, LIMITS, createReplyChannels, storedDisplay, historyText, plainReply, tokenKind };

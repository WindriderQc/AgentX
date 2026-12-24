'use strict';

// The parent journal's view of one child-safe turn (#168): what was asked, what
// Nestor said, and what he put on the child's screen. Screen blocks and the math
// picture's receipt come from the recorded turn; a secret is never retained, so
// only the fact that one was shown appears.
(function exposeJournalDisplay(root) {
  const written = typeof module !== 'undefined' && module.exports ? require('../../../public/js/conversation-written') : root.ConversationWritten;
  const reply = typeof module !== 'undefined' && module.exports ? require('./written-reply') : root.WrittenReply;
  const KIND_LABELS = { text: 'Note', list: 'List', table: 'Table', code: 'Code', link: 'Link', secret: 'Secret', image: 'Image' };
  const PREVIEW_CHARS = 280;
  const SOURCE_LABELS = { web: 'Internet', photos: 'Family photos', media: 'Media share', generated: 'Generated' };
  const REJECTIONS = { 'no-face': '3D unavailable on the device', 'out-of-bounds': 'outside the allowed bounds', unavailable: 'scene unavailable' };

  // The same addresses the child's screen accepts: Core's own visuals routes or https.
  function imageUrl(value) {
    const url = String(value || '');
    if (/^\/api\/voice-personas\/(?:family|private)\/visuals\/(?:file|generated)\?/.test(url)) return url;
    try { return new URL(url).protocol === 'https:' ? url : ''; } catch { return ''; }
  }

  function preview(body) {
    const text = String(body || '').trim();
    return text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS) + '…' : text;
  }

  function blockHtml(block, esc) {
    const label = KIND_LABELS[block.kind] || KIND_LABELS.text;
    const title = block.title ? ` · ${esc(block.title)}` : '';
    if (block.kind === 'secret') return `<li><span class="journal-shown-kind">${label}</span>${title} <em>shown masked, not retained</em></li>`;
    if (block.kind === 'image') {
      const source = esc(SOURCE_LABELS[block.source] || block.source || 'unknown source');
      const href = block.status === 'found' ? imageUrl(block.image?.url) : '';
      if (!href) return `<li><span class="journal-shown-kind">${label}</span> <em>no picture found</em> for “${esc(block.body)}” · ${source}</li>`;
      const origin = imageUrl(block.image?.origin);
      return `<li><span class="journal-shown-kind">${label}</span>${title} · “${esc(block.body)}” · ${source}`
        + (origin ? ` · <a href="${esc(origin)}" target="_blank" rel="noopener noreferrer">${esc(block.image?.originTitle || 'origin')}</a>` : '')
        + `<img class="journal-shown-image" src="${esc(href)}" alt="${esc(block.title || block.body)}" loading="lazy" referrerpolicy="no-referrer"></li>`;
    }
    const body = String(block.body || '');
    // The compact journal is a preview, not a second truncated transcript.
    // Keep the complete recorded block reachable without another model call.
    const complete = body.trim().length > PREVIEW_CHARS
      ? `<details class="journal-shown-complete"><summary>Full content</summary><div class="journal-shown-body">${esc(body)}</div></details>` : '';
    return `<li><span class="journal-shown-kind">${label}</span>${title}<div class="journal-shown-body">${esc(preview(body))}</div>${complete}</li>`;
  }

  function sceneHtml(receipt, esc) {
    if (!receipt?.status) return '';
    const picture = receipt.kind === 'add' ? `${receipt.a} + ${receipt.b} = ${receipt.a + receipt.b}`
      : receipt.kind === 'subtract' ? `${receipt.a} − ${receipt.b} = ${receipt.a - receipt.b}`
      : receipt.kind === 'count' ? `counting to ${receipt.to}` : 'scene';
    const outcome = receipt.status === 'applied' ? 'drawn' : `not drawn (${esc(REJECTIONS[receipt.reason] || receipt.reason || 'rejected')})`;
    return `<li><span class="journal-shown-kind">${receipt.kind === 'subtract' ? '2D' : '3D'}</span> ${esc(picture)} · ${outcome}</li>`;
  }

  /** What reached the child's screen for this turn, or '' when nothing did. */
  function shown(row, esc) {
    const blocks = (Array.isArray(row?.display) ? row.display : []).filter(block => block && typeof block.kind === 'string');
    const items = blocks.map(block => blockHtml(block, esc)).join('') + sceneHtml(row?.sceneReceipt, esc);
    if (!items) return '';
    const count = blocks.length + (row?.sceneReceipt?.status ? 1 : 0);
    return `<details class="journal-shown"><summary>Shown on screen · ${count}</summary><ul>${items}</ul></details>`;
  }

  /** A spoken turn's browser timeline, from the end of the child's speech: '' when none was kept. */
  function voiceTimings(entry) {
    const timings = entry?.voiceTimings;
    if (!timings || typeof timings !== 'object') return '';
    const seconds = value => (Number.isFinite(value) && value >= 0 ? (value / 1000).toFixed(1) + ' s' : '');
    // What explains the transcription: its recognition share (the rest is upload and transport) and the clip length.
    const recognition = [seconds(timings.sttServer) && `recognition ${seconds(timings.sttServer)}`, seconds(timings.audioMs) && `clip ${seconds(timings.audioMs)}`]
      .filter(Boolean).join(', ');
    const kind = entry.phaseEvidence?.responseKind;
    const qualifier = kind === 'work_acknowledgment' ? 'acknowledgment ' : kind === 'guardian_relay' ? 'relay ' : '';
    const parts = [['transcribed', timings.sttDone, recognition], [qualifier + 'first words', timings.firstDelta],
      [qualifier + 'playback requested', timings.firstAudio], ['first frame scheduled', timings.firstFrameScheduled],
      ['first signal scheduled', timings.firstSignalScheduled]]
      .filter(([, value]) => seconds(value)).map(([label, value, detail]) => `${label} ${seconds(value)}${detail ? ` (${detail})` : ''}`);
    // The marks start once the end of speech is decided: the silence waited before comes on top.
    if (parts.length && seconds(timings.silenceMs)) parts.unshift(`after ${seconds(timings.silenceMs)} of silence`);
    if (seconds(timings.holdingPhrase)) parts.push(`holding phrase ${seconds(timings.holdingPhrase)}`);
    if (timings.wakeReply?.status === 'estimated' && seconds(timings.wakeReply.ms))
      parts.push(`wake to reply ${seconds(timings.wakeReply.ms)} (browser output estimate, ${timings.wake.mode} wake)`);
    else if (['onset_unobserved', 'output_unobserved'].includes(timings.wakeReply?.status))
      parts.push(`wake to reply unavailable (${timings.wakeReply.status === 'onset_unobserved' ? 'wake onset' : 'reply output'} unobserved)`);
    if (timings.interrupted === true) parts.push('interrupted');
    return parts.length ? ` · voice: ${parts.join(', ')}` : '';
  }

  function row(entry, { esc, sound = null, language = entry.speechLanguage } = {}) {
    const flags = Array.isArray(entry.safetyFlags) ? entry.safetyFlags : [];
    const soundNote = entry.soundId ? ` · offered ${esc(sound ? `${sound.emoji} ${sound.label.en}` : entry.soundId)}` : '';
    const { title, note } = reply.labels(entry, language);
    return `<div class="audit ${entry.parentAttention || flags.length ? 'danger-box' : ''}"><strong>${esc(entry.inputText || 'No retained preview')}</strong>`
      + (written?.valid(entry.written) ? `<details class="journal-written" open><summary>${esc(title)}</summary><div class="journal-shown-body">${esc(written.text(entry))}</div>`
        + (note ? `<small>${esc(note)}</small>` : '') + '</details>'
        + shown({ ...entry, display: (entry.display || []).filter(block => ['image', 'math', 'page'].includes(block.kind)) }, esc)
        : (title ? `<strong>${esc(title)}</strong>` : '') + `<div>${esc(entry.replyText)}</div>${shown(entry, esc)}`)
      + `<small>${esc(new Date(entry.createdAt).toLocaleString())} · ${esc(entry.packId || 'unknown lane')} · ${esc(entry.channel)} · ${esc(entry.model || 'deterministic')} · ${entry.durationMs}ms${esc(voiceTimings(entry))}${soundNote}${flags.length ? ` · ${esc(flags.join(', '))}` : ''}</small></div>`;
  }

  root.JournalDisplay = Object.freeze({ row, shown, voiceTimings });
}(typeof window !== 'undefined' ? window : globalThis));

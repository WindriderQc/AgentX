/**
 * Voice readiness from the Profiler's voice probe: the largest standing prompt
 * at which the model still says its first word within a second on a running
 * conversation (cached prompt), with generation faster than speech.
 */
import { esc } from './verdict.js';

export function formatPromptSize(tokens) {
    if (tokens == null) return '–';
    return tokens >= 1024 ? `${Math.round(tokens / 1024)}k` : String(tokens);
}

function formatMs(ms) {
    if (ms == null) return '–';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** One line per measured size, for tooltips. */
function sizesTitle(voice) {
    return (voice.sizes || [])
        .filter(size => size.status === 'pass')
        .map(size => `${formatPromptSize(size.promptTokens)}: ${formatMs(size.warmTtftMs)} warm · ${formatMs(size.coldTtftMs)} cold · ${size.decodeTokensPerSec ?? '–'} tok/s${size.cacheHit === false ? ' · no cache hit' : ''}`)
        .join('\n');
}

function thresholdText(voice) {
    const t = voice.thresholds || {};
    return `first word ≤ ${formatMs(t.warmTtftMs ?? 1000)} with a cached prompt and ≥ ${t.decodeTokensPerSec ?? 15} tok/s`;
}

/** Podium chip; empty when the model has no voice measurement. */
export function voiceChip(entry) {
    const voice = entry?.voice;
    if (!voice || voice.status === 'not_measured') return '';
    const title = `Voice: ${thresholdText(voice)}\n${sizesTitle(voice)}`;
    if (voice.status === 'fluent') {
        return `<span class="pod-chip pod-chip-voice" title="${esc(title)}">
            <span class="pod-chip-tag">🎙 Voice</span>
            <span>≤ ${esc(formatPromptSize(voice.fluentPromptTokens))} prompt</span>
            <strong>${esc(formatMs(voice.warmTtftMs))}</strong>
        </span>`;
    }
    return `<span class="pod-chip pod-chip-voice-slow" title="${esc(title)}">
        <span class="pod-chip-tag">🎙</span>
        <span>too slow for voice</span>
    </span>`;
}

/** Combined-board timing line: fluent prompt limit and warm first word. */
export function voiceTimingItem(entry) {
    const voice = entry?.voice;
    if (!voice || voice.status === 'not_measured') return '';
    const value = voice.status === 'fluent'
        ? `≤ ${formatPromptSize(voice.fluentPromptTokens)} · ${formatMs(voice.warmTtftMs)}`
        : 'too slow';
    const color = voice.status === 'fluent' ? 'var(--r-good)' : 'var(--r-error)';
    return `<div class="cb-time-item" title="${esc(`Voice: ${thresholdText(voice)}\n${sizesTitle(voice)}`)}">
    <span class="cb-time-l">🎙 voice</span>
    <span class="cb-time-v" style="color:${color}">${esc(value)}</span>
  </div>`;
}

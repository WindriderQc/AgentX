#!/usr/bin/env node
'use strict';

/**
 * Alert Telegram relay.
 *
 * Core stores alerts and records per-channel delivery, but performs no network
 * delivery itself (notificationService answers ADAPTER_REQUIRED). This relay is
 * that adapter for Telegram: it reads active alerts whose rule lists the
 * `telegram` channel and whose Telegram delivery is not yet sent, posts each
 * one to a Telegram chat/topic, and records the outcome through
 * `POST /api/alerts/:id/delivery-status`. Core's re-notification resets the
 * Telegram delivery, so a reminder is relayed again on the next run.
 *
 * Default mode is a network-free preview for Telegram (Core is still read);
 * `--send` delivers. `--create-topic NAME` creates a forum topic once and
 * prints its id for the config file. The bot token is read from a private
 * file at run time and never printed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withQuarantine, writePrivateJson } = require('./telegram-quarantine');
const { readBeforeEffects, failureExitCode } = require('./core-read-refusal');

const DEFAULT_CONFIG = process.env.AGENTX_ALERT_TELEGRAM_CONFIG
  || path.join(os.homedir(), '.config', 'agentx', 'alert-telegram.json');
const DEFAULT_STATE_FILE = path.join(os.homedir(), '.local', 'state', 'agentx', 'alert-telegram-relay.json');
const DEFAULT_CORE_URL = 'http://127.0.0.1:3180';
// A relayed alert is followed for a resolution notice for at most this long.
const RESOLUTION_WATCH_MS = 7 * 24 * 60 * 60 * 1000;
const TELEGRAM_API = 'https://api.telegram.org';
const MAX_TEXT = 3500;
const HTTP_TIMEOUT_MS = 15000;
const SEVERITY_LABELS = Object.freeze({
  critical: '🔴 CRITIQUE',
  error: '🟠 ERREUR',
  warning: '🟡 AVERTISSEMENT',
  info: '🔵 INFO',
});

function parseArgs(argv) {
  const options = { config: DEFAULT_CONFIG, coreUrl: null, send: false, json: false, createTopic: null, maxPerRun: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') options.config = path.resolve(argv[++i]);
    else if (arg === '--core-url') options.coreUrl = argv[++i];
    else if (arg === '--require-quarantine') options.requireQuarantine = true;
    else if (arg === '--send') options.send = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--create-topic') options.createTopic = argv[++i];
    else if (arg === '--max') options.maxPerRun = Number.parseInt(argv[++i], 10);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  return [
    'Usage: node integrations/operations/alert-telegram-relay.js [options]',
    '',
    '  --config PATH         Relay config JSON (default ~/.config/agentx/alert-telegram.json).',
    '  --core-url URL        Core base URL (default from config, then http://127.0.0.1:3180).',
    '  --send                Deliver to Telegram and record delivery in Core. Without it: preview only.',
    '  --require-quarantine  Require AGENTX_ALERT_TELEGRAM_QUARANTINE_FILE before sending.',
    '  --max N               Maximum alerts relayed per run (default from config, then 5).',
    '  --create-topic NAME   Create a forum topic in the configured chat and print its id.',
    '  --json                Print the run summary as JSON.',
  ].join('\n');
}

function validateConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('relay config must be a JSON object');
  if (!/^-?\d+$/.test(String(config.chatId || ''))) throw new Error('chatId must be a numeric Telegram chat id');
  if (config.topicId != null && !/^\d+$/.test(String(config.topicId))) throw new Error('topicId must be a numeric forum topic id');
  if (!config.tokenFile) throw new Error('tokenFile is required');
  if (config.tokenPointer != null && !String(config.tokenPointer).startsWith('/')) {
    throw new Error('tokenPointer must be a JSON pointer such as /openclaw/channels/telegram/botToken');
  }
  if (config.quarantineFile !== undefined
      && (typeof config.quarantineFile !== 'string' || !path.isAbsolute(config.quarantineFile))) {
    throw new Error('quarantineFile must be an absolute path');
  }
  return {
    quarantineFile: config.quarantineFile,
    chatId: String(config.chatId),
    topicId: config.topicId == null ? null : String(config.topicId),
    tokenFile: config.tokenFile,
    tokenPointer: config.tokenPointer || null,
    coreUrl: config.coreUrl || null,
    alertsUrl: config.alertsUrl || null,
    maxPerRun: Number.isInteger(config.maxPerRun) && config.maxPerRun > 0 ? config.maxPerRun : 5,
    maxAgeHours: Number(config.maxAgeHours) > 0 ? Number(config.maxAgeHours) : 24,
    quietHours: validateQuietHours(config.quietHours),
    stateFile: config.stateFile || DEFAULT_STATE_FILE,
  };
}

/**
 * Optional quiet window, in the owner's time zone: only the listed severities
 * (critical by default) go out inside it. Held alerts and resolution notices
 * stay due and leave at the end of the window.
 */
function validateQuietHours(quiet) {
  if (quiet == null) return null;
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(String(quiet.start)) || !hhmm.test(String(quiet.end))) {
    throw new Error('quietHours.start and quietHours.end must be HH:MM');
  }
  const timeZone = quiet.timeZone || 'UTC';
  new Intl.DateTimeFormat('en-US', { timeZone }); // throws on an unknown zone
  return {
    start: quiet.start,
    end: quiet.end,
    timeZone,
    allowSeverities: Array.isArray(quiet.allowSeverities) ? quiet.allowSeverities : ['critical'],
  };
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function inQuietHours(now, quiet) {
  if (!quiet) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: quiet.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const minutes = Number(parts.find((p) => p.type === 'hour').value) * 60
    + Number(parts.find((p) => p.type === 'minute').value);
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

function readState(file, strict) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state?.relayed || typeof state.relayed !== 'object' || Array.isArray(state.relayed)) {
      throw new Error('Invalid relay state');
    }
    return state;
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw new Error('Cannot read Telegram delivery state');
    return { relayed: {} };
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writePrivateJson(file, state);
}

function readConfig(file) {
  return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** Read the bot token from a raw file, or from a JSON file at a JSON pointer. */
function readToken(tokenFile, tokenPointer, readFile = fs.readFileSync) {
  const raw = readFile(tokenFile, 'utf8');
  let token = raw.trim();
  if (tokenPointer) {
    let node = JSON.parse(raw);
    for (const part of tokenPointer.split('/').slice(1)) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      node = node == null ? undefined : node[key];
    }
    token = typeof node === 'string' ? node.trim() : '';
  }
  if (!/^\d+:[\w-]{20,}$/.test(token)) throw new Error('Telegram bot token is missing or malformed');
  return token;
}

function redact(text, token) {
  const value = String(text || '');
  return token ? value.split(token).join('<token>') : value;
}

function notificationNumber(alert) {
  // Queue outcomes are one-off. Changing incidental metadata is never
  // permission to retry an uncertain queue message.
  if (alert.ruleId === 'heavy_work_queue') return undefined;
  return Number.isSafeInteger(alert.notificationCount) && alert.notificationCount >= 0
    ? alert.notificationCount : undefined;
}

/** Active alerts that ask for Telegram and have not been delivered there yet. */
function selectDue(alerts, { now = Date.now(), maxAgeHours = 24, maxPerRun = 5, quietHours = null, quarantine = null } = {}) {
  const cutoff = now - maxAgeHours * 60 * 60 * 1000;
  const quiet = inQuietHours(now, quietHours);
  return (alerts || [])
    .filter((alert) => !quiet || quietHours.allowSeverities.includes(alert?.severity))
    .filter((alert) => alert && alert.status === 'active')
    .filter((alert) => Array.isArray(alert.channels) && alert.channels.includes('telegram'))
    .filter((alert) => alert.delivery?.telegram?.sent !== true)
    .filter((alert) => !quarantine?.held('alert', String(alert._id), notificationNumber(alert)))
    .filter((alert) => {
      const at = Date.parse(alert.lastNotifiedAt || alert.lastOccurrence || alert.createdAt || '');
      return Number.isFinite(at) && at >= cutoff;
    })
    .slice(0, maxPerRun);
}

function hhmm(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC` : null;
}

function formatMessage(alert, { alertsUrl = null } = {}) {
  const label = SEVERITY_LABELS[alert.severity] || String(alert.severity || 'ALERTE').toUpperCase();
  const reminder = Number(alert.notificationCount) > 1 ? ' · rappel' : '';
  const lines = [`${label}${reminder} · ${alert.title || alert.ruleName || alert.ruleId}`];
  if (alert.message) lines.push(String(alert.message));
  const facts = [`Règle ${alert.ruleId}`];
  const count = Number(alert.occurrenceCount) || 1;
  if (count > 1) facts.push(`${count} occurrences`);
  const since = hhmm(alert.createdAt);
  if (since) facts.push(`depuis ${since}`);
  lines.push(facts.join(' · '));
  if (alertsUrl) lines.push(alertsUrl);
  const text = lines.join('\n');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function durationText(fromValue, toValue) {
  const minutes = Math.round((Date.parse(toValue) - Date.parse(fromValue)) / 60000);
  if (!Number.isFinite(minutes) || minutes < 0) return null;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${String(minutes % 60).padStart(2, '0')}`;
}

function formatResolution(alert) {
  const resolution = alert.resolution || {};
  const expired = resolution.resolutionMethod === 'auto-stale';
  const lines = [`${expired ? '🕓 Signal expiré' : '✅ Résolu'} · ${alert.title || alert.ruleName || alert.ruleId}`];
  if (expired) lines.push('Aucune observation récente ; rétablissement non vérifié.');
  const how = resolution.comment || resolution.resolutionMethod;
  if (how) lines.push(String(how));
  const facts = [`Règle ${alert.ruleId}`];
  const lasted = durationText(alert.createdAt, resolution.resolvedAt);
  if (lasted) facts.push(`durée ${lasted}`);
  lines.push(facts.join(' · '));
  const text = lines.join('\n');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

async function requestJson(fetchImpl, method, url, body) {
  const response = await fetchImpl(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(`${method} ${url} returned HTTP ${response.status}`);
    error.payload = payload;
    error.httpStatus = response.status;
    throw error;
  }
  return payload;
}

async function telegramCall(fetchImpl, token, method, params) {
  let payload;
  try {
    payload = await requestJson(fetchImpl, 'POST', `${TELEGRAM_API}/bot${token}/${method}`, params);
  } catch (err) {
    const description = err.payload?.description ? `: ${err.payload.description}` : '';
    const failure = new Error(redact(`Telegram ${method} failed${description || ` (${err.message})`}`, token));
    if (err.payload?.ok === false && Number.isInteger(err.payload.error_code)
        && err.payload.error_code === err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500) failure.telegramRejected = true;
    throw failure;
  }
  if (!payload || payload.ok !== true) {
    throw new Error(redact(`Telegram ${method} rejected: ${payload?.description || 'no ok flag'}`, token));
  }
  return payload.result;
}

async function listActiveAlerts(fetchImpl, coreUrl, remaining) {
  const rows = new Map();
  for (let skip = 0; skip < 10000; skip += 100) {
    if (remaining() < HTTP_TIMEOUT_MS) throw new Error('Relay read budget exhausted');
    const payload = await requestJson(fetchImpl, 'GET', `${coreUrl}/api/alerts?status=active&limit=100${skip ? `&skip=${skip}` : ''}`);
    const alerts = payload?.data?.alerts;
    if (!Array.isArray(alerts)) throw new Error('Core alert list is missing data.alerts');
    for (const alert of alerts) rows.set(String(alert._id), alert);
    if (alerts.length < 100 || skip + alerts.length >= payload.data.total) return [...rows.values()];
  }
  throw new Error('Core active alert list exceeds the relay scan budget');
}

async function recordDelivery(fetchImpl, coreUrl, alertId, outcome) {
  return requestJson(fetchImpl, 'POST', `${coreUrl}/api/alerts/${encodeURIComponent(alertId)}/delivery-status`, {
    channel: 'telegram',
    status: outcome.sent ? 'sent' : 'failed',
    error: outcome.sent ? undefined : String(outcome.error || 'telegram delivery failed').slice(0, 300),
    timestamp: new Date().toISOString(),
  });
}

async function run(options, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const config = deps.config || readConfig(options.config);
  const coreUrl = String(options.coreUrl || config.coreUrl || DEFAULT_CORE_URL).replace(/\/+$/, '');
  const maxPerRun = Number.isInteger(options.maxPerRun) && options.maxPerRun > 0 ? options.maxPerRun : config.maxPerRun;
  const token = options.send || options.createTopic
    ? (deps.token || readToken(config.tokenFile, config.tokenPointer))
    : null;

  if (options.createTopic) {
    const topic = await telegramCall(fetchImpl, token, 'createForumTopic', { chat_id: config.chatId, name: options.createTopic });
    return { mode: 'create-topic', topicId: topic.message_thread_id, name: topic.name };
  }

  const file = process.env.AGENTX_ALERT_TELEGRAM_QUARANTINE_FILE ?? config.quarantineFile;
  if (config.quarantineFile !== undefined && config.quarantineFile !== file) {
    throw new Error('Conflicting Telegram quarantine paths');
  }
  const deliver = (quarantine) => relay(options, deps, { fetchImpl, config, coreUrl, maxPerRun, token, quarantine });
  if (file === undefined && !options.requireQuarantine) return deliver(null);
  if (!file || [config.stateFile, config.tokenFile, options.config].some(other =>
    other && path.resolve(file) === path.resolve(other))) {
    throw new Error('Configure a dedicated Telegram quarantine file');
  }
  return withQuarantine(file, options.send, deliver);
}

async function relay(options, deps, { fetchImpl, config, coreUrl, maxPerRun, token, quarantine }) {
  const now = deps.now ? deps.now() : Date.now();
  const loadState = deps.readState || readState;
  const saveState = deps.writeState || writeState;
  const state = loadState(config.stateFile, Boolean(quarantine));
  let stateChanged = false;
  const quiet = inQuietHours(now, config.quietHours);
  // Bound cumulative timeouts on the one-minute schedule. Leave time for
  // both sendMessage and its receipt before claiming another message.
  const clock = deps.monotonic || (() => performance.now());
  const deadline = quarantine && options.send ? clock() + 50000 : Infinity;
  const remaining = () => deadline - clock();
  const alerts = await readBeforeEffects(async () => {
    const rows = await listActiveAlerts(fetchImpl, coreUrl, remaining);
    if (remaining() < 2 * HTTP_TIMEOUT_MS) throw new Error('Insufficient time for a Telegram delivery');
    return rows;
  });
  const due = selectDue(alerts, { now, maxAgeHours: config.maxAgeHours, maxPerRun, quietHours: config.quietHours, quarantine });
  const summary = {
    mode: options.send ? 'send' : 'preview',
    quiet,
    active: alerts.length,
    due: due.length,
    sent: 0,
    failed: 0,
    resolved: 0,
    items: [],
  };

  // Only the Telegram exchange can produce an uncertain message. Failure
  // to persist evidence or record an acknowledged send still fences the job.
  async function send(kind, id, notificationCount, text, onConfirmed) {
    const params = { chat_id: config.chatId, text, disable_web_page_preview: true };
    if (config.topicId) params.message_thread_id = Number(config.topicId);
    const intent = quarantine?.reserve(kind, id, notificationCount);
    let ack;
    try {
      ack = await telegramCall(fetchImpl, token, 'sendMessage', params);
      if (intent && (!Number.isSafeInteger(ack?.message_id) || ack.message_id <= 0
          || String(ack.chat?.id) !== String(config.chatId)
          || (config.topicId && ack.message_thread_id !== params.message_thread_id))) {
        throw new Error('Invalid Telegram acknowledgement');
      }
    } catch (err) {
      if (intent && !err.telegramRejected) {
        intent.unconfirmed();
        summary.items.push({ id, kind, quarantined: true });
        return null;
      }
      intent?.complete();
      summary.failed += 1;
      return { sent: false, error: redact(err.message, token) };
    }
    intent?.acknowledged(ack.message_id);
    await onConfirmed();
    intent?.complete();
    return { sent: true };
  }

  for (const alert of due) {
    if (remaining() < 2 * HTTP_TIMEOUT_MS) {
      summary.budgetExhausted = true;
      break;
    }
    const id = String(alert._id);
    const text = formatMessage(alert, { alertsUrl: config.alertsUrl });
    if (!options.send) {
      summary.items.push({ id, ruleId: alert.ruleId, preview: text });
      continue;
    }
    // Repair an overwritten Core receipt without sending a confirmed
    // notification twice. A later reminder has a higher notificationCount.
    const notificationCount = quarantine ? notificationNumber(alert) : undefined;
    const previous = state.relayed[id];
    const sentBefore = previous && (alert.ruleId === 'heavy_work_queue'
      || (notificationCount != null && previous.notificationCount === notificationCount));
    const outcome = sentBefore ? { sent: true } : await send('alert', id, notificationCount, text, async () => {
      state.relayed[id] = { ruleId: alert.ruleId, notificationCount, sentAt: new Date(now).toISOString() };
      saveState(config.stateFile, state);
      summary.sent += 1;
      const receipt = await recordDelivery(fetchImpl, coreUrl, id, { sent: true });
      if (quarantine && receipt?.status !== 'success') throw new Error('Missing Core delivery acknowledgement');
    });
    if (!outcome) continue;
    if (sentBefore || !outcome.sent) await recordDelivery(fetchImpl, coreUrl, id, outcome);
    summary.items.push({ id, ruleId: alert.ruleId, sent: outcome.sent, error: outcome.error || null });
  }

  // Resolution notices for alerts this relay posted. Held during quiet hours.
  const budget = Math.max(0, maxPerRun - due.length);
  let notices = 0;
  const justSent = new Set(due.map((alert) => String(alert._id)));
  for (const [id, tracked] of Object.entries(state.relayed)) {
    if (justSent.has(id) || quarantine?.held('resolution', id, tracked.notificationCount)
        || quarantine?.held('alert', id, tracked.notificationCount)) continue;
    if (now - Date.parse(tracked.sentAt) > RESOLUTION_WATCH_MS) {
      delete state.relayed[id];
      stateChanged = true;
      continue;
    }
    if (quiet || notices >= budget) continue;
    if (summary.budgetExhausted || remaining() < 2 * HTTP_TIMEOUT_MS) {
      summary.budgetExhausted = true;
      break;
    }
    let alert;
    try {
      alert = (await requestJson(fetchImpl, 'GET', `${coreUrl}/api/alerts/${encodeURIComponent(id)}`))?.data?.alert;
    } catch (err) {
      if (/HTTP 404/.test(err.message)) {
        delete state.relayed[id];
        stateChanged = true;
      }
      continue;
    }
    if (!alert || alert.status !== 'resolved') continue;
    if (alert.resolution?.resolutionMethod === 'ops-watch-superseded' ||
        (alert.resolution?.resolutionMethod === 'queue-expiry-cancelled-historical' &&
         alert.ruleId === 'heavy_work_queue' && alert.severity === 'warning' &&
         alert.context?.additionalData?.state === 'expired' &&
         alert.resolution?.resolvedBy === 'core-queue-cancellation')) {
      delete state.relayed[id];
      stateChanged = true;
      continue;
    }
    const text = formatResolution(alert);
    notices += 1;
    if (!options.send) {
      summary.items.push({ id, ruleId: alert.ruleId, preview: text });
      continue;
    }
    const outcome = await send('resolution', id, tracked.notificationCount, text, () => {
      summary.resolved += 1;
      delete state.relayed[id];
      saveState(config.stateFile, state);
    });
    if (outcome && !outcome.sent) summary.items.push({ id, ruleId: alert.ruleId, ...outcome });
  }

  if (options.send && stateChanged) saveState(config.stateFile, state);
  if (quarantine) {
    summary.quarantined = quarantine.size;
    if (options.send && summary.failed === 0) quarantine.finish();
  }
  return summary;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const summary = await run(options);
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (summary.mode === 'create-topic') {
    console.log(`Created forum topic "${summary.name}" with id ${summary.topicId}`);
  } else {
    console.log(`Alert Telegram relay (${summary.mode}): ${summary.active} active, ${summary.due} due, ${summary.sent} sent, ${summary.resolved} resolved, ${summary.failed} failed${summary.quiet ? ' (quiet hours)' : ''}`);
    if (summary.budgetExhausted) console.warn('Time budget exhausted. Unattempted messages remain eligible.');
    if (summary.quarantined) console.warn(`Telegram messages held for review: ${summary.quarantined}`);
    for (const item of summary.items) {
      if (item.quarantined) {
        console.warn(`QUARANTINED ${item.kind} ${item.id}`);
        continue;
      }
      if (item.preview) console.log(`--- ${item.ruleId} ${item.id}\n${item.preview}`);
      else if (!item.sent) console.log(`FAILED ${item.ruleId} ${item.id}: ${item.error}`);
    }
  }
  return summary.failed > 0 ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`Alert Telegram relay failed: ${err.message}`);
    process.exitCode = failureExitCode(err);
  });
}

module.exports = {
  formatMessage,
  formatResolution,
  inQuietHours,
  parseArgs,
  readToken,
  redact,
  run,
  selectDue,
  telegramCall,
  validateConfig,
};

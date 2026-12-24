'use strict';

const { numberAt } = require('./math-scene');
const { TOOL, callTool } = require('./family-timer-tool');

const timer = '(?:(?:la|le|une|un|the|a) )?(?:minuterie|minuteur|chrono(?:metre)?|(?:kitchen )?timer)(?: de (?:la )?cuisine)?';
const start = new RegExp('^(?:(?:mets(?: moi)?|pars|demarre|lance|regle|set|start|'
  + '(?:peux tu|pourrais tu|tu peux) (?:mettre|partir|demarrer|lancer|regler)|(?:can|could) you (?:start|set)) )?'
  + timer + '(?:(?: de| pour| for)? (.+))?$');
const add = new RegExp(`^(?:ajoute|rajoute|add) (.+) (?:a|to) ${timer}$`);
const extend = new RegExp(`^(?:prolonge|extend) ${timer} (?:de|by) (.+)$`);
const cancel = new RegExp(`^(?:arrete|annule|stop|cancel) ${timer}$`);
const status = new RegExp('^(?:(?:combien(?: de temps)? (?:il reste|reste|reste t il)|temps restant) (?:sur|a)'
  + '|(?:how much time (?:is )?left on)|(?:check|statut de)) ' + timer + '$');
const scales = new Map([
  ...['h', 'heure', 'heures', 'hour', 'hours'].map(unit => [unit, 3600]),
  ...['m', 'min', 'minute', 'minutes'].map(unit => [unit, 60]),
  ...['s', 'sec', 'seconde', 'secondes', 'second', 'seconds'].map(unit => [unit, 1])
]);

function duration(text) {
  const words = text.replace(/(\d)(?=[a-z])/g, '$1 ').split(' ');
  let seconds = 0;
  let previousScale = Infinity;
  for (let index = 0; index < words.length;) {
    const token = words[index];
    const number = /^\d{1,6}$/.test(token) ? { value: Number(token), next: index + 1 } : numberAt(words, index);
    const scale = scales.get(words[number?.next]);
    if (!scale || scale >= previousScale) return null;
    seconds += number.value * scale;
    previousScale = scale;
    index = number.next + 1;
    if (words[index] === 'et' || words[index] === 'and') {
      index++;
      if (index === words.length) return null;
    }
  }
  return seconds;
}

// Only a standalone command naming the kitchen timer reaches the write path.
function commandFor(text) {
  const input = String(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, ' ').replace(/(?<=[a-z])-(?=[a-z])/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/[.!?]+$/, '').trim().replace(/^(?:(?:hey|eille|ok|salut) )?(?:nestor|super ?dad)[, ]+/, '')
    .replace(/^please /, '').replace(/[,.]? (?:s il (?:te|vous) plait|stp|svp|merci|please)$/, '');
  if (cancel.test(input)) return { action: 'cancel' };
  if (status.test(input)) return { action: 'status' };
  const starting = start.exec(input);
  const adjustment = starting ? null : add.exec(input) || extend.exec(input);
  const match = starting || adjustment;
  if (!match) return null;
  if (!match[1]) return { action: 'start' };
  const seconds = duration(match[1]);
  return seconds === null ? null : { action: starting ? 'start' : 'extend', seconds };
}

function prepareTimerReply(text, session, entry, service) {
  const command = commandFor(text);
  if (!command) return null;
  return async (language, onTimer) => {
    const { isError, structuredContent: result } = await callTool(command, {
      service, language, surface: 'personal', signal: entry.abort.signal,
      requestId: session.sessionId + ':' + (entry.clientTurnId || entry.imageTurnId)
    });
    if (result.timer) onTimer(result.timer);
    const authority = 'core.kitchen-timer';
    return {
      text: result.text,
      metadata: { model: 'agentx-status', routingSource: authority },
      continuity: { status: 'not-required', source: authority },
      tools: { authority, status: 'observed', receipts: [{
        tool: TOOL.name, status: isError ? 'failed' : 'completed',
        outcome: result.outcome || 'unavailable'
      }] }
    };
  };
}

module.exports = { prepareTimerReply, asksStatus: text => commandFor(text)?.action === 'status' };

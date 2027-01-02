'use strict';

// A tour can introduce a count in prose, long after a previous observation.
// Keep the native journal intact. Compose the affected sentences once, before
// streaming the same text to the speech, written and saved answer channels.
const topic = /\b(?:disk ?x|iss tracker)\b/;
const visit = /\b(?:visite[rz]?|tour|montre|guide|presente|explique|decris|show|walk|overview|bilan|etat|status|point sur|agent ?x)\b/;
const devices = /\b(?:appareils?|peripheriques?|devices?)\b/i;
const work = /\b(?:taches?|tasks?|jobs?)\b/i;
const pipeline = /\b(?:pipeline|terminees?|fermees?|bloquees?|en file|en revue|queued|closed|completed|blocked)\b/i;
const figure = /[\p{N}〇零一二三四五六七八九十百千万]|\b(?:zero|(?:aucun|aucune|no|une? seule?|one single)(?= (?:appareil|peripherique|device|tache|task|job)\b)|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze|quinze|seize|vingts?|trente|quarante|cinquante|soixante|cents?|mille|two|three|four|five|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/iu;
const fold = text => String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function applies(text, continuing = false) {
  const s = fold(text);
  if (require('../../src/services/voice/presentation').readingRequested(text)
      || /\b(?:poeme|poem|roman|fiction|traduis|translate|exemple|example)\b/.test(s)) return false;
  const quantity = /\b(?:combien|how many|decompte|nombre|count|total|chiffres?|numbers?)\b/.test(s);
  return /\becosysteme?\b/.test(s) || topic.test(s) && (visit.test(s) || quantity)
    || (quantity || visit.test(s)) && (devices.test(s) && /\b(?:reseau|network|en ligne|online|inventory|inventaire)\b/.test(s)
      || /\bpipeline\b/.test(s))
    || continuing && (quantity || devices.test(s) || work.test(s) || pipeline.test(s)
      || /^(?:et |ensuite|continue|poursuis|suivant|go on|next|what about |and )/.test(s));
}

function networkReading(data, en) {
  if (!data) return en ? 'I can’t confirm the device count.' : 'Je ne peux pas confirmer le nombre d’appareils.';
  const { total, online, stale, partial } = data;
  if (en) return (stale ? 'The outdated scan' : 'The network scan') + (partial ? ' with partial coverage' : '')
    + ' recorded ' + online + ' online out of ' + total + (total === 1 ? ' device.' : ' devices.');
  return (stale ? 'L’ancien relevé réseau' : 'Le relevé réseau') + (partial ? ' à couverture partielle' : '')
    + ' indiquait ' + online + ' en ligne sur ' + total + ' appareil' + (total === 1 ? '' : 's') + '.';
}

function pipelineReading(data, en) {
  if (!data) return en ? 'I can’t confirm the Pipeline counts.' : 'Je ne peux pas confirmer les chiffres du Pipeline.';
  const { queued, in_progress: running, review, blocked, done, partial } = data;
  if (en) return (partial ? 'The partial Pipeline sample' : 'The Pipeline across all scopes')
    + ' recorded ' + queued + ' queued, ' + running + ' running, ' + review + ' in review, ' + blocked + ' blocked and ' + done + ' completed.';
  const plural = n => n === 1 ? '' : 's';
  return (partial ? 'Le relevé partiel du Pipeline' : 'Le relevé global du Pipeline')
    + ' indiquait ' + queued + ' tâche' + plural(queued) + ' en attente, ' + running + ' en cours, ' + review + ' en revue, '
    + blocked + ' bloquée' + plural(blocked) + ' et ' + done + ' terminée' + plural(done) + '.';
}

function domains(sentence) {
  const s = fold(sentence);
  // In a guide, “sélectionne un appareil” is an instruction. A lone
  // article is a quantity only in an actual inventory assertion.
  if (!figure.test(s) && !/\b(?:compte|indique|affiche|detecte|il y a|there is|reports|shows) (?:une?|one) (?:appareil|peripherique|device|tache|task|job)\b/.test(s)) return [];
  const kinds = [];
  if (devices.test(s) || /\breseau\b.*\ben ligne\b|\bnetwork\b.*\bonline\b/.test(s)) kinds.push('network_devices');
  const status = /\b(?:actives?|terminees?|done|completed|queued|blocked|bloquees?|en cours|en attente|in progress)\b/.test(s);
  if (work.test(s) && (pipeline.test(s) || status) || /\bpipeline\b/.test(s) && status) kinds.push('ecosystem_snapshot');
  return kinds;
}

// Include a delimiter with early speech so the listener need not wait for
// the next sentence (or a slow tool) before hearing a completed opening.
const boundary = /(?<=[.!?]\s)|(?<=\n)/;
function compose(text, facts, language) {
  const shown = new Set();
  // Preserve the presentation protocol and non-prose payloads, including
  // page selectors such as "pipeline task=1234" and private tokens.
  let opaque = false;
  function sentence(value) {
    const kinds = domains(value);
    if (!kinds.length) return value;
    const readings = kinds.filter(k => !shown.has(k)).map(k => {
      shown.add(k);
      return (k === 'network_devices' ? networkReading : pipelineReading)(facts?.[k], language === 'en');
    });
    return value.match(/^\s*/)[0] + readings.join(' ') + value.match(/\s*$/)[0];
  }
  return text.split(/(<[^<>]*>)/).map((part, index) => {
    if (index % 2) {
      if (/^<show\b/i.test(part)) opaque = /\bkind\s*=\s*"(?:page|secret|link|image|math|code|consult)"/i.test(part);
      if (/^<\/show\s*>/i.test(part)) opaque = false;
      return part;
    }
    return opaque ? part : part.split(boundary).map(sentence).join('');
  }).join('');
}

async function narrate(request, run) {
  if (request.session?.scopeId !== 'personal' || request.session?.packId !== 'personal_operator'
      || request.session.llmx || request.attachments?.length
      || !applies(request.text, !!request.session.hermesRuntime?.ecosystemNarration)) return run(request);
  const language = request.speechLanguage === 'en' || (!request.speechLanguage
    && /\b(?:the|our|how many|give me|show me)\b/i.test(request.text)) ? 'en' : 'fr';
  let pending = '', held = false;
  function release(sentence) {
    if (sentence.includes('<') || domains(sentence).length) return false;
    request.onDelta?.(sentence);
    return true;
  }
  const result = await run({ ...request, ecosystemNarration: language,
    onActivity: request.onActivity && (event => {
      if (!held && pending && event.kind === 'interim' && !request.signal?.aborted) {
        if (release(pending)) pending = '';
        else held = true;
      }
      request.onActivity(event);
    }),
    onDelta(delta) {
      if (!delta || request.signal?.aborted) return;
      pending += delta;
      if (held || !/\s/.test(delta)) return;
      // Wait for an entire assertion, even when a number spans many tokens.
      // Stop rescanning large unpunctuated content and preserve block order.
      if (pending.length > 4096) { held = true; return; }
      const parts = pending.split(boundary);
      pending = parts.pop();
      for (let i = 0; i < parts.length; i++) {
        if (!release(parts[i])) {
          held = true;
          pending = parts.slice(i).join('') + pending;
          break;
        }
      }
    }
  });
  const project = value => compose(value, result.ecosystemCounts, language);
  if (pending && !request.signal?.aborted) request.onDelta?.(project(pending));
  const text = project(result.text || '');
  if (text === result.text) return result;
  // Retain private, non-enumerable media tickets without making them public.
  return Object.create(Object.getPrototypeOf(result), { ...Object.getOwnPropertyDescriptors(result), text: { value: text, enumerable: true } });
}

module.exports = { applies, compose, narrate };

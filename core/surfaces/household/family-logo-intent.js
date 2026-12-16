'use strict';

// Parse only named compositions. A single manual sticker stays with the Family
// picker. No catalogue read takes place until the caller has checked the turn.
const fold = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const key = value => fold(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const draw = /^(?:dessine|(?:cree|genere|fais) (?:moi )?(?:une? )?(?:(?:beau|belle|joli|jolie) )?(?:dessin|image|illustration)|(?:peux|pourrais) tu (?:me )?(?:dessiner|creer|generer|faire)|(?:please )?(?:draw|create|generate)|(?:can|could) you (?:please )?(?:draw|create|generate)) /;
const placement = /^(?:(?:peux tu|pourrais tu|can you|could you|please) )?(?:ajoute|ajouter|colle|coller|place|placer|pose|poser|mets|mettre|utilise|utiliser|add|put|stick|use) /;
const mark = /\b(?:logos?|ecussons?|autocollants?|stickers?|emblemes?|badges?)\b/;
const rink = /\b(?:patinoire(?: de hockey)?|rink|arena(?: de hockey)?)\b/;
const versus = /\b(?:vs|versus|contre|against)\b/;
const ice = / (?:sur (?:la )?glace|on (?:the )?ice)\b/;
const boards = / (?:sur (?:les |la )?bandes?|on (?:the )?(?:rink )?(?:boards?|dasher boards))$/;
const separator = /^(?:, ?)?(?:(?:et|and|avec|with) )?/;
const article = /^(?:du|de la|de l|des|de|d|les|le|la|l|the|of the|of|for the|for) /;
const prefix = /^(?:(?:les|le|la|des|un|une|the|a|our|nos) )?(?:(?:team|sponsor|club) )?(?:logos?|ecussons?|autocollants?|stickers?|emblemes?|badges?|ceux|celles) /;
const suffix = / (?:as (?:a |the )?)?(?:logos?|stickers?|badges?|autocollants?)$/;
const split = / (?:, |et |and )/g;
const limits = { team: 2, board: 4, badge: 8 };

function parse(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 240 || /[\n\r<>;:]/.test(text)) return null;
  // Keep offsets to return the original drawing subject, accents included.
  const tokens = [...text.matchAll(/[\p{L}\p{N}\p{M}]+|[,&+]/gu)];
  const phrase = tokens.map(([word]) => fold(word).replace(/[&+]/, 'and')).join(' ')
    .replace(/ (?:, )?(?:s il te plait|svp|please)$/, '');
  if (/\b(?:pas|sans|sauf|jamais|aucune?|except|without|don t|do not|not|never|no|photos?|galerie|gallery|albums?|immich|shopping|courses|liste|list|puis|then|ensuite)\b/.test(phrase)
      || /\b(?:et|and) (?:donne|montre|dessine|cree|genere|ouvre|ajoute|cherche|explique|draw|show|add|find|open|give|explain)\b/.test(phrase)) return null;
  const action = draw.test(phrase) ? 'draw' : 'place';
  const command = phrase.replace(/^(?:hey |ok )?nestor (?:, )?/, '');
  if (action === 'place' && !placement.test(command)) return null;
  let body = action === 'place' ? command.replace(placement, '')
    .replace(/ (?:sur|dans|on|to) (?:mon|ma|le|la|ce|cette|my|the|this) (?:dessin|image|affiche|drawing|picture|poster)$/, '') : phrase;
  const matchup = rink.test(body) && versus.test(body) && !/\b(?:contre les bandes|against the boards)\b/.test(body);
  if (!mark.test(body) && !matchup && !(boards.test(body) && / (?:et|and|,) /.test(body))) return null;
  let sceneText = '';
  if (action === 'draw') {
    // The last "with" before the matchup starts the artwork request. Keep
    // earlier scene details such as "a castle with a moat".
    const before = matchup ? body.split(versus)[0] : ice.test(body) && boards.test(body) ? body.split(ice)[0] : body;
    const lead = [...before.matchAll(/ (?:avec|with) /g)].at(-1);
    const venue = !lead && (matchup || ice.test(body) || boards.test(body)) && rink.exec(before);
    const offset = lead ? lead.index : venue ? venue.index + venue[0].length : 0;
    if (!offset) return null;
    const end = before.slice(0, offset).trim().split(' ').length;
    if (end < 2 || !tokens[end]) return null;
    sceneText = text.slice(0, tokens[end].index).replace(/[\s,]+$/, '');
    body = body.slice(offset).trim().replace(separator, '');
  }
  const hasBoards = boards.test(body), hasIce = ice.test(body);
  const hockey = hasBoards || hasIce || matchup;
  if (!hockey && !mark.test(body)) return null;
  if (action === 'place' && !hockey) {
    const multiple = /\b(?:logos|ecussons|autocollants|stickers|emblemes|badges)\b/.test(body) || mark.test(body.replace(mark, ''));
    if (!multiple || !/ (?:,|et|and) /.test(body)) return null;
  }
  const groups = [];
  if (hasBoards) body = body.replace(boards, '');
  if (hasIce) {
    const [teams, sponsors, trailing] = body.split(ice);
    if (trailing !== undefined) return null;
    groups.push({ role: 'team', names: teams });
    if (sponsors) groups.push({ role: 'board', names: sponsors.trim().replace(separator, '') });
  } else if (versus.test(body) && hockey) {
    const division = versus.exec(body);
    const right = division.index + division[0].length;
    const opponent = body.slice(right);
    const sponsors = / (?:, )?(?:avec|with) /.exec(opponent)
      || (hasBoards && / (?:, |et |and )/.exec(opponent));
    groups.push({ role: 'team', names: sponsors ? body.slice(0, right + sponsors.index) : body });
    if (sponsors) groups.push({ role: 'board', names: opponent.slice(sponsors.index).trim().replace(separator, '') });
  } else groups.push({ role: hasBoards ? 'board' : 'badge', names: body });
  return { action, sceneText, layout: hockey ? 'rink' : 'frame', groups };
}

function candidate(text) { return parse(text)?.action || null; }

function index(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row.uses && !row.uses.includes('sticker')) continue;
    if (!row.id || typeof row.id !== 'string' || !Number.isSafeInteger(row.version) || row.version < 1) throw Error('Invalid share');
    for (const text of [row.name, ...(row.aliases || [])]) {
      const label = key(text);
      if (!map.has(label)) map.set(label, new Map());
      map.get(label).set(row.id, row);
    }
  }
  return map;
}

// Try whole names first, including conjunctions within a name. Only remove
// grammatical wrappers when no exact name or alias matches the phrase.
function lookup(map, value) {
  const phrase = key(value);
  const plain = phrase.replace(prefix, '');
  for (const option of [phrase, phrase.replace(article, ''), plain, plain.replace(article, '')]) {
    const hits = map.get(option) || map.get(option.replace(suffix, ''));
    if (hits) return hits;
  }
}

async function resolve(text, service) {
  const request = parse(text);
  if (!request) return null;
  let map;
  try {
    const library = service || require('../../src/services/images/familyVisuals');
    map = index(await library.list('sticker'));
  } catch { return { error: 'unavailable' }; }
  const { action, sceneText, layout, groups } = request;
  const items = [];
  for (const { role, names } of groups) {
    const parts = role === 'team' ? names.split(versus) : [names];
    let count = 0;
    for (let rest of parts) {
      rest = rest.trim().replace(/ ,$/, '');
      if (!rest) return { error: 'missing' };
      while (rest) {
        let hits = lookup(map, rest), next = '';
        if (!hits) {
          for (const match of [...rest.matchAll(split)].reverse()) {
            hits = lookup(map, rest.slice(0, match.index));
            if (hits) {
              next = rest.slice(match.index + match[0].length).replace(separator, '');
              if (!next) return { error: 'missing' };
              break;
            }
          }
        }
        if (!hits) return { error: 'missing' };
        if (hits.size !== 1) return { error: 'ambiguous' };
        const [{ id, version }] = hits.values();
        if (++count > limits[role] || items.length >= 8) return { error: 'limit' };
        items.push({ id, version, role });
        rest = next;
      }
    }
  }
  return { action, sceneText, plan: { layout, items } };
}

module.exports = { candidate, resolve };

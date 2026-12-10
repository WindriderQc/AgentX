'use strict';

// Matching a child's spoken "I finished ..." to one open chore.
//
// Pure and deterministic: the words are compared with the chore titles and the
// children's names the Kids Room already shows. The answer is exactly one
// chore of one child, a question between named candidates, or nothing. A tie
// is never broken by guessing, and doubt (a question, a negation, an
// intention, a chore only started) leaves the words to the conversation.

// Words that say something is done, on normalized text (no accents, apostrophes as spaces).
const CLAIM = new RegExp('\\b(?:'
  + '(?:j ai|on a|a|as|avons|ont) (?:deja |tout |bien |enfin |vraiment )*(?:fini|termine|complete|fait|mis|(?![a-z]*re\\b)[a-z]{3,}(?:e|ee|es|i|u|is|it))'
  + '|c est (?:deja |tout |bien )*(?:fait|fini|termine|regle|coche)'
  + '|(?:est|sont) (?:deja |tout |bien )*(?:fait|fini|termine|range|propre)'
  + '|coche|cocher|cochez'
  + '|(?:i|we|he|she) (?:have |has |ve |already |just )*(?:finished|did|done|completed|made|fed|put|took|[a-z]{3,}ed)'
  + '|(?:i m|i am|we re|we are|it s|it is|is|are|all) (?:already |all )*(?:done|finished)'
  + '|check (?:off|it|that)|tick'
  + ')\\b');

// Words that put the claim in doubt: negation, question, intention, a chore only begun.
const DOUBT = new RegExp('\\b(?:'
  + 'pas|plus|jamais|rien|presque|bientot|commence|commencee|debute|essaye|essaie|oublie|oubliee|vais|vas|allons|veux|veut|voudrais|dois|doit|faut|envie|besoin|peux|peut'
  + '|pourquoi|comment|quand|combien|est ce|quoi|si|demain|tantot|plus tard'
  + '|not|no|never|almost|nearly|started|start|begin|began|trying|tried|try|forgot|forget|will|going|gonna|want|wants|need|needs|should|can|could'
  + '|how|why|when|what|if|did i|have i|do i|didn t|haven t|hasn t|don t|isn t|aren t|later|tomorrow'
  + ')\\b');

// Words that carry no chore: articles, pronouns, the claim itself and filler.
const STOP = new Set(('a ai as au aux avec avons c ce ces cette d dans de des du elle en est et il j je l la le les leur m ma mes moi mon n ne nos notre on ont ou pour qu que qui s sa ses son sont sur t ta tes toi ton tu un une va y '
  + 'deja tout toute tous bien enfin vraiment fini finie finis finies finir termine terminee terminees terminer complete completee fait faite faits faites faire fais coche cocher cochez tache taches corvee corvees '
  + 'nestor hey eille ok oui non salut merci svp stp plait papa maman '
  + 'the an and at for i in is it me my of on our that this to we you your he she his her am are was be has have ve did do done finished finish completed already just all task tasks chore chores check tick off please dad mom').split(' '));

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function words(text) { return normalize(text).split(' ').filter(Boolean); }

// A crude shared stem so "rangé", "ranger" and "range" meet, like "dents" and "dent".
function stem(word) {
  for (const ending of ['ing', 'ed', 'er', 'ez', 'ee', 'es', 'ir', 'e', 's', 'i']) {
    if (word.length - ending.length >= 3 && word.endsWith(ending)) return word.slice(0, -ending.length);
  }
  return word;
}

function contentStems(text) {
  return new Set(words(text).filter(word => !STOP.has(word) && word.length > 1).map(stem));
}

/** True when the words plainly say something is done. Alone it never checks anything. */
function claimsCompletion(text) {
  // The preposition "à" is not the auxiliary "a": "aide-moi à faire…" claims nothing.
  const plain = normalize(String(text || '').replace(/(?<!\p{L})à(?!\p{L})/giu, ' '));
  return !String(text || '').includes('?') && CLAIM.test(plain) && !DOUBT.test(plain);
}

/** The children whose display name is said in the text. */
function namedChildren(text, profiles) {
  const said = new Set(words(text));
  return profiles.filter(profile => {
    const name = words(profile.displayName);
    return name.length > 0 && name.every(part => said.has(part));
  });
}

function candidatesFrom(rooms) {
  return rooms.flatMap(({ profile, room }) => [
    ...(room?.available || []).map(chore => ({ chore, waiting: false })),
    ...(room?.waiting || []).map(chore => ({ chore, waiting: true }))
  ].map(({ chore, waiting }) => ({ profileId: profile.id, child: profile.displayName || profile.id,
    ref: String(chore.id), title: String(chore.title || ''), waiting })));
}

/**
 * The candidates the words point at, best first and tied.
 * A said name keeps only that child's chores. Among them the chore sharing the
 * most title words wins, and a title said in full beats a title said in part.
 */
function pointedAt(text, pool, profiles, { nameAlone = false } = {}) {
  const named = namedChildren(text, profiles);
  const names = new Set(profiles.flatMap(profile => words(profile.displayName).map(stem)));
  const kept = named.length ? pool.filter(candidate => named.some(profile => profile.id === candidate.profileId)) : pool;
  const said = contentStems(text);
  const scored = kept.map(candidate => {
    const title = [...contentStems(candidate.title)].filter(part => !names.has(part));
    const shared = title.filter(part => said.has(part)).length;
    return { candidate, score: shared ? shared + (shared === title.length ? 0.5 : 0) : 0 };
  });
  const best = Math.max(0, ...scored.map(row => row.score));
  if (best > 0) return scored.filter(row => row.score === best).map(row => row.candidate);
  // The answer to "who?" may be a name alone: that child's candidates stand.
  return nameAlone && named.length ? kept : [];
}

/**
 * Resolve the words against the chores on the board.
 *
 * rooms: [{ profile: { id, displayName }, room: { available, waiting } }].
 * pending: the candidates of the question asked on the preceding turn
 * ([{ profileId, ref }]). Its answer needs no completion words, but it must
 * settle on one candidate; otherwise the words are read as a fresh request.
 *
 * Returns null (nothing to do here), { outcome: 'check', candidate } or
 * { outcome: 'ask', about: 'child' | 'chore', candidates }.
 */
function resolveCheckIn({ text, rooms = [], pending = null }) {
  const profiles = rooms.map(entry => entry.profile);
  const all = candidatesFrom(rooms);
  if (Array.isArray(pending) && pending.length) {
    const asked = all.filter(candidate => pending.some(row => row.profileId === candidate.profileId && String(row.ref) === candidate.ref));
    const answer = pointedAt(text, asked, profiles, { nameAlone: true });
    if (answer.length === 1) return { outcome: 'check', candidate: answer[0] };
  }
  if (!claimsCompletion(text)) return null;
  const matched = pointedAt(text, all, profiles);
  if (!matched.length) return null;
  if (matched.length === 1) return { outcome: 'check', candidate: matched[0] };
  const children = new Set(matched.map(candidate => candidate.profileId));
  return { outcome: 'ask', about: children.size > 1 ? 'child' : 'chore', candidates: matched.slice(0, 6) };
}

module.exports = { claimsCompletion, namedChildren, resolveCheckIn };

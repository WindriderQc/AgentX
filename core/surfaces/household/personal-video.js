'use strict';

const { resolveYoutubeVideos } = require('../../src/services/youtubeVideo');

// Standalone shortcuts only. Other phrasings go through the normal model
// turn with video-tools. Never parse an assistant reply as a user command.
const action = /^(?:(?:montre|affiche|mets?|lance|joue|trouve|cherche|ouvre)(?:[- ]moi)?|fais(?:[- ]moi)? jouer|(?:je veux|je voudrais|j['’]aimerais) (?:voir|regarder|(?:faire )?jouer)|(?:(?:can|could|would) you )?(?:show(?: me)?|find(?: me)?|play|open|put on)) /i;
const question = /^(?:est[- ]ce que )?(?:(?:peux|pourrais|voudrais|veux|sais)[- ]tu|tu (?:peux|pourrais|voudrais|veux|sais)|(?:es[- ]tu|tu es) capable de|(?:as[- ]tu|tu as) la capacit[ée] de) (?:bien )?(?:me )?(?:montrer|afficher|mettre|lancer|lire|(?:faire )?jouer|trouver|chercher|ouvrir) /i;
const noTopic = /^(?:(?:une?|la|des|les|a|the|some) )?(?:youtube )?vid[ée]os?(?: (?:sur |on )?youtube)?$|^(?:sur |on )?youtube$/i;
const latestFr = /^(?:la |les )?(?:(?:derni[èe]res?|plus r[ée]centes?) vid[ée]os?|vid[ée]os? (?:la |les )?plus r[ée]centes?)(?: (?:sur )?youtube)? (?:de (?:la cha[iî]ne )?|d['’])/i;
const latestEn = /^(?:the )?(?:latest|newest|most recent) (?:youtube )?videos? (?:from|by|on) /i;
const video = /^(?:(?:une?|la|cette|des|les|quelques|plusieurs|a|the|this|some) )?(?:liste de |list of )?(?:youtube )?vid[eé]os?(?: possibles?)?(?: (?:sur |on )?youtube)?(?: (?:sur|de|pour|qui montrent|qui montre|about|on|of|showing))?\s+/i;
const youtube = /^(?:(?:sur|on) )?youtube\s+/i;
const fullStart = /^(?:en |in )?(?:plein [eé]cran|full ?screen) /i;
const fullEnd = /(?:^| )(?:en |in )?(?:plein [eé]cran|full ?screen)$/i;
const direct = /^https:\/\/(?:(?:www\.|m\.)?youtube(?:-nocookie)?\.com|youtu\.be)\/\S+$/i;

function videoIntent(text) {
  let input = text.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim()
    .replace(/^(?:(?:hey|eille|ok|salut) )?nestor[, ]+/i, '').replace(/^please /i, '')
    .replace(/[, ]+(?:s['’ ]il (?:te|vous) pla[iî]t|svp|stp|please)$/i, '');
  const command = action.exec(input) || question.exec(input);
  if (command) input = input.slice(command[0].length);
  let full = fullStart.test(input) || fullEnd.test(input);
  input = input.replace(fullStart, '').replace(fullEnd, '').trim();
  if (direct.test(input)) return { input, full };
  if (!command) return null;
  if (noTopic.test(input)) return { help: true };
  // A spoken request can place the platform before the video or after it.
  const platform = youtube.exec(input);
  const trailing = / (?:sur|on) youtube$/i;
  const named = platform || trailing.test(input);
  input = input.slice(platform?.[0].length || 0).replace(trailing, '').trim();
  if (platform && noTopic.test(input)) return { help: true };
  const recent = latestFr.exec(input) || latestEn.exec(input);
  const subject = recent || video.exec(input);
  if (!subject && !named) return null;
  input = input.slice(subject?.[0].length || 0).trim();
  if (fullStart.test(input)) {
    full = true;
    input = input.replace(fullStart, '').replace(/^(?:sur|de|pour|about|on|of) /i, '');
  }
  if (!recent && direct.test(input)) return { input, full };
  // A shortcut can send its topic to a public service immediately. Keep
  // clauses, quotations, dictation repairs and combined requests for the
  // model to interpret before any external search.
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’+-]{0,199}$/u.test(input)) return null;
  // Speech recognition may omit punctuation between clauses. Uncertainty
  // only declines the shortcut. The complete turn keeps the search tool.
  if (/\b(?:et|and|mais|but|euh|non|no|never|forget|oublie|laisse|annule|cancel)\b/i.test(input)) return null;
  if (/^(?:youtube|sur|de|pour|about|on|of|une? vid[eé]o|a video|possibles?)$/i.test(input)
    || /^(?:(?:num[eé]ro|number) )?(?:[1-9]|une?|deux|trois|quatre|cinq|one|two|three|four|five)$/i.test(input)
    || /(?:^|\s)(?:mes|nos|ma|mon|notre|my|our)\s/i.test(input)) return null;
  return { input, full, ...(recent && { recentChannel: true }) };
}

function videoRequest(text) {
  const request = videoIntent(text);
  return request?.help ? null : request;
}

function prepareVideoReply(text, { env, signal }) {
  const request = videoIntent(text);
  if (!request) return null;
  return async language => {
    const authority = 'core.youtube';
    const en = language === 'en';
    const metadata = { model: 'agentx-status', routingSource: authority };
    const continuity = { status: 'not-required', source: authority };
    if (request.help) return {
      text: en ? 'Yes, I can play YouTube videos here. Say “Show me a video about volcanoes”, then “Play the first one”. What would you like to watch?'
        : 'Oui, je peux lire des vidéos YouTube ici. Dis par exemple « Montre-moi une vidéo sur les volcans », puis « Joue la première ». Que veux-tu voir ?',
      metadata, continuity, tools: { authority, status: 'observed', receipts: [] }
    };
    let missedVideoTopic;
    const choices = await resolveYoutubeVideos(request.input, { env, language, signal, recentChannel: request.recentChannel,
      onTopicMiss: query => { missedVideoTopic = query; } });
    const [result] = choices;
    const linked = direct.test(request.input);
    let reply;
    if (request.recentChannel && !result) reply = en
      ? 'I couldn’t find a recent video from that channel. Can you give me its exact name or a YouTube video link?'
      : 'Je n’ai pas trouvé de vidéo récente de cette chaîne. Peux-tu préciser son nom ou me donner un lien vers une vidéo YouTube ?';
    else if (!result) reply = en ? 'I couldn’t find a matching video. Try another topic or give me a YouTube link.'
      : 'Je n’ai pas trouvé de vidéo correspondante. Essaie avec d’autres mots ou donne-moi un lien YouTube.';
    else if (linked) reply = en ? 'Here’s a YouTube video. Press play to start.' : 'Voici une vidéo YouTube. Appuie sur Lecture pour la démarrer.';
    else if (request.recentChannel) {
      const one = choices.length === 1;
      reply = en
        ? (one ? 'I found one recent video. ' : 'I found recent videos. ')
          + 'I can’t confirm the latest upload. ' + (one ? 'Say “play the first one”.' : 'Which one should I play?')
        : (one ? 'J’ai trouvé une vidéo récente. ' : 'J’ai trouvé des vidéos récentes. ')
          + 'Je ne peux pas confirmer la toute dernière. ' + (one ? 'Dis « joue la première ».' : 'Laquelle veux-tu voir ?');
    } else if (choices.length === 1) reply = en ? 'One match. Tap the video or say “number one”.'
      : 'J’ai trouvé une vidéo. Touche son titre ou dis « numéro un ».';
    else reply = en ? 'Which video would you like? Tap a title or say its number.'
      : 'Laquelle veux-tu voir ? Touche son titre ou dis son numéro.';
    return {
      text: reply, missedVideoTopic,
      ...(result && { block: { id: 'b1', kind: 'video',
        ...(linked ? { title: result.title, body: 'https://www.youtube.com/watch?v=' + result.id }
          : { title: request.input, body: request.input, choices }),
        ...(request.full && { fullscreen: true }) } }),
      metadata, continuity,
      tools: { authority, status: 'observed', receipts: [{ tool: 'youtube_video', status: result ? 'completed' : 'failed',
        outcome: result ? 'resolved' : 'unavailable', browserApplied: false }] }
    };
  };
}

module.exports = { prepareVideoReply, videoRequest };

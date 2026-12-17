'use strict';

const { resolveYoutubeVideos } = require('../../src/services/youtubeVideo');

// Only a standalone personal request supplies a public search topic. Never
// turn model output, previous screen content or a conversation into a query.
const action = /^(?:(?:montre|affiche|mets?|lance|joue|trouve|cherche|ouvre)(?:[- ]moi)?|(?:peux[- ]tu|pourrais[- ]tu|tu peux) (?:me )?(?:montrer|afficher|mettre|lancer|jouer|trouver|chercher|ouvrir)|(?:je veux|j['’]aimerais) (?:voir|regarder)|(?:(?:can|could) you )?(?:show(?: me)?|find(?: me)?|play|open|put on))\s+/i;
const video = /^(?:(?:une?|la|cette|des|les|quelques|plusieurs|a|the|this|some) )?(?:liste de |list of )?(?:youtube )?vid[eé]os?(?: possibles?)?(?: (?:sur |on )?youtube)?(?: (?:sur|de|pour|qui montrent|qui montre|about|on|of|showing))?\s+/i;
const youtube = /^(?:(?:sur|on) )?youtube\s+/i;
const fullStart = /^(?:en |in )?(?:plein [eé]cran|full ?screen) /i;
const fullEnd = /(?:^| )(?:en |in )?(?:plein [eé]cran|full ?screen)$/i;
const direct = /^https:\/\/(?:(?:www\.|m\.)?youtube(?:-nocookie)?\.com|youtu\.be)\/\S+$/i;

function videoRequest(text) {
  let input = text.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim()
    .replace(/^(?:(?:hey|eille|ok|salut) )?nestor[, ]+/i, '').replace(/^please /i, '')
    .replace(/[, ]+(?:s['’ ]il (?:te|vous) pla[iî]t|svp|stp|please)$/i, '');
  const command = action.exec(input);
  if (command) input = input.slice(command[0].length);
  let full = fullStart.test(input) || fullEnd.test(input);
  input = input.replace(fullStart, '').replace(fullEnd, '').trim();
  if (direct.test(input)) return { input, full };
  if (!command) return null;
  const subject = video.exec(input) || youtube.exec(input);
  if (!subject && !/ (?:sur|on) youtube$/i.test(input)) return null;
  input = input.slice(subject?.[0].length || 0).replace(/ (?:sur|on) youtube$/i, '').trim();
  if (fullStart.test(input)) {
    full = true;
    input = input.replace(fullStart, '').replace(/^(?:sur|de|pour|about|on|of) /i, '');
  }
  if (direct.test(input)) return { input, full };
  if (!input || input.length > 200 || /^(?:youtube|sur|de|pour|about|on|of|une? vid[eé]o|a video|possibles?)$/i.test(input)
    || /^(?:(?:num[eé]ro|number) )?(?:[1-9]|une?|deux|trois|quatre|cinq|one|two|three|four|five)$/i.test(input)
    || /(?:^|\s)(?:mes|nos|ma|mon|notre|my|our)\s|\b(?:et|and) (?:dis|montre|explique|donne|r[eé]sume|ouvre|cherche|tell|show|explain|summarize|open)\b|https?:|[<>@]/i.test(input)) return null;
  return { input, full };
}

function prepareVideoReply(text, { env, signal }) {
  const request = videoRequest(text);
  if (!request) return null;
  return async language => {
    const choices = await resolveYoutubeVideos(request.input, { env, language, signal });
    const [result] = choices;
    const authority = 'core.youtube';
    const en = language === 'en';
    const linked = direct.test(request.input);
    let reply;
    if (!result) reply = en ? 'I couldn’t find a matching video. Try another topic or give me a YouTube link.'
      : 'Je n’ai pas trouvé de vidéo correspondante. Essaie avec d’autres mots ou donne-moi un lien YouTube.';
    else if (linked) reply = en ? 'Here’s a YouTube video. Press play to start.' : 'Voici une vidéo YouTube. Appuie sur Lecture pour la démarrer.';
    else if (choices.length === 1) reply = en ? 'One match. Tap the video or say “number one”.'
      : 'J’ai trouvé une vidéo. Touche son titre ou dis « numéro un ».';
    else reply = en ? 'Which video would you like? Tap a title or say its number.'
      : 'Laquelle veux-tu voir ? Touche son titre ou dis son numéro.';
    return {
      text: reply,
      ...(result && { block: { id: 'b1', kind: 'video',
        ...(linked ? { title: result.title, body: 'https://www.youtube.com/watch?v=' + result.id }
          : { title: request.input, body: request.input, choices }),
        ...(request.full && { fullscreen: true }) } }),
      metadata: { model: 'agentx-status', routingSource: authority },
      continuity: { status: 'not-required', source: authority },
      tools: { authority, status: 'observed', receipts: [{ tool: 'youtube_video', status: result ? 'completed' : 'failed',
        outcome: result ? 'resolved' : 'unavailable', browserApplied: false }] }
    };
  };
}

module.exports = { prepareVideoReply, videoRequest };

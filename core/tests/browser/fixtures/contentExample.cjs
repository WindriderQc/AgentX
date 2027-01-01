'use strict';

const { createReplyChannels } = require('../../../surfaces/household/reply-channels');
const { captureWritten } = require('../../../src/services/conversations/writtenPresentation');
const { generatedPersonas, snapshot } = require('../../../surfaces/household/persona-catalog');
const { createCatalog } = require('../../../public/js/screen-pages');

const names = ['Jumelles', 'Lampe rouge', 'Thermos', 'Carte du ciel', 'Boussole', 'Chaise pliante',
  'Batterie de secours', 'Gants', 'Couverture', 'Carnet', 'Crayon', 'Piles de rechange',
  'Veste chaude', 'Collation', 'Gourde', 'Trépied', 'Lentille de rechange', 'Trousse de premiers soins'];
const image = '<show kind="image" title="Les anneaux de Saturne" source="web">Saturne</show>';
const table = '<show kind="table" title="Choisir un site">| Critère | Belvédère | Clairière |\n|---|---|---|\n| Marche | 10 min | 25 min |\n| Horizon | Ouest | Sud |\n| Pollution lumineuse | Faible | Très faible |\n| Accès | Sentier | Piste |</show>';
const list = values => '<show kind="list" title="À emporter">' + values.map(v => '- ' + v).join('\n') + '</show>';
function example(family, { plain = false, voice = false } = {}) {
  const pages = createCatalog([family ? { id: 'iss', label: 'ISS', href: voice ? 'https://example.invalid/iss#passages' : '/scene/iss', mode: 'frame' }
    : { id: 'dad-day', label: 'Ma journée', href: '/dad/day', mode: 'frame' }]);
  const page = '<show kind="page">' + (family ? 'iss' : 'dad-day') + '</show>';
  const prompts = { liste: list(names), image, comparaison: table, page, ensemble: [list(names.slice(0, 6)), image, table, page].join(' ') };
  if (!family) {
    prompts.priorite = [table, page, image, list(names.slice(0, 6))].join(' ');
    prompts.inverse = [list(names.slice(0, 6)), page, table].join(' ');
    prompts.preparer = [list(names.slice(0, 6)), table].join(' ');
  }
  if (family && voice) prompts.passages = image + ' ' + page;
  if (plain) {
    prompts.liste = '<show kind="list" title="À emporter">' + names.join('\n') + '</show>';
    prompts.comparaison = '<show kind="table" title="Choisir un site">' + [
      'Critère | Belvédère | Clairière', 'Marche | 10 min depuis le stationnement | 25 min au bord de la rivière',
      'Horizon | Dégagé vers les collines à l’ouest | Vue au sud entre les sapins',
      'Pollution lumineuse | Faible sauf en début de soirée | Très faible', 'Accès | Sentier | Piste balisée en forêt'
    ].join('\n') + '</show>';
  }
  const replies = {};
  for (const [label, body] of Object.entries(prompts)) {
    const channels = createReplyChannels({ allowPages: true, pageCatalog: pages, family });
    channels.push('Voici la sortie. ' + body);
    const { say, display, written } = channels.end();
    for (const item of display) if (item.kind === 'image') {
      item.status = 'found';
      item.image = { url: '/api/voice-personas/' + (family ? 'family' : 'private') + '/visuals/file?name=saturn', sourceLabel: 'Illustration' };
    }
    const traceId = require('node:crypto').randomUUID();
    replies[label] = { traceId, display, reply: { text: say, language: 'fr' }, ...captureWritten({ draft: written, traceId }) };
  }
  return { replies, destinations: pages.entries, personas: generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 })) };
}
module.exports = { example };

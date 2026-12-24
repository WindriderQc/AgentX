'use strict';

// Only the existing failure destination gets this fixed message. No job logs,
// Gmail data, credentials or operator-supplied message are passed to Telegram.
const fs = require('node:fs');
const { validateConfig, readToken, telegramCall } = require('../alert-telegram-relay');

async function notify(settings, fetchImpl = fetch, reportId) {
  const config = validateConfig(settings);
  if (!config.topicId) throw new Error('A dedicated failure topic is required');
  const token = readToken(config.tokenFile, config.tokenPointer);
  if (reportId && !/^[a-z][a-z0-9-]{0,63}$/.test(reportId)) throw new Error('Invalid report identifier');
  const receipt = await telegramCall(fetchImpl, token, 'sendMessage', {
    chat_id: config.chatId,
    message_thread_id: Number(config.topicId),
    text: reportId
      ? `AgentX · Le rapport ${reportId} échoue à répétition. Vérifier les exécutions dans Automatisations.`
      : 'AgentX · La surveillance Gmail de la Secrétaire échoue à répétition. Vérifier les exécutions dans Automatisations.',
  });
  if (!receipt?.message_id) throw new Error('Unconfirmed delivery');
}

if (require.main === module) {
  Promise.resolve().then(() => notify(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), fetch, process.argv[3]))
    .catch(() => { process.exitCode = 1; });
}

module.exports = { notify };

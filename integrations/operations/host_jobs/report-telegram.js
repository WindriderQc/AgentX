'use strict';

// Private settings and one plain-text part arrive via stdin. Only the
// acknowledgement crosses back into the worker's private occurrence record.
const fs = require('node:fs');
const { validateConfig, readToken, telegramCall } = require('../alert-telegram-relay');

async function deliver({ settings, text, preview }, fetchImpl = fetch) {
  const config = validateConfig(settings);
  if (config.chatId.startsWith('-') !== Boolean(config.topicId)) throw new Error('Invalid destination');
  if (config.topicId && (!Number.isSafeInteger(+config.topicId) || +config.topicId < 1)) throw new Error('Invalid topic');
  if (typeof preview !== 'boolean' || typeof text !== 'string' || !text.trim() || text.length > 4096) {
    throw new Error('Invalid report part');
  }
  const token = readToken(config.tokenFile, config.tokenPointer);
  if (preview) return { checked: true };
  let response;
  try {
    response = await telegramCall(fetchImpl, token, 'sendMessage', {
      chat_id: config.chatId,
      ...(config.topicId ? { message_thread_id: Number(config.topicId) } : {}),
      text,
    });
  } catch (error) {
    if (error.telegramRejected) return { refused: true };
    throw error;
  }
  if (!Number.isSafeInteger(response?.message_id) || response.message_id < 1
    || String(response.chat?.id) !== config.chatId
    || (config.topicId && String(response.message_thread_id) !== config.topicId)) {
    throw new Error('Unconfirmed report delivery');
  }
  return { messageId: response.message_id };
}

if (require.main === module) {
  Promise.resolve().then(() => deliver(JSON.parse(fs.readFileSync(0, 'utf8'))))
    .then(receipt => process.stdout.write(JSON.stringify(receipt)))
    .catch(() => { process.exitCode = 1; });
}
module.exports = { deliver };

'use strict';

// Optional, fixed public notices only. Never store or serve a conversation
// recording. A wording change invalidates the old file without a cache purge.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { maintenanceMessages } = require('../../src/services/conversations/familyHandoff');

function noticeFile(language, text) {
  const digest = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
  return `maintenance-${language}-${digest}.wav`;
}

function maintenanceSpeech(directory) {
  const notices = {};
  for (const [language, text] of Object.entries(maintenanceMessages)) {
    const file = noticeFile(language, text);
    try {
      const stat = fs.lstatSync(path.join(directory, file));
      if (stat.isFile() && stat.size > 44 && stat.size <= 512 * 1024) notices[language] = { file, text };
    } catch { /* No installed recording. Keep the normal device fallback. */ }
  }
  return Object.keys(notices).length ? notices : undefined;
}

module.exports = { maintenanceSpeech, noticeFile };

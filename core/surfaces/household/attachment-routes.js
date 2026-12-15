'use strict';

// Personal conversation attachments: upload, download, and the full-quality
// original of an image the browser reduced for the model (kept in the image
// archive when the instance configures one).

const { inputCapabilities, conversationBackend } = require('./conversation-executor');
const { sourceTransferError } = require('../../src/services/conversations/protectedSources');

const ORIGINAL_LIMIT = '52mb';

function registerAttachmentRoutes(personas, { express, personalAttachments, conversations, conversationEnv, envelope, fail }) {
  async function writable(sessionId) {
    const session = await conversations.getSession({ sessionId, packId: 'personal_operator', scopeId: 'personal', status: 'active' });
    if (!session || session.llmx) throw Object.assign(new Error('Conversation not found.'), { statusCode: 404 });
    const backend = conversationBackend(session.backend, conversationEnv);
    const policy = inputCapabilities(conversationEnv).personal[backend];
    if (!policy?.attachments || session.ephemeral && !policy.ephemeral) throw sourceTransferError();
    return personalAttachments(sessionId);
  }
  const failWith = (res, error, fallback) => fail(res, error.statusCode || 500, error.statusCode ? error.message : fallback, error.code);
  personas.post('/private/sessions/:sessionId/attachments', async (req, res) => {
    try { return envelope(res, { attachment: await (await writable(req.params.sessionId)).upload(req.body) }, 201); }
    catch (error) { return failWith(res, error, 'Attachment unavailable.'); }
  });
  personas.get('/private/sessions/:sessionId/attachments/:attachmentId', async (req, res) => {
    try {
      const attachment = await personalAttachments(req.params.sessionId).download(req.params.attachmentId);
      res.set({ 'Content-Type': attachment.mimeType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${attachment.kind === 'image' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}` });
      return res.send(attachment.data);
    } catch (error) { return failWith(res, error, 'Attachment unavailable.'); }
  });
  // The raw bytes of the photo as the device produced it; the name travels in a header.
  personas.post('/private/sessions/:sessionId/attachments/:attachmentId/original',
    express.raw({ type: () => true, limit: ORIGINAL_LIMIT }), async (req, res) => {
      try {
        let name = null;
        try { name = decodeURIComponent(String(req.get('x-original-name') || '')) || null; } catch { name = null; }
        const attachment = await (await writable(req.params.sessionId)).attachOriginal(req.params.attachmentId, { bytes: req.body, name });
        return envelope(res, { attachment }, 201);
      } catch (error) { return failWith(res, error, 'Original unavailable.'); }
    });
}

module.exports = { registerAttachmentRoutes };

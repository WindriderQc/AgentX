/* Personal composer drafts. Captures share attachment ownership, without photo archiving. */
(function (root) {
  'use strict';
  function mount({ el, api, base, busy, allowed }) {
    let files = [], generation = 0;
    const captures = new WeakMap(), uploads = new WeakMap();
    const unavailable = 'Ce moteur ne reçoit pas de fichiers. Le brouillon est conservé. Choisis AgentX / Ollama dans une nouvelle conversation.';
    function compatible(session) { return !allowed || allowed(session); }
    function refresh(session) {
      const input = el('conversationFiles');
      input.disabled = busy() || !compatible(session);
      input.closest('details').querySelector('.muted').textContent = compatible(session) ? hint : unavailable;
    }
    const hint = el('conversationFiles').closest('details').querySelector('.muted').textContent;
    function render() {
      const host = el('conversationDraftFiles'); host.replaceChildren();
      files.forEach((file, index) => {
        const row = document.createElement('div'); row.className = 'conversation-attachment';
        const label = document.createElement('span'); label.textContent = file.name;
        const capture = captures.get(file);
        if (capture) {
          const preview = document.createElement('img'); preview.src = capture.dataUrl; preview.alt = 'Screen snapshot draft';
          preview.style.maxWidth = '240px'; preview.style.maxHeight = '160px'; row.append(preview);
        }
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'button'; remove.textContent = 'Remove';
        remove.disabled = busy(); remove.setAttribute('aria-label', `Remove ${file.name}`);
        remove.onclick = () => { files.splice(index, 1); render(); };
        row.append(label, remove); host.append(row);
      });
    }
    el('conversationFiles').onchange = event => {
      const selected = Array.from(event.target.files || []);
      if (selected.length + files.length > 3 || !selected.every(NestorAttachmentImages.accepts)) {
        el('conversationStatus').textContent = 'Choose at most 3 files: photos up to 50 MB, documents up to 2 MB.';
      } else { files.push(...selected); render(); }
      event.target.value = '';
    };
    function addCapture(snapshot, request, sessionId) {
      if (busy() || files.length >= 3) throw new Error('Finish the current message or remove a file before adding this snapshot.');
      const file = { name: 'screen-capture.png', type: 'image/png' };
      captures.set(file, { ...snapshot, requestId: request.requestId, sessionId, expiresAt: request.expiresAt });
      files.push(file); render();
      el('conversationFiles').closest('details').open = true;
    }
    async function upload(session, signal) {
      if (files.length && !compatible(session)) throw new Error(unavailable);
      const refs = [], epoch = generation;
      const current = () => { signal?.throwIfAborted(); if (epoch !== generation) throw new DOMException('Conversation changed.', 'AbortError'); };
      for (const original of files) {
        current();
        const uploaded = uploads.get(original);
        if (uploaded?.sessionId === session.sessionId) { refs.push(uploaded.attachment); continue; }
        const capture = captures.get(original), image = NestorAttachmentImages.isImage(original);
        if (capture && (capture.sessionId !== session.sessionId || session.ephemeral)) throw new Error('This snapshot belongs to another conversation. Remove it and request a new capture.');
        if (capture && !capture.reference && Date.parse(capture.expiresAt) <= Date.now()) throw new Error('This capture request expired. Remove the snapshot and ask Nestor for a new capture.');
        const file = capture ? original : image ? await NestorAttachmentImages.reduce(original) : original;
        const types = { txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
        const mimeType = types[file.name.split('.').at(-1).toLowerCase()] || file.type;
        const dataUrl = capture?.dataUrl || await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(`data:${mimeType};base64,${String(reader.result).split(',')[1]}`);
          reader.onerror = () => reject(new Error('The file cannot be read.')); reader.readAsDataURL(file);
        });
        current();
        const data = capture?.reference ? { attachment: capture.reference } : await api(`${base}/${encodeURIComponent(session.sessionId)}/attachments`, {
          method: 'POST', signal, body: JSON.stringify({ name: file.name, dataUrl }) });
        current();
        if (capture) {
          capture.reference = data.attachment;
          await api(`${base}/${encodeURIComponent(session.sessionId)}/screen-capture`, { method: 'POST', signal,
            body: JSON.stringify({ requestId: capture.requestId, status: 'attached', attachmentId: data.attachment.id }) });
          current();
        }
        uploads.set(original, { sessionId: session.sessionId, attachment: data.attachment });
        refs.push(data.attachment);
        // Captures never enter the independent photo archive.
        if (image && !capture && !session.ephemeral) await api(`${base}/${encodeURIComponent(session.sessionId)}/attachments/${encodeURIComponent(data.attachment.id)}/original`, {
          method: 'POST', signal, body: original,
          headers: { 'Content-Type': original.type || 'application/octet-stream', 'X-Original-Name': encodeURIComponent(original.name) } })
          .catch(error => { if (signal?.aborted) throw error; console.warn('Original photo not archived', error.message); });
      }
      return refs;
    }
    return { render, refresh, upload, keepForNew: () => files.length > 0 && !files.some(file => captures.has(file)), addCapture, hasFiles: () => files.length > 0,
      hasCapture: requestId => files.some(file => captures.get(file)?.requestId === requestId),
      removeCapture: requestId => { files = files.filter(file => captures.get(file)?.requestId !== requestId); render(); },
      clear: () => { generation++; files = []; render(); } };
  }
  function appendLinks(row, attachments, base, sessionId) {
    attachments.forEach(attachment => {
      const link = document.createElement('a'); link.href = `${base}/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachment.id)}`;
      link.target = '_blank'; link.rel = 'noopener'; link.className = 'conversation-attachment'; link.textContent = attachment.name;
      if (attachment.kind === 'image') {
        const preview = document.createElement('img'); preview.src = link.href; preview.alt = attachment.name; preview.loading = 'lazy'; link.prepend(preview);
      }
      row.append(link);
    });
  }
  root.NestorConversationAttachments = { mount, appendLinks };
})(window);

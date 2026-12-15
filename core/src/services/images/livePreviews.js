'use strict';

const CONTRACT = 'agentx.image-previews/v1';
const ACTIVE = new Set(['queued', 'accepted', 'reserving', 'generating', 'archiving', 'restoring']);
const streams = new Map();

function eligible(op) {
  const scope = op.conversation;
  return scope?.surface === 'household' && scope.packId === 'personal_operator'
    && scope.scopeId === 'personal' && op.admissionPolicy !== 'opportunistic';
}

function streamFor(id) {
  if (!streams.has(id)) streams.set(id, { listeners: new Set(), latest: null });
  return streams.get(id);
}

function relay(id, signal, read, onError) {
  Promise.resolve().then(() => read({ signal, onFrame(frame) {
    if (signal.aborted) return;
    const stream = streamFor(id);
    stream.latest = frame;
    for (const listener of stream.listeners) listener.send(frame);
  } })).catch(error => { if (!signal.aborted) onError(error); });
}

function finish(id) {
  const stream = streams.get(id);
  streams.delete(id);
  for (const listener of stream?.listeners || []) listener.end();
}

function serve(op, res) {
  if (!ACTIVE.has(op.state) || op.admissionPolicy === 'opportunistic') return res.status(204).end();
  if (res.destroyed) return;
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const stream = streamFor(op.id);
  const write = data => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(data);
  };
  const listener = {
    send: frame => write('event: preview\ndata: ' + JSON.stringify(frame) + '\n\n'),
    end: () => { if (!res.destroyed && !res.writableEnded) res.end('event: finished\ndata: {}\n\n'); },
  };
  stream.listeners.add(listener);
  if (stream.latest) listener.send(stream.latest);
  const keepalive = setInterval(() => write(': keepalive\n\n'), 15000);
  res.once('close', () => {
    clearInterval(keepalive);
    stream.listeners.delete(listener);
    if (!stream.latest && !stream.listeners.size && streams.get(op.id) === stream) streams.delete(op.id);
  });
}

module.exports = { CONTRACT, eligible, relay, finish, serve };

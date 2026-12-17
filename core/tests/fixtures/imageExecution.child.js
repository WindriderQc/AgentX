'use strict';
// A disposable Core process. The parent owns the test database and the
// loopback worker. Cut the process after the real write, before its caller
// receives the result. In the /prompt case the worker cuts us off instead.
const mongoose = require('mongoose');
const Images = require('../../models/ImageOperation');
const coordination = require('../../src/services/runtimeCoordinationService');
const service = require('../../src/services/images/imageService');
const [phase, input] = process.argv.slice(2);
const { body, conversation } = JSON.parse(input);

function stopAfter(owner, method) {
  const original = owner[method];
  owner[method] = async function (...args) {
    const result = await original.apply(this, args);
    if (method === 'acquireWorkload' && !result.acquired) throw new Error('Expected a test admission');
    process.kill(process.pid, 'SIGKILL');
  };
}

(async () => {
  await mongoose.connect(process.env.MONGODB_URI_TEST);
  if (phase === 'write') stopAfter(Images, 'create');
  if (phase === 'admission') stopAfter(coordination, 'acquireWorkload');
  if (phase === 'resume') {
    await service.dispatchQueued();
    const [original] = await service.listForConversation(conversation);
    const replay = await service.accept(body, { conversation });
    await service.dispatchQueued();
    await mongoose.disconnect();
    process.send({ original, replay }, () => process.exit(0));
    return;
  }
  const accepted = await service.accept(body, { conversation });
  // Fail quickly if dispatch was refused instead of reaching the cut point.
  for (;;) {
    const op = await service.get(accepted.id);
    if (!['accepted', 'reserving', 'generating'].includes(op.state)) {
      throw new Error(`Unexpected state before ${phase}: ${op.state} ${op.error || ''}`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
})().catch(error => {
  process.stderr.write(error.stack, () => process.exit(1));
});

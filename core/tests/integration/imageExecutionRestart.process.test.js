'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');
const express = require('express');
const { once } = require('node:events');
const { PNG } = require('pngjs');
const Images = require('../../models/ImageOperation');
const Queue = require('../../models/HeavyWorkQueue');
const Runtime = require('../../models/RuntimeCoordination');
const service = require('../../src/services/images/imageService');
const evidence = require('../../src/services/heavyWorkQueueEvidence');
const queue = require('../../src/services/heavyWorkQueueService');
const profile = { family: 'klein', steps: 4, maxPixels: 1048576, diffusion: 'fixture.safetensors',
  encoder: 'encoder.safetensors', vae: 'vae.safetensors' };
const conversation = { sessionId: 'restart-family', surface: 'household', scopeId: 'family', packId: 'kidx_nestor' };
const body = { actionKey: 'household:synthetic-drawing', prompt: 'A sailboat' };
const png = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function runCore(phase, onStarted) {
  const child = fork(path.join(__dirname, '../fixtures/imageExecution.child.js'),
    [phase, JSON.stringify({ body, conversation })], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
      env: { NODE_ENV: 'test', MONGODB_URI_TEST: process.env.MONGODB_URI_TEST,
        IMAGE_ARCHIVE_DIR: process.env.IMAGE_ARCHIVE_DIR, LOCAL_IMAGES_CONFIG: process.env.LOCAL_IMAGES_CONFIG }
    });
  onStarted?.(child);
  return new Promise((resolve, reject) => {
    let stderr = '', message;
    child.stderr.on('data', data => { stderr += data; });
    child.on('message', report => { message = report; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Timeout at ${phase}: ${stderr}`)); }, 15000);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (phase === 'resume' ? code === 0 && message : signal === 'SIGKILL') resolve(message);
      else reject(new Error(`Fixture at ${phase} exited ${code || signal}: ${stderr}`));
    });
  });
}

// No prompt deduplication. Count every HTTP submission, even for the same ID.
// The worker keeps its original job across a restart but can lose its history.
async function worker() {
  const app = express();
  const state = { submissions: [], history: [], releases: 0 };
  app.use(express.json());
  app.get('/api/ps', (req, res) => res.json({ models: [] }));
  app.get('/queue', (req, res) => res.json({ queue_running: [], queue_pending: [] }));
  app.get('/system_stats', (req, res) => res.json({ devices: [
    { vram_free: 100, vram_total: 100, torch_vram_total: 0, torch_vram_free: 0 }
  ] }));
  const loader = (key, name) => ({ input: { required: { [key]: [[name]] } } });
  app.get('/object_info', (req, res) => res.json({ UNETLoader: loader('unet_name', profile.diffusion),
    CLIPLoader: loader('clip_name', profile.encoder), VAELoader: loader('vae_name', profile.vae) }));
  app.post('/prompt', (req, res) => {
    state.submissions.push(req.body);
    if (state.interrupt) return state.interrupt();
    res.destroy(); // never acknowledge the accepted job
  });
  app.get('/history/:id', (req, res) => {
    state.history.push(req.params.id);
    const jobId = state.submissions[0]?.prompt_id;
    res.json(!state.finished || req.params.id !== jobId ? {} : { [jobId]: {
      status: { status_str: 'success', completed: true },
      outputs: { save: { images: [{ type: 'output', subfolder: 'agentx', filename: 'original.png' }] } }
    } });
  });
  app.get('/view', (req, res) => req.query.filename === 'original.png' ? res.type('png').send(png) : res.sendStatus(404));
  app.post('/free', (req, res) => { state.releases++; res.json({}); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const stop = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  return Object.assign(state, { url: 'http://127.0.0.1:' + port, stop, async restart() {
    await stop();
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  } });
}

let fake, dir;
beforeEach(async () => {
  await Promise.all([Images, Queue, Runtime].map(model => model.deleteMany({})));
  fake = await worker();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-restart-'));
  process.env.IMAGE_ARCHIVE_DIR = dir;
  process.env.LOCAL_IMAGES_CONFIG = path.join(dir, 'images.json');
  fs.writeFileSync(process.env.LOCAL_IMAGES_CONFIG, JSON.stringify({ workerUrl: fake.url, ollamaHosts: [fake.url],
    profiles: { quick: profile }, defaultProfile: 'quick' }));
});
afterEach(async () => {
  jest.useRealTimers();
  await fake.stop();
  delete process.env.IMAGE_ARCHIVE_DIR;
  delete process.env.LOCAL_IMAGES_CONFIG;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitForUncertainty(id) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const current = await service.get(id);
    if (current.state === 'unknown' && (await queue.get(current.queueRequestId)).state === 'uncertain') return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Missing uncertainty receipt for ' + id);
}

test('concurrent duplicate Family requests keep one random seed and one submission after a lost reply', async () => {
  const send = () => service.accept(body, { conversation });
  const [first, second] = await Promise.all([send(), send()]);
  expect(first.id).toBe(second.id);
  await waitForUncertainty(first.id);
  const draft = await service.draft(first.id);
  expect(draft.seed).toEqual(expect.any(Number));
  expect(await send()).toMatchObject({ id: first.id, state: 'unknown' });
  await expect(service.accept({ ...body, seed: 42 }, { conversation })).rejects.toMatchObject({ statusCode: 409 });
  expect(await Images.countDocuments()).toBe(1);
  const stored = await Images.findById(first.id).select('+execution').lean();
  expect(stored.execution.parameters.seed).toBe(draft.seed);
  expect(fake.submissions.map(job => job.prompt_id)).toEqual([first.id]);
  fake.finished = true;
  expect((await service.recover(first.id)).state).toBe('completed');
  expect(fake.submissions).toHaveLength(1);
});

test.each([['write', 'queued'], ['admission', 'reserving'], ['prompt', 'generating']])(
  'Core killed after %s keeps the Family receipt across restart without a replacement submission', async (phase, state) => {
    await runCore(phase, child => { fake.interrupt = () => child.kill('SIGKILL'); });
    fake.interrupt = null;
    const op = await Images.findOne({ actionKey: body.actionKey }).select('+execution +request +admission').lean();
    expect(op).toMatchObject({ state, jobId: op._id, conversation, runtimeRestored: false });
    if (phase === 'admission') expect(op.admission.phase).toBe('acquiring');
    const sent = phase === 'prompt';
    expect(fake.submissions).toHaveLength(sent ? 1 : 0);
    if (sent) {
      expect(op.dispatchStarted).toBe(true);
      expect(fake.submissions[0]).toEqual({ prompt_id: op._id, client_id: op._id, prompt: op.execution.graph });
      expect(sha(JSON.stringify(fake.submissions[0].prompt))).toBe(op.execution.graphSha256);
    }
    await fake.restart();
    const { original, replay } = await runCore('resume');
    for (const read of [original, replay, await service.getForConversation(op._id, conversation)]) {
      expect(read).toMatchObject({ id: op._id, state: 'unknown', runtimeRestored: false });
    }
    expect(await Images.countDocuments()).toBe(1);
    expect((await service.draft(op._id)).seed).toBe(op.request.seed);
    await expect(service.accept({ ...body, prompt: 'Another drawing' }, { conversation })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.getForConversation(op._id, { ...conversation, sessionId: 'other' })).rejects.toMatchObject({ statusCode: 404 });
    expect(fake.history).toEqual([]);
    if (sent) {
      await evidence.reconcile(op.queueRequestId, 'core-queue-observer');
      expect((await queue.get(op.queueRequestId)).state).toBe('uncertain');
      await expect(service.recover(op._id)).rejects.toMatchObject({ statusCode: 409 });
      expect(fake.releases).toBe(0);
      fake.finished = true;
      // The killed owner still holds its native lease. Let it age out without
      // editing the coordinator's records, then recover just its original job.
      await expect(service.recover(op._id)).rejects.toThrow('original workload owner remains live');
      jest.useFakeTimers({ now: Date.now() + 121000, doNotFake: ['hrtime', 'nextTick', 'performance',
        'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    }
    const result = await service.recover(op._id);
    jest.useRealTimers();
    expect(result).toMatchObject({ id: op._id, runtimeRestored: true, state: sent ? 'completed' : 'failed' });
    if (sent) {
      expect(fake.history).toEqual([op._id, op._id, op._id]);
      expect(result.artifact.sha256).toBe(sha(png));
      expect((await service.image(op._id)).bytes).toEqual(png);
      await evidence.reconcile(op.queueRequestId, 'core-queue-observer');
      expect((await queue.get(op.queueRequestId)).state).toBe('completed');
    }
    await service.dispatchQueued();
    expect((await service.accept(body, { conversation })).id).toBe(op._id);
    expect(fake.submissions).toHaveLength(sent ? 1 : 0);
    expect(fake.releases).toBe(sent ? 1 : 0);
    expect((await Runtime.findById('runtime').lean())?.workloads || []).toHaveLength(0);
  });

test('an in-flight Family text turn finishes while the worker drops the drawing acknowledgement and restarts', async () => {
  const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
  const { createConversationImages } = require('../../surfaces/household/conversation-images');
  const images = {};
  const arrived = Promise.withResolvers();
  fake.interrupt = arrived.resolve; // leave /prompt open until the next conversation turn
  const answer = 'Le vent gonfle les voiles.';
  let drawing = true;
  const family = harness({ packId: 'kidx_nestor', backend: 'agentx', conversationImages: images, response: async () => {
    if (drawing) return 'Je prépare ton dessin. <show kind="image" source="draw" title="Voilier">Un voilier sur un lac.</show>';
    await fake.restart();
    return answer;
  } });
  Object.assign(images, createConversationImages({ conversations: family.conversations, service }));
  const first = await family.turn('Dessine un voilier.', 'text');
  const { id, statusUrl } = first.display[0].operation;
  expect(id).toBeDefined();
  await arrived.promise;
  expect((await service.get(id)).state).toBe('generating');
  drawing = false;
  const next = await family.turn('Pourquoi avance-t-il ?', 'text');
  expect(next.reply.text).toBe(answer);
  expect(family.turns.map(t => t.sessionId)).toEqual([family.session.sessionId, family.session.sessionId]);
  expect(family.sent[1].messages.find(message => message.role === 'assistant').content).toContain(id);

  // The drawing is still uncertain. Only native recovery can expose its bytes.
  const app = express();
  const router = express.Router();
  images.register(router);
  app.use('/api/voice-personas', router);
  const request = require('supertest')(app);
  await waitForUncertainty(id);
  expect((await request.get(statusUrl).expect(200)).body.operation).toMatchObject({ id, state: 'unknown' });
  await request.get(statusUrl + '/image').expect(409);
  fake.finished = true;
  await service.recover(id);
  const { operation } = (await request.get(statusUrl).expect(200)).body;
  expect(operation).toMatchObject({ id, state: 'completed', runtimeRestored: true, artifact: { sha256: sha(png) } });
  expect((await request.get(operation.artifact.url).expect(200)).body).toEqual(png);
  expect(fake.submissions.map(job => job.prompt_id)).toEqual([id]);
  expect(fake.releases).toBe(1);
});

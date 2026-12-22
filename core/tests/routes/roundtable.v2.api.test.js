const express = require('express');
const request = require('supertest');

jest.mock('../../src/services/roundtable', () => ({
  DEFAULT_PANEL: [],
  DEFAULT_SYNTHESIZER: {},
  COUNCIL_OPTIONS: [{ id: 'debate', rounds: 2 }],
  getCouncilDefaults: jest.fn(),
  startRoundtable: jest.fn(),
  listRoundtables: jest.fn(),
  getActiveRoundtableId: jest.fn(),
  getRoundtable: jest.fn(),
  getEmitter: jest.fn(),
  formatTranscript: jest.fn(),
  analyzeQuality: jest.fn(),
  addInterjection: jest.fn(),
  setDecision: jest.fn()
}));

jest.mock('../../models/Roundtable', () => ({
  findOne: jest.fn(),
  deleteOne: jest.fn()
}));

const roundtableService = require('../../src/services/roundtable');
const router = require('../../routes/roundtable');

function buildApp() {
  const app = express();
  app.use('/api/roundtable', router);
  return app;
}

describe('Roundtable v2 API', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
    jest.clearAllMocks();
    roundtableService.getCouncilDefaults.mockResolvedValue({
      panel: [{ agentId: 'critic', role: 'Critic', model: 'runtime/model-a' }],
      synthesizer: { model: 'runtime/model-a', systemPrompt: 'Synthesize.' },
      models: ['runtime/model-a'],
      readiness: {
        canStart: true,
        selectedModel: 'runtime/model-a',
        selectedSource: 'runtime-discovery',
        discoveredCount: 1,
        selectedModelDiscovered: true,
        downloadsImplicit: false
      }
    });
    delete process.env.ROUNDTABLE_CHAIR_TOKEN;
  });

  test('an unlocked owner session presides without a chair token; a chair agent still needs one otherwise', async () => {
    roundtableService.startRoundtable.mockResolvedValue({ _id: 'rt-2', status: 'pending', question: 'Discuss?', rounds: 1 });
    const body = { question: 'Discuss?', turnOrder: 'conversation',
      panel: [{ agentId: 'secretary', role: 'Secretary', runtime: 'openclaw' }],
      synthesizer: { runtime: 'openclaw', agentId: 'main' } };
    const unlocked = express();
    unlocked.use((_req, res, next) => { res.locals.adultUserId = 'owner'; next(); });
    unlocked.use('/api/roundtable', router);
    expect((await request(unlocked).post('/api/roundtable').send(body)).status).toBe(201);
    expect(roundtableService.startRoundtable).toHaveBeenCalledWith(expect.objectContaining({
      turnOrder: 'conversation', synthesizer: { runtime: 'openclaw', agentId: 'main' } }));
    // Without a session, a model panel chaired by an agent is still a real runtime: the token gate applies.
    const locked = await request(app).post('/api/roundtable')
      .send({ question: 'Discuss?', panel: [{ agentId: 'critic', model: 'runtime/model-a' }], synthesizer: { runtime: 'openclaw', agentId: 'main' } });
    expect(locked.status).toBe(503);
  });

  test('the mirror reads a bounded list without reconciliation', async () => {
    const docs = [{ _id: 'rt-1' }];
    roundtableService.listRoundtables.mockResolvedValueOnce({ docs, total: 1 });
    const response = await request(app).get('/api/roundtable/mirror/recent?limit=50').expect(200);
    expect(response.body.data).toEqual(docs);
    expect(roundtableService.listRoundtables).toHaveBeenCalledWith({ limit: 10, readOnly: true });
    expect(roundtableService.getRoundtable).not.toHaveBeenCalled();
  });

  test('passes runtime and governance configuration to the service', async () => {
    process.env.ROUNDTABLE_CHAIR_TOKEN = 'chair-secret';
    roundtableService.startRoundtable.mockResolvedValue({
      _id: 'rt-1', status: 'pending', question: 'Discuss?', rounds: 2
    });
    const response = await request(app)
      .post('/api/roundtable')
      .set('x-roundtable-chair-token', 'chair-secret')
      .send({
        question: 'Discuss?',
        panel: [{ agentId: 'codex-reviewer', role: 'Codex reviewer', runtime: 'codex' }],
        governance: { requireApproval: true }
      });

    expect(response.status).toBe(201);
    expect(roundtableService.startRoundtable).toHaveBeenCalledWith(expect.objectContaining({
      governance: { requireApproval: true }
    }));
  });

  test('defaults to advisory execution with post-run judging disabled', async () => {
    roundtableService.startRoundtable.mockResolvedValue({
      _id: 'rt-advisory', status: 'pending', question: 'Compare options?', rounds: 2
    });

    const response = await request(app)
      .post('/api/roundtable')
      .send({ question: 'Compare options?' });

    expect(response.status).toBe(201);
    expect(roundtableService.startRoundtable).toHaveBeenCalledWith(expect.objectContaining({
      governance: {},
      enableScoring: false
    }));
  });

  test('advertises Council choices and its no-execution boundary', async () => {
    const response = await request(app).get('/api/roundtable/defaults');

    expect(response.status).toBe(200);
    expect(response.body.data.options).toEqual([{ id: 'debate', rounds: 2 }]);
    expect(response.body.data.models).toEqual(['runtime/model-a']);
    expect(response.body.data.readiness).toMatchObject({
      canStart: true,
      selectedSource: 'runtime-discovery',
      downloadsImplicit: false
    });
    expect(response.body.data.policy).toEqual(expect.objectContaining({
      canonicalSurface: '/council',
      advisoryOnlyDefault: true,
      executionAuthority: 'none',
      qualityScoringDefault: false,
      runtimeParticipantsEnabled: false,
      modelDownloadsImplicit: false
    }));
  });

  test('fails closed when chair approval is not configured', async () => {
    const response = await request(app)
      .post('/api/roundtable/rt-1/decision')
      .send({ decision: 'approved' });
    expect(response.status).toBe(503);
    expect(roundtableService.setDecision).not.toHaveBeenCalled();
  });

  test('does not start real runtimes without chair authorization', async () => {
    process.env.ROUNDTABLE_CHAIR_TOKEN = 'chair-secret';
    const response = await request(app)
      .post('/api/roundtable')
      .send({
        question: 'Ask Codex?',
        panel: [{ agentId: 'codex-reviewer', runtime: 'codex' }]
      });
    expect(response.status).toBe(401);
    expect(roundtableService.startRoundtable).not.toHaveBeenCalled();
  });

  test('does not start an approval-gated model table without chair authorization', async () => {
    process.env.ROUNDTABLE_CHAIR_TOKEN = 'chair-secret';
    const response = await request(app)
      .post('/api/roundtable')
      .send({
        question: 'Approve this recommendation?',
        panel: [{ agentId: 'critic', runtime: 'model', model: 'qwen3:8b' }],
        governance: { requireApproval: true }
      });
    expect(response.status).toBe(401);
    expect(roundtableService.startRoundtable).not.toHaveBeenCalled();
  });

  test('requires the server-side chair token for API approval', async () => {
    process.env.ROUNDTABLE_CHAIR_TOKEN = 'chair-secret';
    const rejected = await request(app)
      .post('/api/roundtable/rt-1/decision')
      .set('x-roundtable-chair-token', 'wrong')
      .send({ decision: 'approved' });
    expect(rejected.status).toBe(401);

    roundtableService.setDecision.mockResolvedValue({
      governance: {
        decisionStatus: 'approved', decidedBy: 'Example User', decisionNote: 'Proceed.'
      }
    });
    const accepted = await request(app)
      .post('/api/roundtable/rt-1/decision')
      .set('x-roundtable-chair-token', 'chair-secret')
      .send({ decision: 'approved', actor: 'Example User', note: 'Proceed.' });
    expect(accepted.status).toBe(200);
    expect(roundtableService.setDecision).toHaveBeenCalledWith('rt-1', expect.objectContaining({
      decision: 'approved', actor: 'Example User', source: 'web-ui'
    }));
  });

  test('an owner session is the chair whatever name the request carries', async () => {
    roundtableService.setDecision.mockResolvedValue({ governance: { decisionStatus: 'approved' } });
    const unlocked = express();
    unlocked.use((_req, res, next) => { res.locals.adultUserId = 'owner'; next(); });
    unlocked.use('/api/roundtable', router);
    const res = await request(unlocked)
      .post('/api/roundtable/rt-1/decision')
      .send({ decision: 'approved', actor: 'Someone Else' });
    expect(res.status).toBe(200);
    expect(roundtableService.setDecision).toHaveBeenCalledWith('rt-1', expect.objectContaining({ actor: 'owner' }));
  });

  test('requires the server-side chair token for direct interjections', async () => {
    process.env.ROUNDTABLE_CHAIR_TOKEN = 'chair-secret';
    const rejected = await request(app)
      .post('/api/roundtable/rt-1/interjections')
      .send({ text: 'Check the evidence.' });
    expect(rejected.status).toBe(401);
    expect(roundtableService.addInterjection).not.toHaveBeenCalled();

    roundtableService.addInterjection.mockResolvedValue({
      doc: { governance: { decisionStatus: 'deliberating' } },
      interjection: { interjectionId: 'i-1', text: 'Check the evidence.' }
    });
    const accepted = await request(app)
      .post('/api/roundtable/rt-1/interjections')
      .set('x-roundtable-chair-token', 'chair-secret')
      .send({ text: 'Check the evidence.', source: 'web-ui' });
    expect(accepted.status).toBe(201);
  });

  test('rejects publication and notification requests that need a separate adapter', async () => {
    const create = await request(app)
      .post('/api/roundtable')
      .send({ question: 'Discuss?', notify: { webhook: 'https://example.invalid' } })
      .expect(410);

    expect(create.body.code).toBe('ADAPTER_REQUIRED');
    expect(roundtableService.startRoundtable).not.toHaveBeenCalled();
  });

  test('refuses a second Council with 409 and names the one running', async () => {
    roundtableService.startRoundtable.mockRejectedValue(Object.assign(new Error('A Council is already running'), {
      status: 409, code: 'COUNCIL_ACTIVE', activeId: 'aaaaaaaaaaaaaaaaaaaaaaaa'
    }));
    const unlocked = express();
    unlocked.use((_req, res, next) => { res.locals.adultUserId = 'owner'; next(); });
    unlocked.use('/api/roundtable', router);
    const response = await request(unlocked).post('/api/roundtable')
      .send({ question: 'Discuss?', panel: [{ agentId: 'critic', model: 'runtime/model-a' }], synthesizer: { model: 'runtime/model-a' } });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'COUNCIL_ACTIVE', activeId: 'aaaaaaaaaaaaaaaaaaaaaaaa' });
  });

  test('GET /active serves the fallback document even when the facade exposes no reconciler', async () => {
    const Roundtable = require('../../models/Roundtable');
    roundtableService.getActiveRoundtableId.mockReturnValue(null);
    Roundtable.findOne.mockReturnValue({ sort: jest.fn().mockResolvedValue(null) });

    const response = await request(app).get('/api/roundtable/active').expect(200);

    expect(response.body.status).toBe('ok');
    expect(Roundtable.findOne).toHaveBeenCalledWith({ status: { $in: ['pending', 'running'] } });
  });
});

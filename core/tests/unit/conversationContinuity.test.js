'use strict';

const { createConversationContinuity, parse } = require('../../src/services/routing/conversationContinuity');
const { describe: describeWork } = require('../../src/services/routing/conversationContinuityStatus');
const { reducedRequest } = require('../../src/services/routing/conversationContinuityContext');
const { boundedRead } = require('../../src/services/routing/conversationContinuityStatus');
const PRIMARY = 'http://127.0.0.1:11434';
const BACKUP = 'http://127.0.0.2:11434';
const CPU = 'http://127.0.0.3:11435';
const request = () => ({ model: 'agentx-primary', mode: 'chat', tools: [{ type: 'function' }],
  options: { num_ctx: 999999, num_predict: -1 }, messages: [{ role: 'system', content: 'Original full memory/tool envelope' },
    { role: 'assistant', content: 'Earlier reply' }, { role: 'user', content: 'Quel travail utilise le cerveau principal ?' }] });
const busy = () => Object.assign(new Error('busy'), { code: 'BENCHMARK_CLAIM_ACTIVE',
  failure: { safeToRetry: true, holder: { type: 'workload', kind: 'benchmark' } } });
const response = model => ({ ok: true, status: 200, body: { model, message: { content: 'Réponse limitée' }, done: true },
  metadata: { model, options: { num_ctx: model === 'primary' ? 196608 : 32768 } } });

function world({ role = false, raw, execute, readWork, readActivity } = {}) {
  const snapshot = { hosts: { primary: PRIMARY, backup: BACKUP, cpu: CPU }, tasks: { daily_operator: {
    model: 'primary', hostUrl: PRIMARY, hostKey: 'primary', pinAligned: true, contextSize: 196608
  } } };
  if (role) snapshot.principalTopology = { ...snapshot.tasks.daily_operator,
    topology: { role: 'pooled', laneContext: 196608, mode: 'pooled', group: 'test' } };
  const deps = { hostPreferenceService: { getByHost: jest.fn(async () => ({
    pinnedModels: [{ model: 'small', contextSize: 32768, numThread: 6 }] })) },
    modelsMatch: (a, b) => a === b, assertHostAvailableForConsumer: jest.fn(async () => null),
    fetch: jest.fn(async () => ({ ok: true, json: async () => ({ models: [{ name: 'small', context_length: 32768 }] }) })) };
  const run = execute || jest.fn(async input => { if (input.model === 'primary') throw busy(); return response(input.model); });
  const readSnapshot = jest.fn(async () => snapshot);
  const policy = raw === undefined ? JSON.stringify({ hosts: ['backup', 'cpu'], maxOutputTokens: 128 }) : raw;
  const service = createConversationContinuity({ execute: run, readSnapshot, deps, readActivity, readWork: readWork || (async () => null),
    readPolicy: () => policy, log: { warn: jest.fn() } });
  return { service, deps, run, snapshot, readSnapshot };
}

describe('local conversation continuity', () => {
  const voice = { model:'agentx-primary', mode:'chat', messages:[{ role:'user', content:'Parle-moi' }] };
  const priority = { voicePriority:true, requireOccupied:true, directRelay:true, relayHostKey:'backup' };
  const past = [{role:'user',content:'Exemple'}, {role:'assistant',content:'une boussole'}];
  it('confines prior speech to a local admitted guardian and leaves the original input untouched',async()=>{
    const w=world({readActivity:async()=>'inference_active'});
    const original=JSON.stringify(voice);
    const result=await w.service(voice,{...priority,readVoiceDialogue:async()=>({history:past})});
    expect(w.run.mock.calls[0][0].messages.slice(1)).toEqual([...past,...voice.messages]);
    expect(JSON.stringify(voice)).toEqual(original);
    expect(JSON.stringify(result)).not.toContain('boussole');
  });
  it('keeps a verified relay reference local across release and returns a new subject to native dispatch',async()=>{
    const w=world({readActivity:async()=>'unknown'});
    const read=keepLocal=>w.service(voice,{...priority,readVoiceDialogue:async()=>({history:past,keepLocal})});
    expect(await read(false)).toBeNull();
    expect((await read(true)).metadata.conversationContinuity.reason).toBe('relay_followup');
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][1]).toMatchObject({hostUrl:BACKUP,requireIdleHost:true,retry:{enabled:false}});
  });
  it('ignores malformed or unavailable dialogue without replaying a turn', async()=>{
    const w=world({readActivity:async()=>'inference_active'});
    for (const readVoiceDialogue of [async()=>{throw Error('read')},async()=>({history:[...past,{role:'system',content:'bad'}]})]) {
      await w.service(voice,{...priority,readVoiceDialogue});
      expect(w.run.mock.calls.at(-1)[0].messages.slice(1)).toEqual(voice.messages);
    }
    expect(w.run).toHaveBeenCalledTimes(2);
  });
  it('keeps the local correction when a busy principal finishes during admission',async()=>{
    const readActivity=jest.fn().mockResolvedValueOnce('inference_active').mockResolvedValue('unknown');
    const w=world({readActivity});
    const readVoiceDialogue=jest.fn(async()=>({history:past,keepLocal:true}));
    const result=await w.service(voice,{...priority,readVoiceDialogue});
    expect(readVoiceDialogue).toHaveBeenCalledWith(true);
    expect(readActivity).toHaveBeenCalledTimes(2);
    expect(result.metadata.conversationContinuity.reason).toBe('relay_followup');
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][1].hostUrl).toBe(BACKUP);
  });
  it('asks once about an ambiguous list without making a model call or authorizing an action',async()=>{
    const w=world({readActivity:async()=>'inference_active'});
    const readVoiceDialogue=async()=>({history:past,keepLocal:true,clarify:true});
    const ask=content=>w.service({...voice,messages:[{role:'user',content}]},{...priority,readVoiceDialogue});
    const answer=await ask('Le deuxième ?');
    expect(answer.metadata.conversationContinuity.reason).toBe('voice_list_clarification');
    expect(answer.body.message.content).toBe('De quelle liste parles-tu ?');
    expect((await ask('Which second item?')).body.message.content).toBe('Which list do you mean?');
    expect((await ask('Crée un ticket dans la pipeline')).metadata.conversationContinuity.reason).toBe('relay_write_unavailable');
    expect(w.run).not.toHaveBeenCalled();
  });
  it('covers a resident still working between GPU generations with two positive observations',async()=>{
    const w=world({readActivity:async()=>'unknown'});
    const readResident=jest.fn(async signal=>!signal.aborted);
    const result=await w.service(voice,{...priority,readResident});
    expect(readResident).toHaveBeenCalledTimes(2);
    expect(result.metadata.conversationContinuity).toMatchObject({state:'backup',reason:'hermes_active'});
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][1]).toMatchObject({hostUrl:BACKUP,requireIdleHost:true,retry:{enabled:false}});
    expect(w.run.mock.calls[0][1].readResident).toBeUndefined();
  });
  it('never infers active work from a failed, stale or non-boolean resident observation',async()=>{
    for(const readResident of [async()=>1,async()=>{throw Error('offline')},
        jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false),()=>new Promise(()=>{})]){
      const w=world({readActivity:async()=>'unknown'});
      expect(await w.service(voice,{...priority,readResident})).toBeNull();
      expect(w.run).not.toHaveBeenCalled();
    }
  });
  it('checks principal activity twice and admits only an idle resident guardian for native voice', async () => {
    const readActivity = jest.fn(async ()=>'inference_active');
    const w = world({readActivity});
    const result = await w.service(voice,priority);
    expect(readActivity).toHaveBeenCalledTimes(2);
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][1]).toMatchObject({hostUrl:BACKUP,requireIdleHost:true,retry:{enabled:false,skipInteractiveWait:true}});
    expect(result.metadata.conversationContinuity).toMatchObject({state:'backup',reason:'primary_busy',limited:true});
  });
  it.each(['unknown','maintenance_active','workload_reserved','image_reserved'])('leaves %s activity to Hermes', async category => {
    const w = world({readActivity:async()=>category});
    expect(await w.service(voice,priority)).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
  });
  it('does not dispatch on vanished activity or an untrusted request', async () => {
    const w=world({readActivity:jest.fn().mockResolvedValueOnce('inference_active').mockResolvedValue('unknown')});
    expect(await w.service(voice,priority)).toBeNull();
    expect(await w.service(request(),priority)).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
  });
  it('keeps an occupied guardian out of the queue and does not replay ambiguous work', async () => {
    const w=world({readActivity:async()=>'inference_active',execute:jest.fn().mockRejectedValue(busy())});
    expect((await w.service(voice,priority)).metadata.conversationContinuity.state).toBe('status_only');
    expect(w.run).toHaveBeenCalledTimes(1);
    w.run.mockRejectedValue(new Error('unknown delivery'));
    await expect(w.service(voice,priority)).rejects.toThrow('unknown delivery');
    expect(w.run).toHaveBeenCalledTimes(2);
  });

  it('keeps a turn-bound local tool offer on the principal when a backup serves the turn', async () => {
    const w = world();
    const offer = { definitions: [{ type: 'function', function: { name: 'scoped_action' } }], granted: false };
    await w.service(request(), { localToolOffer: offer });
    expect(w.run.mock.calls[0][1].localToolOffer).toBe(offer);
    expect(w.run.mock.calls[1][1]).not.toHaveProperty('localToolOffer');
    expect(JSON.stringify(w.run.mock.calls[1][0])).not.toContain('scoped_action');
  });

  it.each(['', '{', '{}', '{"hosts":["https://cloud.test"]}', '{"hosts":["backup"],"models":["openrouter/free"]}',
    '{"hosts":["backup"],"maxOutputTokens":-1}', '{"hosts":["backup"],"typo":true}'])('retains strict routing for absent/invalid policy %s', async raw => {
    const w = world({ raw });
    expect(await w.service(request())).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
    expect(w.readSnapshot).not.toHaveBeenCalled();
  });

  it('admits the spoken principal only when idle and selects the scoped guardian from policy', async () => {
    const held = busy();
    held.failure.cause = 'workload_reserved';
    const w = world({ execute: jest.fn(async body => { if (body.model === 'primary') throw held; return response(body.model); }) });
    const result = await w.service(request(), { requireOccupied: true, relayHostKey: 'cpu' });
    expect(w.run.mock.calls[0][1]).toMatchObject({ requireIdleHost: true, retry: { enabled: false, skipInteractiveWait: true } });
    expect(w.deps.fetch.mock.calls.map(call => call[0])).toEqual([CPU + '/api/ps']);
    expect(result.metadata.conversationContinuity).toMatchObject({ state: 'backup', hostKey: 'cpu' });
    const unavailable = await w.service(request(), { requireOccupied: true, relayHostKey: 'unregistered' });
    expect(unavailable.metadata.conversationContinuity.state).toBe('status_only');
    expect(w.deps.fetch).toHaveBeenCalledTimes(1);
  });

  it('uses a healthy principal with its complete request and pin contract', async () => {
    const run = jest.fn(async () => response('primary'));
    const w = world({ role: true, execute: run });
    const input = request();
    expect((await w.service(input)).body.model).toBe('primary');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ messages: input.messages, tools: input.tools,
      model: 'primary', options: { num_ctx: 196608, num_predict: -1 } }), expect.objectContaining({
      hostUrl: PRIMARY, topology: w.snapshot.principalTopology.topology, retry: { enabled: false }
    }));
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('supplies an explicitly limited local reply and verified work state', async () => {
    const w = world({ readWork: async () => ({ jobs: [
      { state: 'running', title: 'Synthetic benchmark', hosts: [PRIMARY] },
      { state: 'requested', title: 'Only planned', hosts: [PRIMARY] },
      { state: 'running', title: 'Unrelated', hosts: [CPU] }
    ] }) });
    const input = request();
    const result = await w.service(input);
    expect(result.body.message.content).toContain('mode de secours local');
    expect(result.body.message.content).toContain('Synthetic benchmark');
    expect(result.body.message.content).not.toContain('Only planned');
    expect(result.body.message.content).not.toContain('Unrelated');
    const [backup, options] = w.run.mock.calls[1];
    expect(backup).not.toHaveProperty('tools');
    expect(backup).toMatchObject({ model: 'small', think: false, exclusiveHost: false,
      options: { num_ctx: 32768, num_predict: 128 } });
    expect(backup.messages[0].content).toContain('aucun outil');
    expect(JSON.stringify(backup)).not.toContain('Original full memory/tool envelope');
    expect(options).toMatchObject({ hostUrl: BACKUP, conversationContinuity: { state: 'backup', limited: true,
      lane: { laneContext: 32768 } } });
    expect(request()).toEqual(input);
  });

  it.each(['none_active', 'transitional', 'conflict'])('supports a topology principal with %s and returns automatically on the next turn', async reason => {
    const w = world({ role: true });
    const principal = w.snapshot.principalTopology;
    w.snapshot.principalTopology = { model: null, topology: { role: 'conversation', reason } };
    expect((await w.service(request())).metadata.conversationContinuity.reason).toBe('topology_' + reason);
    expect(w.run).toHaveBeenCalledTimes(1);
    w.snapshot.principalTopology = principal;
    w.run.mockResolvedValueOnce(response('primary'));
    expect((await w.service(request())).body.model).toBe('primary');
  });

  it('never treats an embedding-only pin with a positive context as a conversation backup', async () => {
    const w = world();
    w.deps.hostPreferenceService.getByHost.mockResolvedValue({ pinnedModels: [{ model: 'synthetic-embedding', contextSize: 8192 }] });
    expect((await w.service(request())).metadata.conversationContinuity.state).toBe('status_only');
    expect(w.deps.assertHostAvailableForConsumer).not.toHaveBeenCalled();
    expect(w.deps.fetch).not.toHaveBeenCalled();
    expect(w.run).toHaveBeenCalledTimes(1);
  });

  it('skips claimed, nonresident and context-mismatched backup pins without loading anything', async () => {
    const w = world();
    w.deps.assertHostAvailableForConsumer.mockRejectedValueOnce(busy());
    w.deps.fetch.mockResolvedValue({ ok: true, json: async () => ({ models: [{ name: 'small', context_length: 8192 }] }) });
    const result = await w.service(request());
    expect(result.metadata.conversationContinuity.state).toBe('status_only');
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.deps.fetch).toHaveBeenCalledTimes(1);
    expect(w.deps.fetch.mock.calls[0][0]).toBe(CPU + '/api/ps');
  });

  it('rejects cloud/unknown backup endpoints and unpinned endpoints', async () => {
    const w = world();
    w.snapshot.hosts.backup = 'https://openrouter.ai';
    w.deps.hostPreferenceService.getByHost.mockResolvedValue({ pinnedModels: [] });
    expect((await w.service(request())).metadata.model).toBe('agentx-status');
    expect(w.deps.fetch).not.toHaveBeenCalled();
    expect(w.run).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate a host listed under several keys', async () => {
    const w = world();
    w.snapshot.hosts.cpu = BACKUP;
    w.deps.fetch.mockResolvedValue({ ok: false });
    await w.service(request());
    expect(w.deps.fetch).toHaveBeenCalledTimes(1);
  });

  it('skips a resident pin too small for the intact current turn before dispatch', async () => {
    const w = world();
    w.deps.hostPreferenceService.getByHost.mockResolvedValueOnce({ pinnedModels: [{ model: 'small', contextSize: 1024 }] });
    w.deps.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ models: [{ name: 'small', context_length: 1024 }] }) });
    const user = { role: 'user', content: 'Un message long. '.repeat(300) };
    const result = await w.service({ ...request(), messages: [user] });
    expect(result.metadata.conversationContinuity).toMatchObject({ state: 'backup', hostKey: 'cpu' });
    expect(w.run).toHaveBeenCalledTimes(2);
    expect(w.run.mock.calls[1][0].messages.at(-1)).toEqual(user);
    expect(w.run.mock.calls[1][1].hostUrl).toBe(CPU);
  });

  it('tries the next resident backup only after a refusal proven before dispatch', async () => {
    const w = world();
    w.run.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockResolvedValueOnce(response('small'));
    expect((await w.service(request())).metadata.conversationContinuity.state).toBe('backup');
    expect(w.run.mock.calls[2][1].hostUrl).toBe(CPU);
  });

  it.each(['INFERENCE_TIMEOUT', 'INFERENCE_UPSTREAM_ERROR', 'LANE_CONTEXT_EXCEEDED', 'HOST_PIN_MISMATCH'])('never moves a primary call with %s', async code => {
    const run = jest.fn(async () => { throw Object.assign(new Error('uncertain or context refusal'), { code }); });
    const w = world({ execute: run });
    await expect(w.service(request())).rejects.toMatchObject({ code });
    expect(run).toHaveBeenCalledTimes(1);
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it.each(['LANE_CONTEXT_EXCEEDED', 'INFERENCE_CONTEXT_POLICY_UNAVAILABLE'])(
    'honors explicit uncertainty even when a backup reports %s', async code => {
      const w = world();
      const uncertain = Object.assign(new Error('unknown'), { code, failure: { safeToRetry: false } });
      w.run.mockRejectedValueOnce(busy()).mockRejectedValueOnce(uncertain);
      await expect(w.service(request())).rejects.toBe(uncertain);
      expect(w.run).toHaveBeenCalledTimes(2);
    });

  it('never replays an uncertain backup call', async () => {
    const w = world();
    w.run.mockRejectedValueOnce(busy()).mockRejectedValueOnce(Object.assign(new Error('unknown'), { code: 'INFERENCE_TIMEOUT' }));
    await expect(w.service(request())).rejects.toMatchObject({ code: 'INFERENCE_TIMEOUT' });
    expect(w.run).toHaveBeenCalledTimes(2);
    expect(w.deps.fetch).toHaveBeenCalledTimes(1);
  });

  it('treats a lost/invalid native result as uncertain rather than returning to strict routing for a duplicate call', async () => {
    const w = world({ execute: jest.fn(async () => null) });
    await expect(w.service(request())).rejects.toMatchObject({ code: 'INFERENCE_UPSTREAM_UNAVAILABLE' });
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('keeps user cancellation terminal before any probe or dispatch', async () => {
    const w = world();
    const controller = new AbortController(); controller.abort();
    await expect(w.service(request(), { signal: controller.signal })).rejects.toBeDefined();
    expect(w.run).not.toHaveBeenCalled();
  });

  it('keeps a model-free response when routing or work evidence cannot be read', async () => {
    const w = world();
    w.readSnapshot.mockRejectedValueOnce(new Error('database unavailable'));
    const result = await w.service(request());
    expect(result.metadata.conversationContinuity.state).toBe('status_only');
    expect(result.body.message.content).toContain('Message automatique d’AgentX');
    expect(result.body.message.content).toContain('ne peut pas être vérifiée');
    expect(result.metadata.conversationContinuity).toMatchObject({ automatic: true,
      detail: 'Core ne peut pas vérifier l’état du routage pour le moment.' });
    expect(w.run).not.toHaveBeenCalled();
  });

  it.each(['inference_recovery_required', 'workload_recovery_required', 'admission_conflict_unclassified'])(
    'Family can use a resident guardian after a pre-dispatch %s without inventing occupation', async cause => {
      const w = world();
      w.run.mockRejectedValueOnce(Object.assign(Error('Refused before dispatch'), {
        code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure: { cause, safeToRetry: true, holder: null }
      }));
      const result = await w.service({ ...request(), taskType: 'daily_operator' }, {
        taskRoute: true, requireOccupied: true, allowUnavailable: true, familyInstructions: 'Family boundary'
      });
      expect(result.metadata.conversationContinuity.state).toBe('backup');
      expect(result.metadata.conversationContinuity.primaryRefusal).toEqual({ code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', cause });
      expect(result.body.message.content).toBe('Réponse limitée');
      expect(result.metadata.conversationContinuity.handoffCategory).toBe('unknown');
      expect(w.run).toHaveBeenCalledTimes(2);
      expect(w.run.mock.calls[1][0].messages[0].content).not.toContain('traite une autre demande');
    });

  it('does not broaden occupation-only consumers or report untried guardians as unavailable', async () => {
    const w = world();
    w.run.mockRejectedValueOnce(Object.assign(Error('Unknown occupation'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure: { safeToRetry: true, holder: null }
    }));
    const result = await w.service(request(), { requireOccupied: true });
    expect(result.metadata.conversationContinuity.state).toBe('status_only');
    expect(result.body.message.content).toContain('il manque des informations');
    expect(result.body.message.content).not.toContain('Aucun modèle local');
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('never accepts an explicit uncertain-outcome refusal even with Family availability fallback', async () => {
    const w = world();
    w.run.mockRejectedValueOnce(Object.assign(Error('Uncertain outcome'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure: { safeToRetry: false }
    }));
    await expect(w.service({ ...request(), taskType: 'daily_operator' }, {
      taskRoute: true, requireOccupied: true, allowUnavailable: true
    })).rejects.toThrow('Uncertain outcome');
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('does not truncate the current user turn to fit a backup', async () => {
    const w = world();
    const messages = [{ role: 'user', content: 'x'.repeat(13000) }];
    const result = await w.service({ ...request(), messages });
    expect(result.metadata.conversationContinuity.reason).toBe('backup_context_unavailable');
    expect(w.run).toHaveBeenCalledTimes(1);
    expect(w.run.mock.calls[0][0].messages).toEqual(messages);
  });

  it('leaves a pending tool loop to its strict caller without dispatching either model', async () => {
    const w = world();
    const messages = [{ role: 'user', content: 'hello' }, { role: 'tool', content: 'an existing action result' }];
    expect(await w.service({ ...request(), messages })).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('does not opt cron, embeddings, arbitrary models or reserved coding/Benchmark requests into continuity', async () => {
    const w = world();
    for (const [input, options] of [[{ ...request(), mode: 'embed' }, {}], [{ ...request(), model: 'other' }, {}],
      [request(), { benchmarkClaims: [] }], [request(), { codingCapacity: {} }]]) expect(await w.service(input, options)).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
  });

  it('enforces plain dialogue even for a direct in-process adapter', async () => {
    const w = world();
    for (const change of [{ tool_choice: 'required' }, { messages: [{ role: 'tool', content: 'receipt' }] },
      { response_format: { type: 'json_schema' } }, { mode: 'generate', tools: [], prompt: 'hello', images: ['image'] },
      { mode: 'generate', tools: [], prompt: 'code', suffix: 'completion' }]) {
      expect(await w.service({ ...request(), ...change })).toBeNull();
    }
    expect(w.run).not.toHaveBeenCalled();
  });
});

it('a Generate request keeps its full current prompt and drops the original action envelope', () => {
  const reduced = reducedRequest({ mode: 'generate', prompt: 'bonjour', system: 'old actions', tools: [{}] },
    { model: 'small', contextSize: 32768, maxOutputTokens: 128, maxInputChars: 2048, status: 'Synthetic status' });
  expect(reduced.prompt).toBe('bonjour');
  expect(reduced.system).toContain('Synthetic status');
  expect(reduced.system).not.toContain('old actions');
  expect(reduced).not.toHaveProperty('tools');
  expect(parse('{"hosts":["backup"]}').maxOutputTokens).toBe(384);
});

it('keeps only complete recent exchanges under personal history limits', () => {
  const limits = { model: 'small', contextSize: 32768, maxOutputTokens: 128, maxInputChars: 12000, status: 'Synthetic status' };
  const current = { role: 'user', content: 'Et ensuite ?' };
  const pairs = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'Phrase ' + i }));
  const reduce = history => reducedRequest({ mode: 'chat', messages: [...history, current] }, limits).messages.slice(1);
  expect(reduce(pairs)).toEqual([...pairs.slice(2), current]);
  expect(reduce([{ role: 'user', content: 'x'.repeat(3001) }, pairs[1]])).toEqual([current]);
  expect(reduce([{ ...pairs[0], images: ['synthetic'] }, pairs[1]])).toEqual([current]);
});

it('reserves instructions, read grants, the current request and output before selecting history', () => {
  const { estimateInputTokens } = require('../../src/services/inferenceContractService');
  const current = { role: 'user', content: '  Cite « la lune ».\n  ' };
  const prior = [{ role: 'user', content: 'a'.repeat(1600) }, { role: 'assistant', content: 'La lune.' }];
  const request = { mode: 'chat', messages: [...prior, current] };
  const limits = { model: 'small', contextSize: 32768, maxOutputTokens: 128, maxInputChars: 12000, status: 'Synthetic status',
    relayTools: { instructions: 'Read-only.', definitions: [{ type: 'function', function: { name: 'synthetic_read' } }] } };
  const { messages, tools } = reducedRequest({ mode: 'chat', messages: [current] }, limits);
  const chars = JSON.stringify({ messages, tools }).length;
  const tokens = estimateInputTokens({ messages, tools }).tokens + limits.maxOutputTokens;
  for (const [key, value] of [['maxInputChars', chars], ['contextSize', tokens]]) {
    const reduced = reducedRequest(request, { ...limits, [key]: value });
    expect(reduced.messages).toEqual([messages[0], current]);
    expect(reduced.tools).toEqual(tools);
    expect(reducedRequest(request, { ...limits, [key]: value - 1 })).toBeNull();
  }
});

it('the Family guardian fits prior messages after reserving its tool budget and complete request', () => {
  const request = { mode: 'chat', messages: [
    { role: 'user', content: 'Ancien message très long.\n'.repeat(100) },
    ...Array.from({ length: 8 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user', content: 'Message récent ' + index
    })),
    { role: 'user', content: 'Que disais-tu au sujet du « détail » ?' }
  ] };
  const relayTools = { instructions: 'Read-only.', definitions: [{ type: 'function', function: { name: 'synthetic_read' } }] };
  const limits = { model: 'small', contextSize: 32768, maxOutputTokens: 128, status: 'Synthetic status',
    familyInstructions: 'Synthetic child policy', familyDialogue: true, relayTools };
  const recent = reducedRequest({ ...request, messages: request.messages.slice(1) }, { ...limits, maxInputChars: 2048 });
  const exact = JSON.stringify({ messages: recent.messages, tools: recent.tools }).length;
  const reduced = reducedRequest(request, { ...limits, maxInputChars: exact });
  expect(reduced.messages.slice(1)).toEqual(request.messages.slice(1));
  expect(reduced.tools).toEqual(relayTools.definitions);
  expect(reducedRequest(request, { ...limits, maxInputChars: exact - 1 }).messages.at(-1)).toEqual(request.messages.at(-1));
});

it('does not describe an old or planned reservation as running or invent an ETA', () => {
  const text = describeWork(busy(), [PRIMARY], { jobs: [{ title: 'planned', state: 'reserved', hosts: [PRIMARY] }] });
  expect(text).not.toContain('planned');
  expect(text).toContain('heure de disponibilité n’est pas connue');
});

it('bounds unavailable status evidence and releases its timer and abort listener', async () => {
  const controller = new AbortController();
  expect(await boundedRead(() => new Promise(() => {}), 10, controller.signal)).toBeNull();
  const pending = boundedRead(() => new Promise(() => {}), 1000, controller.signal);
  controller.abort(new Error('human cancelled'));
  await expect(pending).rejects.toThrow('human cancelled');
});

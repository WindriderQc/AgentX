'use strict';

const {
  READ_SAMPLES,
  RELOAD_LOAD_MS,
  createPromptCacheTracker,
  promptCacheVerdict,
  promptSegments,
  sanitizePromptCache,
} = require('../../src/services/routing/promptCacheAttribution');

// Synthetic agent turns on one host and model: each agent keeps its own
// conversation, and Ollama holds one prompt cache for the model (#364).
const HOST = 'http://gpu-a:11434';
const MODEL = 'qwen35:27b';
const SECRET = 'do-not-store-this-sentence';

const system = name => `You are ${name}.\n## Tools\nUse them carefully.\n## Rules\nBe brief. ${SECRET}`;
const conversation = (name, turns) => ({
  model: MODEL,
  messages: [
    { role: 'system', content: system(name) },
    ...Array.from({ length: turns }, (_, index) => [
      { role: 'user', content: `${name} question ${index} ${'x'.repeat(400)}` },
      { role: 'assistant', content: `${name} answer ${index} ${'y'.repeat(400)}` },
    ]).flat(),
    { role: 'user', content: `${name} next question` },
  ],
});
const charsOf = payload => promptSegments(payload).reduce((sum, item) => sum + item.chars, 0);

function setup(options) {
  let clock = 1_000;
  const tracker = createPromptCacheTracker({ now: () => clock, ...options });
  const call = (payload, labels = {}, { host = HOST, model = MODEL, advance = 1_000 } = {}) => {
    clock += advance;
    return tracker.observe({ hostUrl: host, model, payload, labels });
  };
  return { tracker, call };
}

describe('prompt cache attribution', () => {
  test('a turn right after its own previous turn is warm', () => {
    const { call } = setup();
    expect(promptCacheVerdict(call(conversation('coder', 0), { kind: 'trusted-runtime' })))
      .toMatchObject({ verdict: 'untracked', lostChars: null, lostPrefillMs: null });
    const first = conversation('coder', 0);
    const observation = call(conversation('coder', 1), { kind: 'trusted-runtime' });
    // The previous turn's last user message became an answered exchange.
    expect(observation).toMatchObject({ tracked: true, interleaved: 0, interleavedBy: [] });
    expect(observation.sharedChars).toBeGreaterThan(charsOf({ messages: first.messages.slice(0, 1) }) - 1);
    expect(promptCacheVerdict(observation, { loadMs: 30, promptEvalMs: 200 }))
      .toMatchObject({ verdict: 'warm', lostChars: 0, lostPrefillMs: 0 });
  });

  test('another caller in between costs the next turn its reusable prefix, and is named', () => {
    const { call } = setup();
    const agent = { kind: 'trusted-runtime', consumerContract: 'openclaw-pipeline-runtime-v1', taskType: 'coding' };
    call(conversation('coder', 2), agent);
    call({ model: MODEL, prompt: 'Classify: hello' }, { kind: 'classifier' });
    call(conversation('nestor', 0), { kind: 'trusted-runtime', consumerContract: 'nestor-v1' });
    const next = conversation('coder', 3);
    const observation = call(next, agent);

    const reusable = charsOf(conversation('coder', 2)) - charsOf({ messages: [{ role: 'user', content: 'coder next question' }] });
    expect(observation).toMatchObject({ tracked: true, sharedChars: 0, interleaved: 2 });
    expect(observation.reusableChars).toBe(reusable);
    expect(observation.interleavedBy).toEqual([
      { kind: 'trusted-runtime', consumerContract: 'nestor-v1', taskType: null },
      { kind: 'classifier', consumerContract: null, taskType: null },
    ]);

    // Ollama evaluated the whole prompt again: the lost share of its prefill
    // is the reusable prefix over everything evaluated.
    const verdict = promptCacheVerdict(observation, { loadMs: 40, promptEvalMs: 3_000 });
    expect(verdict).toMatchObject({ verdict: 'interleaved', lostChars: reusable });
    expect(verdict.lostPrefillMs).toBe(Math.round(3_000 * reusable / charsOf(next)));
    expect(JSON.stringify(verdict)).not.toContain(SECRET);
    expect(JSON.stringify(verdict)).not.toContain('question');
  });

  test('a shared system prompt stays reusable across callers; only the rest is lost', () => {
    const { call } = setup();
    const sameSystem = (user) => ({ model: MODEL, messages: [
      { role: 'system', content: system('household') }, { role: 'user', content: user },
    ] });
    call(sameSystem('first person, long question '.repeat(20)), { kind: 'chat' });
    call(sameSystem('second person'), { kind: 'chat' });
    const followUp = { model: MODEL, messages: [
      ...sameSystem('first person, long question '.repeat(20)).messages,
      { role: 'assistant', content: 'answer' }, { role: 'user', content: 'and then?' },
    ] };
    const observation = call(followUp, { kind: 'chat' });
    const systemChars = charsOf({ messages: [{ role: 'system', content: system('household') }] });
    expect(observation.sharedChars).toBe(systemChars);
    expect(observation.reusableChars).toBeGreaterThan(systemChars);
    expect(promptCacheVerdict(observation, { promptEvalMs: 100 }))
      .toMatchObject({ verdict: 'interleaved', lostChars: observation.reusableChars - systemChars });
  });

  test('a reload loses the whole reusable prefix, interleaved or not', () => {
    const { call } = setup();
    call(conversation('coder', 1));
    const observation = call(conversation('coder', 2));
    const verdict = promptCacheVerdict(observation, { loadMs: RELOAD_LOAD_MS + 4_000, promptEvalMs: 1_000 });
    expect(verdict).toMatchObject({ verdict: 'reload', lostChars: observation.reusableChars });
    expect(verdict.lostPrefillMs).toBe(Math.round(1_000 * observation.reusableChars / observation.chars));
  });

  test('a shared prefix that the model read again is reread, once Core knows how fast it reads', () => {
    const { call, tracker } = setup();
    const verdictOf = (observation, promptEvalMs) => promptCacheVerdict(observation, { loadMs: 30, promptEvalMs }, tracker);
    call(conversation('coder', 5));
    const next = call(conversation('coder', 6));
    expect(next.sharedChars).toBeGreaterThan(next.chars * 0.8);
    // No whole-prompt read seen yet on this host and model: the timing cannot be judged.
    expect(verdictOf(next, 9_000)).toMatchObject({ verdict: 'warm', lostChars: 0 });
    // Calls with nothing to reuse read 4,000 characters in 2,000 ms; the third one settles the speed.
    for (const letter of ['z', 'q', 'w']) {
      expect(verdictOf(next, 9_000)).toMatchObject({ verdict: 'warm' });
      const unrelated = call({ model: MODEL, prompt: letter.repeat(4_000) }, { kind: 'prompt-analysis' });
      expect(verdictOf(unrelated, 2_000)).toMatchObject({ verdict: 'cold', lostChars: 0 });
    }
    call(conversation('coder', 6));
    const turn = call(conversation('coder', 7));
    expect(turn).toMatchObject({ tracked: true, interleaved: 0 });
    const wholeRead = Math.round(turn.chars / 2);
    expect(verdictOf(turn, wholeRead)).toEqual(expect.objectContaining({
      verdict: 'reread', lostChars: turn.sharedChars, lostPrefillMs: Math.round(wholeRead * turn.sharedChars / turn.chars),
    }));
    // The same turn read in the time its new part takes stays warm.
    expect(verdictOf(turn, Math.round((turn.chars - turn.sharedChars) / 2) + 40)).toMatchObject({ verdict: 'warm', lostChars: 0, lostPrefillMs: 0 });
    // Another host and model has its own speed, still unknown.
    const elsewhere = { ...turn, target: 'http://gpu-b:11434\nother-model' };
    expect(verdictOf(elsewhere, wholeRead)).toMatchObject({ verdict: 'warm' });
    // A short prompt or a small shared part is left alone.
    expect(verdictOf({ ...turn, chars: 1_500, sharedChars: 1_400, reusableChars: 1_400 }, 5_000)).toMatchObject({ verdict: 'warm' });
    expect(verdictOf({ ...turn, sharedChars: 100, reusableChars: 100 }, wholeRead)).toMatchObject({ verdict: 'warm' });
    expect(sanitizePromptCache({ verdict: 'reread', chars: 10, sharedChars: 8, reusableChars: 8, lostChars: 8, lostPrefillMs: 4 }))
      .toMatchObject({ verdict: 'reread', lostChars: 8 });
  });

  test('a cache hit taken for a whole read does not set the reading speed', () => {
    const { call, tracker } = setup();
    const TARGET = `${HOST}\n${MODEL}`;
    const cold = (letter, promptEvalMs, loadMs = 30) => promptCacheVerdict(
      call({ model: MODEL, prompt: letter.repeat(20_000) }, { kind: 'prompt-analysis' }), { loadMs, promptEvalMs }, tracker,
    );
    call(conversation('coder', 1));
    // The model still held these prompts: 20,000 characters "read" in 250 ms.
    for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) expect(cold(letter, 250)).toMatchObject({ verdict: 'cold' });
    // Two whole reads (2,000 ms) among them are not yet enough to say so.
    cold('g', 2_000);
    cold('h', 1_800);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(250 / 20_000);
    // The third one is: the speed is theirs, whatever the number of hits around.
    cold('i', 2_200);
    for (const letter of ['j', 'k', 'l', 'm']) cold(letter, 250);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(2_000 / 20_000);
    // One call slowed by something else, or read while the model loaded, does not move it.
    cold('n', 30_000);
    cold('o', 30_000, RELOAD_LOAD_MS + 5_000);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(2_000 / 20_000);

    call(conversation('coder', 40));
    const turn = call(conversation('coder', 41));
    expect(turn.sharedChars).toBeGreaterThan(turn.chars * 0.9);
    const hit = Math.round(turn.chars * 0.02);
    const wholeRead = Math.round(turn.chars * 0.09);
    expect(promptCacheVerdict(turn, { loadMs: 30, promptEvalMs: hit }, tracker)).toMatchObject({ verdict: 'warm' });
    expect(promptCacheVerdict(turn, { loadMs: 30, promptEvalMs: wholeRead }, tracker)).toMatchObject({ verdict: 'reread' });
  });

  test('a call recorded twice teaches its speed once, and a reload teaches none', () => {
    const { call, tracker } = setup();
    const TARGET = `${HOST}\n${MODEL}`;
    call(conversation('coder', 1));
    const first = call({ model: MODEL, prompt: 'a'.repeat(4_000) });
    for (let times = 0; times < 4; times += 1) promptCacheVerdict(first, { loadMs: 30, promptEvalMs: 400 }, tracker);
    expect(tracker.readMsPerChar(TARGET)).toBeNull();
    promptCacheVerdict(call({ model: MODEL, prompt: 'b'.repeat(4_000) }), { loadMs: 30, promptEvalMs: 400 }, tracker);
    const reloaded = call(conversation('coder', 2));
    expect(promptCacheVerdict(reloaded, { loadMs: RELOAD_LOAD_MS, promptEvalMs: 400 }, tracker)).toMatchObject({ verdict: 'reload' });
    expect(tracker.readMsPerChar(TARGET)).toBeNull();
    promptCacheVerdict(call({ model: MODEL, prompt: 'c'.repeat(4_000) }), { loadMs: 30, promptEvalMs: 400 }, tracker);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(0.1);
  });

  test('samples from before a restart are taken back once, ahead of the new ones', () => {
    const { tracker } = setup();
    const TARGET = `${HOST}\n${MODEL}`;
    expect(tracker.readsRestored(TARGET)).toBe(false);
    tracker.learnRead(TARGET, 20_000, 250); // a hit, right after the restart
    tracker.restoreReads(TARGET, [0.09, Number.NaN, 0.1, -1, 0.11]);
    expect(tracker.readsRestored(TARGET)).toBe(true);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(0.1);
    tracker.restoreReads(TARGET, [5, 5, 5]);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(0.1);
    // Only the last READ_SAMPLES samples count: older ones leave as new ones arrive.
    for (let index = 0; index < READ_SAMPLES; index += 1) tracker.learnRead(TARGET, 10_000, 5_000);
    expect(tracker.readMsPerChar(TARGET)).toBeCloseTo(0.5);
    tracker.restoreReads('elsewhere', null);
    expect(tracker.readsRestored('elsewhere')).toBe(true);
    expect(tracker.readMsPerChar('elsewhere')).toBeNull();
  });

  test('nothing reusable is cold, and an unmeasured prefill leaves the lost time unknown', () => {
    const { call } = setup();
    call(conversation('coder', 1));
    const unrelated = call({ model: MODEL, prompt: 'Summarise the weather.' }, { kind: 'prompt-analysis' });
    expect(promptCacheVerdict(unrelated, { loadMs: 9_000 })).toMatchObject({ verdict: 'cold', lostChars: 0, lostPrefillMs: null });
    const back = call(conversation('coder', 2));
    expect(promptCacheVerdict(back)).toMatchObject({ verdict: 'interleaved', lostPrefillMs: null });
  });

  test('each host and model keeps its own history, bounded', () => {
    const { call } = setup({ history: 2, maxTargets: 1 });
    call(conversation('coder', 1));
    expect(call(conversation('coder', 2), {}, { model: 'other-model' })).toMatchObject({ tracked: false });
    // The other model evicted the first target.
    expect(call(conversation('coder', 2))).toMatchObject({ tracked: false });
    call({ model: MODEL, prompt: 'one' });
    call({ model: MODEL, prompt: 'two' });
    // Only the last two requests are compared: the coder turn is forgotten.
    expect(call(conversation('coder', 3))).toMatchObject({ tracked: true, reusableChars: 0 });
  });

  test('embeddings and bare loads are not observed', () => {
    const { call } = setup();
    expect(call({ model: MODEL, input: ['text'] })).toBeNull();
    expect(call({ model: MODEL, prompt: '' })).toBeNull();
    expect(call({ model: MODEL, messages: [] })).toBeNull();
    expect(call(conversation('coder', 0))).toMatchObject({ tracked: false });
  });

  test('a generate prompt is compared by paragraph', () => {
    const { call } = setup();
    call({ model: MODEL, system: 'Judge.', prompt: 'Rubric.\n\nAnswer A.\n\nScore it.' });
    const observation = call({ model: MODEL, system: 'Judge.', prompt: 'Rubric.\n\nAnswer B.\n\nScore it.' });
    expect(observation.sharedChars).toBe('Judge.'.length + 'Rubric.\n\n'.length);
  });

  test('read and write keep labels and counts only', () => {
    expect(sanitizePromptCache({ verdict: 'unknown' })).toBeNull();
    expect(sanitizePromptCache({
      verdict: 'interleaved', chars: 10, sharedChars: 2, reusableChars: 8, lostChars: 6, lostPrefillMs: 30,
      sincePreviousMs: 5, interleaved: 1, prompt: SECRET,
      interleavedBy: [{ kind: 'chat', consumerContract: 'has spaces', taskType: 'x'.repeat(80), text: SECRET }],
    })).toEqual({
      verdict: 'interleaved', chars: 10, sharedChars: 2, reusableChars: 8, lostChars: 6, lostPrefillMs: 30,
      sincePreviousMs: 5, interleaved: 1,
      interleavedBy: [{ kind: 'chat', consumerContract: null, taskType: null }],
    });
    expect(promptCacheVerdict({ tracked: true, chars: 10, sharedChars: 50, reusableChars: 99 }))
      .toMatchObject({ sharedChars: 10, reusableChars: 10, verdict: 'warm' });
  });
});

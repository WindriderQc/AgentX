'use strict';

const { describeGenerationControls, getModelGenerationControls } = require('../../src/services/modelGenerationControls');
const { chatSamplingOptions } = require('../../src/services/chat/chatSamplingOptions');

const manifest = { renderer: 'qwen4', thinking: { values: [false, 'low', 'medium', 'high', 'xhigh', 'max'], default: 'high' },
  parameters: 'temperature 1\ntop_k 20\npresence_penalty 0\ncontext_length 2048\nmin_p invalid' };

test('reports native sampling values and the distinct efforts of the installed renderer', () => {
  const values = describeGenerationControls(manifest);
  expect(values.thinkingValues).toEqual([false, 'low', 'high', 'xhigh']);
  expect(values.advertisedThinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  expect(values.defaultThink).toBe('high');
  expect(values.samplingDefaults).toEqual({ temperature: 1, top_k: 20, presence_penalty: 0 });
  expect(describeGenerationControls({ ...manifest, renderer: 'another' }).thinkingLevels).toContain('medium');
  expect(describeGenerationControls({ capabilities: ['thinking'] }).thinkingLevels).toEqual([]);
  expect(describeGenerationControls(null).source).toBe('unavailable');
});

test('does not introduce a display level absent from a shorter native manifest', () => {
  const values = describeGenerationControls({ renderer: 'qwen4', thinking: { values: [false, 'medium'], default: 'medium' } });
  expect(values.thinkingValues).toEqual([false, 'medium']);
  expect(values.defaultThink).toBe('medium');
  expect(values.advertisedThinkingLevels).toEqual(['medium']);
  expect(describeGenerationControls(null).advertisedThinkingLevels).toEqual([]);
});

test('reads only the selected manifest and reports absence on transport failure', async () => {
  const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => manifest }));
  const values = await getModelGenerationControls('http://fixture:11434/', 'local', { fetchImpl });
  expect(fetchImpl).toHaveBeenCalledWith('http://fixture:11434/api/show', expect.objectContaining({ redirect: 'error' }));
  expect(values.thinkingLevels).toEqual(['low', 'high', 'xhigh']);
  fetchImpl.mockRejectedValueOnce(new Error('disconnected'));
  expect((await getModelGenerationControls('http://fixture:11434/', 'local', { fetchImpl })).thinkingLevels).toEqual([]);
});

test('uses the recipe supported by the dispatched model and preserves independent output options', async () => {
  const read = jest.fn(async () => describeGenerationControls(manifest));
  const opts = await chatSamplingOptions({ sampling_preset: 'qwen4-direct', temperature: 2, num_predict: 64 }, 'host', 'model', null, read);
  expect(opts).toEqual({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1, num_predict: 64 });
  expect(read).toHaveBeenCalledWith('host', 'model', { signal: null });
  read.mockResolvedValueOnce(describeGenerationControls(null));
  await expect(chatSamplingOptions({ sampling_preset: 'qwen4-direct' }, 'other', 'model', null, read)).rejects.toMatchObject({ code: 'UNSUPPORTED_SAMPLING_PRESET' });
  read.mockClear();
  expect(await chatSamplingOptions({ num_predict: 48 }, 'host', 'model', null, read)).toEqual({ num_predict: 48 });
  expect(read).not.toHaveBeenCalled();
  expect(await chatSamplingOptions({ presence_penalty: 0, frequency_penalty: 1 }, 'host', 'model', null, read)).toEqual({ presence_penalty: 0 });
});

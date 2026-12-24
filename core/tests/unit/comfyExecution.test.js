'use strict';
const { createComfyExecution } = require('../../src/services/images/comfyExecution');

test('a prepared graph is single-use even while submission is pending or its acknowledgement is lost', async () => {
  const ack = Promise.withResolvers();
  const client = { ready: jest.fn(), json: jest.fn().mockResolvedValue({}), submit: jest.fn(() => ack.promise) };
  const engine = createComfyExecution({}, client);
  const plan = await engine.prepare({
    operationId: 'original', jobId: 'job-original', references: [],
    profile: { family: 'klein', steps: 4, diffusion: 'fixture', encoder: 'encoder', vae: 'vae' },
    request: { prompt: 'Sailboat', width: 512, height: 512, seed: 42 }
  }, { assertOwned: jest.fn(), cancelled: async () => false });
  expect(client.submit).not.toHaveBeenCalled();
  const pending = plan.submit();
  await expect(plan.submit()).rejects.toMatchObject({ runtimeUnknown: true });
  ack.reject(new Error('Lost reply'));
  await expect(pending).rejects.toThrow('Lost reply');
  await expect(plan.submit()).rejects.toMatchObject({ runtimeUnknown: true });
  expect(client.submit).toHaveBeenCalledTimes(1);
  expect(client.submit).toHaveBeenCalledWith('job-original', plan.execution.graph, { previews: false });
  expect(engine.recovery).not.toHaveProperty('submit');
  expect(engine.recovery).not.toHaveProperty('prepare');
});

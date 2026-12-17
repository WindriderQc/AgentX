'use strict';
const { createComfyClient } = require('./comfyClient');
const { buildExecution } = require('./recipeExecution');
const { CONTRACT } = require('./livePreviews');

// Bound to the selected worker. Core owns admission, the durable dispatch
// fence, the archive and the decision to restore. No queue or database here.
function createComfyExecution(config, client = createComfyClient(config.workerUrl)) {
  async function prepare({ operationId, jobId, profile, request, references, opportunistic, temporary },
    { assertOwned, cancelled, onPreviews }) {
    if (opportunistic) {
      await client.ready(profile, { requireQueueProof: true, ...(temporary && { requireOutputRemoval: true }) });
    } else await client.ready(profile);
    const stats = await client.json('/system_stats');
    const device = stats.devices?.[0];
    if (device && device.vram_free < device.vram_total * (config.minFreeVramRatio ?? 0.75)) {
      throw new Error('GPU used by another application. New request required.');
    }
    const refs = [];
    for (let i = 0; i < references.length; i++) {
      await assertOwned();
      refs.push(await client.upload(references[i], `agentx-${operationId}-${i}.png`));
    }
    if (await cancelled()) throw Object.assign(new Error('Image request cancelled'), { cancelled: true });
    const execution = buildExecution(profile, request, refs, operationId);
    const previews = Boolean(onPreviews) && stats.previews?.contract === CONTRACT;
    let sent = false;
    // Core persists and verifies this exact plan before calling submit. A
    // rejected or lost acknowledgement never makes the plan reusable.
    async function submit() {
      if (sent) throw Object.assign(new Error('Image submission already attempted'), { runtimeUnknown: true });
      sent = true;
      const response = await client.submit(jobId, execution.graph, { previews });
      if (previews && response?.agentxPreview === true) onPreviews(options => client.readPreviews(jobId, options));
    }
    const observe = onTerminal => client.observe(jobId, { timeoutMs: config.timeoutMs, cancelled, assertOwned, onTerminal });
    return { execution, submit, observe };
  }

  // Recovery can only inspect the original job and release its allocation.
  // Some residents may already be back on the device after a crash.
  const recovery = {
    async terminal(jobId) {
      const item = (await client.json(`/history/${jobId}`))[jobId];
      if (!['success', 'error'].includes(item?.status?.status_str)) return null;
      const complete = item.status.status_str === 'success' && item.status.completed;
      return { output: complete ? item.outputs?.save?.images?.[0] : null };
    },
    release: assertOwned => client.free(assertOwned, false)
  };
  return {
    prepare, recovery,
    read: output => client.read(output),
    release: (assertOwned, onReleased) => client.free(assertOwned, true, config.releasedVramRatio ?? 0.85, onReleased),
    discardOutput: (jobId, sha256) => client.discardOutput(jobId, sha256)
  };
}
module.exports = { createComfyExecution };

'use strict';
const fetch = require('node-fetch');
const { decode } = require('./codec');
const { MAX_OUTPUT_PIXELS } = require('./sizes');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_PREVIEW_BASE64 = 4 * Math.ceil(MAX_PREVIEW_BYTES / 3);
const MAX_PREVIEW_LINE = MAX_PREVIEW_BASE64 + 160;

function createComfyClient(base, fetchImpl = fetch) {
  async function json(route, body, method = body === undefined ? 'GET' : 'POST', timeout = 15000) {
    const r = await fetchImpl(`${base}${route}`, { method, timeout, redirect: 'error',
      ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    if (!r.ok) throw Object.assign(new Error(`Image worker HTTP ${r.status}`), { status: r.status });
    const text = await r.text();
    return text ? JSON.parse(text) : {};
  }
  async function ready(profile, { allowBusy = false, requireQueueProof = false, requireOutputRemoval = false } = {}) {
    const [stats, queue, nodes] = await Promise.all([json('/system_stats'), json('/queue'), json('/object_info')]);
    if (requireOutputRemoval && stats?.outputRemoval?.contract !== 'agentx.image-output-removal/v1') {
      throw new Error('Image worker output removal contract is unavailable');
    }
    if (requireQueueProof && (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending))) {
      throw new Error('Image worker queue state is unavailable');
    }
    if (!allowBusy && (queue.queue_running?.length || queue.queue_pending?.length)) throw new Error('Image worker is already busy');
    for (const [node, input, value] of [
      ['UNETLoader', 'unet_name', profile.diffusion], ['CLIPLoader', 'clip_name', profile.encoder], ['VAELoader', 'vae_name', profile.vae]
    ]) {
      if (!nodes[node]?.input?.required?.[input]?.[0]?.includes(value)) throw new Error('Image model is not installed');
    }
    if (profile.family === 'flux3-distilled') {
      if (!nodes.CLIPLoader.input.required.clip_name[0].includes(profile.captioner)) throw new Error('Image captioner is not installed');
      const { width, height } = profile.qualifiedSizes[0];
      const graph = require('./distilledCreation').creationGraph(profile, { width, height, seed: 1, prompt: 'test' }, [],
        '00000000-0000-4000-8000-000000000001');
      // PreviewAny accepts any linked output. This graph always feeds it a string.
      if (nodes.PreviewAny?.input?.required?.source?.[0] === '*') nodes.PreviewAny.input.required.source[0] = 'STRING';
      if (require('./qualification/graphCheck').graphIssues(graph, nodes).length) throw new Error('Incompatible image creation worker');
    }
    return stats;
  }
  async function upload(bytes, name) {
    const boundary = `agentx-${require('node:crypto').randomUUID()}`;
    const data = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`),
      bytes, Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--${boundary}--\r\n`)]);
    const r = await fetchImpl(`${base}/upload/image`, { method: 'POST', timeout: 30000,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body: data });
    if (!r.ok) throw new Error('Image reference upload failed');
    const result = await r.json();
    if (result.name !== name || result.subfolder) throw new Error('Image worker returned an unexpected upload path');
    return result.name;
  }
  async function submit(id, prompt, { previews = false } = {}) {
    // No retry: ComfyUI does not deduplicate a client-supplied prompt_id.
    let r;
    try { r = await json('/prompt', { prompt_id: id, client_id: id, prompt, ...(previews && { agentxPreview: true }) }, 'POST', 120000); }
    catch (error) { if (error.status === 400) error.notSubmitted = true; throw error; }
    if (r.prompt_id !== id) throw new Error('Image worker did not retain the operation identity');
    return r;
  }
  async function readPreviews(id, { signal, onFrame }) {
    const response = await fetchImpl(`${base}/api/jobs/${id}/previews`, { signal, timeout: 5000, redirect: 'error' });
    try {
      if (!response.ok || response.headers.get('content-type') !== 'application/x-ndjson') return;
      let pending = '', lastStep = 0;
      for await (const chunk of response.body) {
        const lines = (pending + chunk.toString('utf8')).split('\n');
        pending = lines.pop();
        if (pending.length > MAX_PREVIEW_LINE) throw new Error('Oversized image preview');
        for (const line of lines) {
          if (!line) continue; // Keepalive while ComfyUI loads the model.
          if (line.length > MAX_PREVIEW_LINE) throw new Error('Oversized image preview');
          const { jobId, step, total, jpeg } = JSON.parse(line);
          if (jobId !== id || !Number.isInteger(step) || !Number.isInteger(total)
            || step <= lastStep || step > total || total > 50 || typeof jpeg !== 'string'
            || jpeg.length > MAX_PREVIEW_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(jpeg)) continue;
          const bytes = Buffer.from(jpeg, 'base64');
          if (bytes.length < 4 || bytes.length > MAX_PREVIEW_BYTES
            || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) continue;
          lastStep = step;
          onFrame({ step, total, jpeg });
        }
      }
    } finally { response.body?.destroy(); }
  }
  async function observe(id, { timeoutMs, cancelled, assertOwned, onTerminal }) {
    const end = Date.now() + timeoutMs;
    let cancelSent = false;
    while (Date.now() < end + 60000) {
      await assertOwned();
      if (!cancelSent && (await cancelled() || Date.now() >= end)) {
        await json(`/api/jobs/${id}/cancel`, {}); cancelSent = true;
      }
      const history = await json(`/history/${id}`);
      const item = history[id];
      if (item?.status && ['success', 'error'].includes(item.status.status_str)) {
        await onTerminal();
        const output = item.outputs?.save?.images?.[0];
        if (item.status.status_str !== 'success' || !item.status.completed || !output) {
          throw Object.assign(new Error(cancelSent ? 'Image generation cancelled' : 'Image generation failed'), { terminal: true, cancelled: cancelSent });
        }
        if (output.type !== 'output' || !/^[a-zA-Z0-9_.-]+\.png$/.test(output.filename) || output.subfolder !== 'agentx') throw Object.assign(new Error('Unexpected image output path'), { terminal: true });
        return output;
      }
      await sleep(1000);
    }
    throw new Error('Image worker outcome is unknown; recovery is required');
  }
  async function read(output) {
    if (output?.type !== 'output' || output.subfolder !== 'agentx' || !/^[a-zA-Z0-9_.-]+\.png$/.test(output.filename || '')) throw new Error('Unexpected image output path');
    const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: 'output' });
    const r = await fetchImpl(`${base}/view?${query}`, { timeout: 30000, size: 50 * 1024 * 1024 });
    if (!r.ok) throw new Error('Image output is unavailable');
    const bytes = await r.buffer(); decode(bytes, MAX_OUTPUT_PIXELS); return bytes;
  }
  // releasedRatio: share of the card that must be free once the worker let go,
  // lower on a desktop whose screen keeps part of the card.
  // onReleased receives the worker's answer (its optional resource receipt) before memory is checked.
  async function free(assertOwned, requireEmptyGpu = true, releasedRatio = 0.85, onReleased = () => {}) {
    await assertOwned();
    const q = await json('/queue');
    if (!Array.isArray(q?.queue_running) || !Array.isArray(q?.queue_pending)) throw new Error('Image worker queue state is unavailable');
    if (q.queue_running?.length || q.queue_pending?.length) throw new Error('Worker has unfinished work');
    const released = await json('/free', { unload_models: true, free_memory: true });
    try { onReleased(released); } catch { /* A receipt never blocks or changes the release. */ }
    for (let i = 0; i < 30; i++) {
      await assertOwned();
      const stats = await json('/system_stats');
      const device = stats.devices?.[0];
      if (device && device.torch_vram_total - device.torch_vram_free < 256 * 1024 * 1024
        && (!requireEmptyGpu || device.vram_free > device.vram_total * releasedRatio)) return stats;
      await sleep(1000);
    }
    throw new Error('Image worker memory release is unverified');
  }
  async function discardOutput(jobId, sha256) {
    if (!/^[a-f0-9-]{36}$/.test(jobId || '') || !/^[a-f0-9]{64}$/.test(sha256 || '')) throw new Error('Exact output identity required');
    return json(`/api/jobs/${jobId}/discard-output`, { sha256 });
  }
  return { json, ready, upload, submit, readPreviews, observe, read, free, discardOutput };
}
module.exports = { createComfyClient };

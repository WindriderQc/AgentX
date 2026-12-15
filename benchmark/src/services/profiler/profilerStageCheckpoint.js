'use strict';
const crypto = require('node:crypto');
const Checkpoint = require('../../../models/ProfilerStageCheckpoint');
const Performance = require('../../../models/ModelPerformanceProfile');
const ContextProfile = require('../../../models/ModelContextProfile');
const { canonicalArtifact, canonicalValue } = require('./profilerAuthorityReceipt');
const { loadHostPreference } = require('./contextProposalService');
const { normalizeModelTag } = require('../../../../shared/modelNames');
const { currentStageAuthority } = require('./profilerMutationObservation');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');
const direct = { measure: (_key, operation) => operation(), summary: () => null, finish: async () => {} };

function inventory(models) {
  if (!Array.isArray(models)) return null;
  return models.map(row => ({
    model: row.name || row.model, digest: row.digest, context: row.context_length,
    size: row.size, vram: row.size_vram
  })).sort((a, b) => String(a.model).localeCompare(String(b.model)));
}

function planDigest({ artifact, settings, pins, residents, siblingEndpoints, env = process.env }) {
  const controls = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(PROFILER_|CONTEXT_PROBE_|HOST_TEST_|AGENTX_BUILD_REVISION$)/.test(key)));
  // Increment for changes to the Full measurement and journal contracts.
  return digest({ version: 4, artifact: canonicalArtifact(artifact), driverPreparationId: artifact.driverPreparationId,
    runtime: { ollamaVersion: artifact.runtime?.ollamaVersion, gpuDriver: artifact.runtime?.gpuDriver },
    settings, controls, pins, residents, siblingEndpoints });
}

function checkpointId(hostId, modelName, driverPreparationId) {
  return digest([hostId, normalizeModelTag(modelName), driverPreparationId || null]);
}

async function openStageCheckpoint({ depth, artifact, settings, residents, siblingEndpoints, notify, afterCheckpoint }, deps = {}) {
  if (depth !== 'full') return direct;
  const authority = (deps.getAuthority || currentStageAuthority)();
  if (!authority || !artifact.registryQualified) return direct;
  const id = checkpointId(artifact.hostId, artifact.model, artifact.driverPreparationId);
  const model = deps.model || Checkpoint;
  await authority.assertSettled();
  const old = await model.findById(id).lean();
  const pref = await (deps.getPreference || loadHostPreference)(artifact.hostUrl);
  const gpuDriver = artifact.runtime?.gpuDriver || null;
  if (!artifact.runtime?.ollamaVersion || !residents || pref === undefined || (old?.measuredGpuDriver && !gpuDriver)) {
    if (!old) return direct;
    throw Object.assign(new Error('Cannot revalidate the saved Full plan while runtime identity is unavailable. Saved measurements were kept.'),
      { code: 'PROFILER_RESUME_IDENTITY_UNAVAILABLE' });
  }
  const pins = { residencyMode: pref?.residencyMode || null, pinnedModels: pref?.pinnedModels || [] };
  const key = planDigest({ artifact, settings, pins, residents, siblingEndpoints });
  const published = deps.published || (seriesId => Performance.exists({
    modelName: artifact.model, hostId: artifact.hostId, 'profile.stageHistory.seriesId': seriesId,
    authorityState: 'authoritative', active: true, stale: { $ne: true }
  }));
  const contextCurrent = deps.contextCurrent || (snapshotId => ContextProfile.exists({
    hostUrl: artifact.hostUrl, modelName: artifact.model, artifactDigest: artifact.digest,
    runtimeFingerprint: artifact.runtimeFingerprint, 'latestEvidence.snapshotId': snapshotId,
    authorityState: 'authoritative', stale: { $ne: true }
  }));
  const priorContext = old?.stages?.context_probe?.value;
  const resume = old?.planDigest === key && !await published(old.seriesId)
    && (!priorContext || (priorContext._id && await contextCurrent(priorContext._id)));
  const seriesId = resume ? old.seriesId : crypto.randomUUID();
  const owner = { ownerEpoch: authority.ownerEpoch, workloadId: authority.workloadId };
  const init = { ...owner, planDigest: key, measuredGpuDriver: gpuDriver, seriesId, modelName: artifact.model, hostId: artifact.hostId };
  if (!resume) Object.assign(init, { stages: {}, cells: {} });
  await authority.assertSettled();
  const head = await model.findOneAndUpdate({ _id: id, ownerEpoch: old ? old.ownerEpoch : { $exists: false } },
    { $set: init }, { upsert: !old, new: true }).lean();
  if (!head) throw new Error('The Full checkpoint writer changed; reload the run.');
  const filter = { _id: id, ...owner, planDigest: key, seriesId };
  const stages = head.stages || {};
  const cells = head.cells || {};
  const reused = [];
  function record(value) {
    return { value: canonicalValue(value), workloadId: owner.workloadId, measuredAt: new Date() };
  }
  async function update(changes) {
    await authority.assertSettled();
    const result = await model.updateOne(filter, changes);
    if (result.matchedCount !== 1) throw new Error('The Full checkpoint writer changed before saving a stage.');
  }
  const history = rows => Object.fromEntries(Object.entries(rows).map(([name, row]) =>
    [name, { workloadId: row.workloadId, measuredAt: row.measuredAt }]));
  return {
    async measure(name, operation, accepts = () => true) {
      if (Object.hasOwn(stages, name) && accepts(stages[name].value)) {
        await authority.assertSettled();
        reused.push(name);
        notify(name, { message: 'Resumed the saved ' + name.replaceAll('_', ' ') + ' stage.' });
        // The caller enriches baseline profileData as it goes. Keep the saved measurement immutable.
        return structuredClone(stages[name].value);
      }
      const value = await operation();
      if (name === 'prefill_decode_matrix' && value.cells?.some(cell => cell.status === 'error')) {
        // Keep the successful individual cells available if a later stage interrupts the run.
        await authority.assertSettled();
        return value;
      }
      const entry = record(value);
      // Once a matrix is whole, its cell measurements already live in the
      // stage. Retain only their provenance in the per-cell index.
      const compactCells = name === 'prefill_decode_matrix' ? { cells: history(cells) } : {};
      await update({ $set: { ['stages.' + name]: entry, ...compactCells } });
      stages[name] = entry;
      afterCheckpoint?.();
      return value;
    },
    readCell(key) {
      return Object.hasOwn(cells, key) ? cells[key].value : null;
    },
    async saveCell(key, cell) {
      const entry = record(cell);
      await update({ $set: { ['cells.' + key]: entry } });
      cells[key] = entry;
      afterCheckpoint?.();
    },
    summary: () => ({ seriesId, stages: history(stages), cells: history(cells), reusedStages: [...reused] }),
    async finish() {
      await authority.assertSettled();
      await model.deleteOne(filter);
    }
  };
}

async function readStageCheckpoint(hostId, modelName, driverPreparationId) {
  const row = await Checkpoint.findById(checkpointId(hostId, modelName, driverPreparationId)).lean();
  if (!row) return null;
  return { modelName: row.modelName, hostId: row.hostId, seriesId: row.seriesId, updatedAt: row.updatedAt,
    stages: Object.keys(row.stages || {}), matrixCells: Object.keys(row.cells || {}).length };
}

async function listUnfinishedFullModels(hostId, candidates) {
  const rows = await Checkpoint.find({ _id: { $in: candidates.map(name => checkpointId(hostId, name)) } })
    .select('modelName').lean();
  const saved = new Set(rows.map(row => normalizeModelTag(row.modelName)));
  return new Set(candidates.filter(name => saved.has(normalizeModelTag(name))));
}

module.exports = { openStageCheckpoint, readStageCheckpoint, listUnfinishedFullModels, inventory, planDigest };

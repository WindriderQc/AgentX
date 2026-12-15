'use strict';
const mongoose = require('mongoose');

/**
 * PinnedModelEntry — one "keep this model loaded" declaration on a host.
 * Replaces the old dual representation of `defaultModels`/`pinnedModel`
 * + top-level `keepAlive` / `contextSize` / `autoRestore`.
 *
 * The schema is strict; obsolete field names written by unsupported clients
 * are ignored.
 */
const PinnedModelEntrySchema = new mongoose.Schema({
  model: {
    type: String,
    required: true,
    trim: true
  },
  keepAlive: {
    type: Number,
    default: -1
  },
  contextSize: {
    type: Number,
    default: 0,
    min: 0
  },
  autoRestore: {
    type: Boolean,
    default: true
  },
  // CPU threads Ollama may use for this pin (num_thread). Unset keeps
  // Ollama's own choice; a CPU host sets it to leave cores to its neighbours.
  numThread: {
    type: Number,
    min: 1,
    max: 256
  },
  // Speculative draft length for this model on this host. Zero disables drafting.
  draftNumPredict: { type: Number, min: 0, max: 32, validate: Number.isSafeInteger }
}, { _id: false });

const BenchmarkResidentSnapshotSchema = new mongoose.Schema({
  model: { type: String, required: true, trim: true },
  digest: { type: String, required: true, trim: true },
  artifactSize: { type: Number, required: true, min: 0 },
  sizeVram: { type: Number, required: true, min: 0 },
  contextLength: { type: Number, default: null },
  keepAlive: { type: Number, default: null },
  expiresAt: { type: Date, default: null }
}, { _id: false });

// Operator observation of the Ollama process, independent of residency intent.
// No default: an unobserved host must not appear to have a known limit.
const OllamaConcurrencySchema = new mongoose.Schema({
  numParallel: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  observedAt: { type: Date, required: true },
  source: { type: String, required: true, enum: ['process-environment', 'startup-log'] }
}, { _id: false });

const HostPreferenceSchema = new mongoose.Schema({
  hostUrl: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    index: true
  },
  // Configured host id: an env bootstrap slot or an inference host registry id.
  hostKey: {
    type: String,
    required: true,
    match: /^[a-z0-9][a-z0-9-]{0,31}$/
  },
  displayName: {
    type: String,
    default: ''
  },
  /**
   * pinnedModels — array of models to keep loaded on this host.
   * Supersedes legacy `defaultModels` + `pinnedModel`.
   */
  pinnedModels: {
    type: [PinnedModelEntrySchema],
    default: []
  },
  maxConcurrentModels: {
    type: Number,
    default: 1,
    min: 1
  },
  ollamaConcurrency: { type: OllamaConcurrencySchema, default: null },
  vramTotalMiB: {
    type: Number,
    default: 0,
    min: 0
  },
  // Operator note, not measured GPU use or a scheduler reservation.
  vramReservedMiB: {
    type: Number,
    default: 0,
    min: 0
  },
  gpu: {
    model: { type: String, default: '' },
    computeCapability: { type: String, default: '' },
    driver: { type: String, default: '' }
  },
  // Operator notes; these are not verified service placement observations.
  tags: {
    type: [String],
    default: []
  },
  // Persisted runtime hints, not current observations. Reporting reads /api/ps.
  // Primary-loaded model hint, kept for back-compat with callers that only
  // care about "one model per host". New code should read loadedModels[] —
  // on multi-model hosts (for example, an inference + embedding model pair)
  // this scalar drops everything after the first running model.
  loadedModel: {
    type: String,
    default: null
  },
  loadedModels: {
    type: [String],
    default: []
  },
  status: {
    type: String,
    enum: ['ready', 'swapping', 'restoring', 'offline', 'idle', 'benchmarking'],
    default: 'idle'
  },
  // ── Benchmark coordination ─────────────────────────────────
  // When a benchmark batch claims a host, we stash the previous status
  // here so we can restore it when the batch finishes.
  benchmarkClaim: {
    batchId: { type: String, default: null },
    claimGeneration: { type: String, default: null },
    admissionId: { type: String, default: null },
    admissionGeneration: { type: String, default: null },
    admissionPrincipal: { type: String, default: null },
    prevStatus: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    estimatedDurationMs: { type: Number, default: null },
    source: { type: String, default: null },
    owner: { type: String, default: null },
    note: { type: String, default: null },
    heartbeatAt: { type: Date, default: null },
    heartbeatTtlMs: { type: Number, default: null },
    // A release first acquires this single-writer finalization fence. Runtime
    // restoration and the terminal claim clear are both bound to the token so
    // two release/reaper paths cannot mutate the same host concurrently.
    finalizeToken: { type: String, default: null },
    finalizingAt: { type: Date, default: null },
    // Exact Ollama residency captured after the claim CAS succeeds but before
    // the caller is allowed to mutate the host. Release restores and verifies
    // this snapshot while the same claim generation is still active.
    preClaimRuntime: {
      capturedAt: { type: Date, default: null },
      source: { type: String, default: null },
      exact: { type: Boolean, default: false },
      identityDigest: { type: String, default: null },
      residents: { type: [BenchmarkResidentSnapshotSchema], default: [] },
      error: { type: String, default: null }
    }
  },
  // Durable, service-authenticated recovery receipt for an ambiguous HTTP
  // release response. Hidden from ordinary/operator preference reads because
  // claim generations are bearer capabilities.
  lastBenchmarkReleaseReceipt: {
    type: mongoose.Schema.Types.Mixed,
    default: null,
    select: false
  },
  // ── Pin auto-restore grace period ─────────────
  // Timestamp of the first reconciler tick that observed the pinned
  // model(s) displaced on this host. The reconciler sets this on the tick
  // that first sees a displacement and clears it once the pin is back
  // (either because someone reloaded it or because we restored it after
  // the grace period elapsed). The grace itself is `PIN_RESTORE_GRACE_MS`
  // (env-driven, default 120_000ms / 2 minutes); the reconciler waits for
  // `now - pinFirstDisplacedAt >= PIN_RESTORE_GRACE_MS` before warming the
  // pin again. This protects active chat / profiler / unrelated callers
  // that legitimately swapped the pin out — the benchmark-claim check fires
  // first for benchmark batches, the grace then catches everyone else.
  pinFirstDisplacedAt: {
    type: Date,
    default: null
  },
  // Set by the reconciler while a pinned resident is not wholly in VRAM
  // (Ollama `size_vram < size`): the host booted without its GPU driver, or
  // the pin context crowds out a co-resident. Cleared when the pins fit again.
  pinVramSpill: {
    type: new mongoose.Schema({
      detectedAt: { type: Date, required: true },
      models: [{
        _id: false,
        model: { type: String, required: true },
        size: { type: Number, required: true },
        sizeVram: { type: Number, required: true }
      }]
    }, { _id: false }),
    default: null
  },
  // ── Session hold ────────────────────────────────────────────
  // A trusted extension keeps one model resident on this host for an
  // interactive session (for example a private Open lane on a host that
  // cannot hold both the pinned everyday model and the session model).
  // While `expiresAt` is in the future: the reconciler leaves the displaced
  // pin alone, the admission guard refuses other models on this host, and a
  // benchmark claim cannot acquire it. Every touch pushes `expiresAt`
  // forward by `idleTtlMs`; release or expiry forfeits the remaining pin
  // grace so the pin returns on the next reconciler tick.
  sessionHold: {
    holdId: { type: String, default: null },
    owner: { type: String, default: null },
    model: { type: String, default: null },
    note: { type: String, default: null },
    claimedAt: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    idleTtlMs: { type: Number, default: null },
    expiresAt: { type: Date, default: null },
    // Context the session's turns will request (Ollama num_ctx). The warm-up
    // loads the model at this context so the first turn does not reload it.
    numCtx: { type: Number, default: null }
  }
}, {
  timestamps: true,
  collection: 'hostpreferences'
});

module.exports = mongoose.model('HostPreference', HostPreferenceSchema);

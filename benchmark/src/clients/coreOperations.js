'use strict';

/**
 * The Core operations the benchmark may call: an allowlist of method and
 * path pattern with a deadline and size bounds each. coreApiClient refuses
 * any request that matches none of them.
 */

const DEFAULT_TIMEOUT_MS = 10000;
const PIN_RESTORE_TIMEOUT_MS = 600000;
const CLAIM_ACQUIRE_TIMEOUT_MS = Math.max(
  45_000,
  (Number(process.env.BENCHMARK_CLAIM_DRAIN_TIMEOUT_MS) || 30_000) + 15_000
);

const CORE_OPERATIONS = Object.freeze({
  MODEL_REGISTRIES: 'benchmark.core-api.model-registries',
  MODEL_REGISTRY: 'benchmark.core-api.model-registry',
  PUBLIC_CONFIG: 'benchmark.core-api.public-config',
  HOST_PREFERENCES: 'benchmark.core-api.host-preferences',
  ROUTING_CONFIG: 'benchmark.core-api.routing-config',
  RUNTIME_ACTIVE: 'benchmark.core-api.runtime-active',
  HOUSEHOLD_IDLE: 'benchmark.core-api.household-idle',
  HOST_RELOAD: 'benchmark.core-api.host-reload',
  PIN_CONTEXT_APPLY: 'benchmark.core-api.pin-context-apply',
  CLAIM_ACQUIRE: 'benchmark.core-api.claim-acquire',
  CLAIM_HEARTBEAT: 'benchmark.core-api.claim-heartbeat',
  CLAIM_RELEASE: 'benchmark.core-api.claim-release',
  CLAIM_RELEASE_RECOVERY: 'benchmark.core-api.claim-release-recovery',
  CLAIMS_ACTIVE: 'benchmark.core-api.claims-active',
  WORKLOAD_ACQUIRE: 'benchmark.core-api.workload-acquire',
  WORKLOAD_HEARTBEAT: 'benchmark.core-api.workload-heartbeat',
  WORKLOAD_RELEASE: 'benchmark.core-api.workload-release',
  WORKLOAD_RELEASE_RECOVERY: 'benchmark.core-api.workload-release-recovery',
  WORKLOAD_RECOVERY_ARM: 'benchmark.core-api.workload-recovery-arm',
  WORKLOAD_RECOVERY_LOOKUP: 'benchmark.core-api.workload-recovery-lookup',
  WORKLOAD_RECOVERY_ADOPT: 'benchmark.core-api.workload-recovery-adopt',
  WORKLOAD_RECOVERY_HEARTBEAT: 'benchmark.core-api.workload-recovery-heartbeat',
  WORKLOAD_RECOVERY_ASSERT: 'benchmark.core-api.workload-recovery-assert',
  WORKLOAD_RECOVERY_TRANSITION: 'benchmark.core-api.workload-recovery-transition',
  WORKLOAD_RECOVERY_HOST_RESTORE: 'benchmark.core-api.workload-recovery-host-restore',
  WORKLOAD_RECOVERY_RELEASE: 'benchmark.core-api.workload-recovery-release',
  WORKLOAD_YIELD_POINT: 'benchmark.core-api.workload-yield-point',
  INFERENCE_GENERATE: 'benchmark.core-api.inference-generate',
  INFERENCE_CONTRACT: 'benchmark.core-api.inference-contract',
  GPU_DRIVER_CACHE_INVALIDATION: 'benchmark.core-api.gpu-driver-cache-invalidation',
  HEAVY_QUEUE_SUBMIT: 'benchmark.core-api.heavy-queue-submit',
  HEAVY_QUEUE_RESERVE: 'benchmark.core-api.heavy-queue-reserve',
  HEAVY_QUEUE_LIST: 'benchmark.core-api.heavy-queue-list',
  HEAVY_QUEUE_PLACE: 'benchmark.core-api.heavy-queue-place',
  HEAVY_QUEUE_REFUSED: 'benchmark.core-api.heavy-queue-refused',
  HEAVY_QUEUE_GET: 'benchmark.core-api.heavy-queue-get',
  HEAVY_QUEUE_RUN: 'benchmark.core-api.heavy-queue-run',
  HEAVY_QUEUE_CANCEL: 'benchmark.core-api.heavy-queue-cancel',
  HEAVY_QUEUE_ASSERT: 'benchmark.core-api.heavy-queue-assert',
  RUNTIME_CONFIG_EXPORT: 'benchmark.core-api.runtime-config-export',
  CELL_BUDGET_OPEN: 'benchmark.core-api.cell-budget-open',
  CELL_BUDGET_CLOSE: 'benchmark.core-api.cell-budget-close',
});

function operation(method, pathPattern, {
  allowSearch = false,
  deadlineMs = DEFAULT_TIMEOUT_MS,
  maxRequestBytes = 0,
  maxResponseBytes = 1024 * 1024,
} = {}) {
  return Object.freeze({
    allowSearch,
    method,
    pathPattern,
    policy: Object.freeze({
      authoritySource: 'configured',
      deadlineMs,
      maxRequestBytes,
      maxResponseBytes,
    }),
  });
}

const CORE_OPERATION_SPECS = Object.freeze({
  [CORE_OPERATIONS.HEAVY_QUEUE_REFUSED]: operation('POST', '^/api/cluster/schedule/work-queue/[a-f0-9-]{36}/refused$', {
    maxRequestBytes: 8 * 1024, maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.HEAVY_QUEUE_GET]: operation('GET', '^/api/cluster/schedule/work-queue/[^/]+$', {
    maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.HEAVY_QUEUE_RUN]: operation('POST', '^/api/cluster/schedule/work-queue/[^/]+/run$', {
    deadlineMs: 360000, maxRequestBytes: 1024, maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.HEAVY_QUEUE_CANCEL]: operation('POST', '^/api/cluster/schedule/work-queue/[^/]+/cancel$', {
    maxRequestBytes: 1024, maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.HEAVY_QUEUE_ASSERT]: operation('POST', '^/api/cluster/schedule/work-queue/[^/]+/assert-dispatch$', {
    maxRequestBytes: 1024, maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.GPU_DRIVER_CACHE_INVALIDATION]: operation('POST', '^/api/inference/contract/gpu-driver-cache-invalidation$', {
    maxRequestBytes: 16 * 1024, maxResponseBytes: 64 * 1024,
  }),
  // Records an owner-reviewed request only; Core reservation and admission
  // still govern execution (#832 lane capability "Measure tonight").
  [CORE_OPERATIONS.HEAVY_QUEUE_SUBMIT]: operation('POST', '^/api/cluster/schedule/work-queue$', {
    maxRequestBytes: 16 * 1024, maxResponseBytes: 256 * 1024,
  }),
  // Plans the owner's lane campaign slots (optionally with an automatic
  // start); Core still checks the window, overlaps and admission at launch.
  [CORE_OPERATIONS.HEAVY_QUEUE_RESERVE]: operation('POST', '^/api/cluster/schedule/work-queue/[^/]+/reserve$', {
    maxRequestBytes: 1024, maxResponseBytes: 256 * 1024,
  }),
  // Reads planned work so lane slots avoid it and lane cards show their state.
  [CORE_OPERATIONS.HEAVY_QUEUE_LIST]: operation('GET', '^/api/cluster/schedule/work-queue$', {
    allowSearch: true, maxResponseBytes: 16 * 1024 * 1024,
  }),
  // The Île tab asks Core to place an island request it just recorded (tonight
  // or as soon as possible); Core picks the slot, the start stays the owner's.
  [CORE_OPERATIONS.HEAVY_QUEUE_PLACE]: operation('POST', '^/api/cluster/schedule/work-queue/[^/]+/place$', {
    maxRequestBytes: 1024, maxResponseBytes: 256 * 1024,
  }),
  // Reads the principal endpoint an island request reserves (never its model).
  [CORE_OPERATIONS.RUNTIME_CONFIG_EXPORT]: operation('GET', '^/api/nerve-center/agent-runtime-config/export$', {
    allowSearch: true, maxResponseBytes: 2 * 1024 * 1024,
  }),
  [CORE_OPERATIONS.INFERENCE_CONTRACT]: operation('POST', '^/api/inference/contract/resolve$', {
    maxRequestBytes: 4 * 1024, maxResponseBytes: 256 * 1024,
  }),
  [CORE_OPERATIONS.MODEL_REGISTRIES]: operation('GET', '^/api/models/registry$', {
    allowSearch: true,
    maxResponseBytes: 2 * 1024 * 1024,
  }),
  [CORE_OPERATIONS.MODEL_REGISTRY]: operation('GET', '^/api/models/registry/[^/]+$', {
    allowSearch: true,
  }),
  [CORE_OPERATIONS.PUBLIC_CONFIG]: operation('GET', '^/api/config$', {
    deadlineMs: 2_000,
    maxResponseBytes: 64 * 1024,
  }),
  [CORE_OPERATIONS.HOST_PREFERENCES]: operation('GET', '^/api/nerve-center/host-preferences$'),
  [CORE_OPERATIONS.ROUTING_CONFIG]: operation('GET', '^/api/nerve-center/inference/routing-config$'),
  [CORE_OPERATIONS.RUNTIME_ACTIVE]: operation('GET', '^/api/nerve-center/runtime-coordination/active$'),
  [CORE_OPERATIONS.HOUSEHOLD_IDLE]: operation('GET', '^/api/nerve-center/interactive-priority/status$', { allowSearch: true }),
  [CORE_OPERATIONS.HOST_RELOAD]: operation(
    'POST',
    '^/api/nerve-center/host-preferences/[^/]+/reload$',
    { deadlineMs: PIN_RESTORE_TIMEOUT_MS }
  ),
  // Operator-confirmed Profiler proposal; Core verifies residents and speed.
  [CORE_OPERATIONS.PIN_CONTEXT_APPLY]: operation(
    'POST',
    '^/api/nerve-center/host-preferences/[^/]+/pin/context$',
    { deadlineMs: PIN_RESTORE_TIMEOUT_MS, maxRequestBytes: 4 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.CLAIM_ACQUIRE]: operation(
    'POST',
    '^/api/nerve-center/host-preferences/[^/]+/benchmark-claim$',
    { deadlineMs: CLAIM_ACQUIRE_TIMEOUT_MS, maxRequestBytes: 64 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.CLAIM_HEARTBEAT]: operation(
    'POST',
    '^/api/nerve-center/host-preferences/[^/]+/benchmark-claim/[^/]+/heartbeat$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.CLAIM_RELEASE]: operation(
    'DELETE',
    '^/api/nerve-center/host-preferences/[^/]+/benchmark-claim/[^/]+$',
    { deadlineMs: PIN_RESTORE_TIMEOUT_MS, maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.CLAIMS_ACTIVE]: operation(
    'GET',
    '^/api/nerve-center/host-preferences/benchmark-claims/active$'
  ),
  [CORE_OPERATIONS.CLAIM_RELEASE_RECOVERY]: operation(
    'POST',
    '^/api/nerve-center/host-preferences/[^/]+/benchmark-claim/[^/]+/release-receipt$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_ACQUIRE]: operation(
    'POST',
    '^/api/nerve-center/workload-admissions$',
    { deadlineMs: CLAIM_ACQUIRE_TIMEOUT_MS, maxRequestBytes: 64 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_HEARTBEAT]: operation(
    'POST',
    '^/api/nerve-center/workload-admissions/[^/]+/heartbeat$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RELEASE]: operation(
    'DELETE',
    '^/api/nerve-center/workload-admissions/[^/]+$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RELEASE_RECOVERY]: operation(
    'POST',
    '^/api/nerve-center/workload-admissions/[^/]+/release-receipt$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_ARM]: operation(
    'POST',
    '^/api/nerve-center/workload-admissions/[^/]+/recovery$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_LOOKUP]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/lookup$',
    { maxRequestBytes: 4 * 1024, maxResponseBytes: 32 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_ADOPT]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/[^/]+/adopt$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_HEARTBEAT]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/[^/]+/heartbeat$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_ASSERT]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/[^/]+/assert$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_TRANSITION]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/[^/]+/transition$',
    { maxRequestBytes: 64 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_HOST_RESTORE]: operation(
    'POST',
    '^/api/nerve-center/workload-recoveries/[^/]+/restore-hosts$',
    { deadlineMs: PIN_RESTORE_TIMEOUT_MS, maxRequestBytes: 64 * 1024, maxResponseBytes: 512 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_RECOVERY_RELEASE]: operation(
    'DELETE',
    '^/api/nerve-center/workload-recoveries/[^/]+$',
    { maxRequestBytes: 32 * 1024, maxResponseBytes: 256 * 1024 }
  ),
  [CORE_OPERATIONS.WORKLOAD_YIELD_POINT]: operation(
    'POST',
    '^/api/nerve-center/workload-admissions/[^/]+/yield-point$',
    { deadlineMs: 5_000, maxRequestBytes: 4 * 1024, maxResponseBytes: 16 * 1024 }
  ),
  [CORE_OPERATIONS.INFERENCE_GENERATE]: operation(
    'POST',
    '^/api/inference/generate$',
    { deadlineMs: PIN_RESTORE_TIMEOUT_MS, maxRequestBytes: 2 * 1024 * 1024, maxResponseBytes: 8 * 1024 * 1024 }
  ),
  // #897: one budget per local native agent cell; Core enforces it before
  // every model call of the cell and reports its own counts on close.
  [CORE_OPERATIONS.CELL_BUDGET_OPEN]: operation(
    'POST',
    '^/api/nerve-center/benchmark-cell-budgets$',
    { maxRequestBytes: 16 * 1024, maxResponseBytes: 16 * 1024 }
  ),
  [CORE_OPERATIONS.CELL_BUDGET_CLOSE]: operation(
    'POST',
    '^/api/nerve-center/benchmark-cell-budgets/[^/]+/close$',
    { maxRequestBytes: 1024, maxResponseBytes: 16 * 1024 }
  ),
});

module.exports = { CORE_OPERATIONS, CORE_OPERATION_SPECS, PIN_RESTORE_TIMEOUT_MS };

'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const { codingSshCommand } = require('./host-ssh');
const registry = require('./coding-executor-registry');
const execFileAsync = promisify(execFile);
const DEFAULT_REMOTE_ROOT = '/opt/agentx';
const DEFAULT_TIMEOUT_MS = 20_000;

class CodingDispatchControlError extends Error {
  constructor(message, { code = 'CODING_DISPATCH_CONTROL_ERROR', statusCode = 409, data } = {}) {
    super(message);
    this.name = 'CodingDispatchControlError';
    this.code = code;
    this.statusCode = statusCode;
    this.data = data;
  }
}
function exactPipelineId(value) {
  const id = String(value || '').trim();
  if (!/^\d{4}$/.test(id)) throw new CodingDispatchControlError('pipelineId must be an exact four-digit task id.', { code: 'CODING_DISPATCH_INVALID_TASK', statusCode: 400 });
  return id;
}
function exactRequestId(value) {
  const id = String(value || '');
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) throw new CodingDispatchControlError('A valid request id is required.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  return id;
}
function exactExecutorId(value) {
  const id = String(value || '');
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) throw new CodingDispatchControlError('A valid executor id is required.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  return id;
}
function exactGraphId(value) {
  const id = String(value || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(id)) throw new CodingDispatchControlError('A valid graph id is required.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  return id;
}
function exactStepId(value) {
  const id = String(value || '');
  if (!/^step-[0-9]{2}$/.test(id)) throw new CodingDispatchControlError('A valid code step id is required.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  return id;
}
function exactFingerprint(value) {
  const fingerprint = String(value || '');
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new CodingDispatchControlError('A valid manifest fingerprint is required.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  return fingerprint;
}
function remoteRoot(value) {
  try { return registry.root(value); }
  catch (error) { throw new CodingDispatchControlError(error.message, { code: error.code, statusCode: error.statusCode }); }
}
function transientUnitName() { return 'agentx-coding-dispatch-one-shot'; }
function observedAttemptCount(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10000) throw new CodingDispatchControlError('The observed attempt count is required.', { code: 'CODING_DISPATCH_INVALID_TASK', statusCode: 400 });
  return value;
}
const reportSelection = require('../../../shared/pipelineReportSelection').normalize;
function launchCommand(input) {
  const { pipelineId, requestId, expectedAttemptCount, root, autonomous } = input;
  const report = reportSelection(input);
  const role = input.distributedRole;
  if (role !== undefined && role !== 'step' && role !== 'assembly') throw new CodingDispatchControlError('Distributed role must be step or assembly.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  if (role && (report.reportName || autonomous === true)) throw new CodingDispatchControlError('Distributed roles cannot replace manual, report or root autonomous launches.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  if (role === 'assembly' && input.stepId !== undefined && input.stepId !== null) throw new CodingDispatchControlError('Assembly launches do not have a step id.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
  const action = role ? `launch-${role}` : report.reportName ? 'launch-report' : autonomous === true ? 'launch-autonomous' : 'launch';
  const distributed = role ? ` ${exactExecutorId(input.executorId)} ${exactGraphId(input.graphId)}`
    + (role === 'step' ? ` ${exactStepId(input.stepId)}` : '') + ` ${exactFingerprint(input.manifestFingerprint)}` : '';
  return `/usr/bin/python3 ${remoteRoot(root)}/integrations/coding/coding_dispatch_control.py ${action} ${exactPipelineId(pipelineId)} ${exactRequestId(requestId)} ${observedAttemptCount(expectedAttemptCount)}${distributed}`
    + (report.reportName ? ` ${report.reportName} --model-call-limit ${report.modelCallLimit}` : '')
    + (report.parentRequestId ? ` --parent-request-id ${report.parentRequestId}` : '')
    + (report.parentSha256 ? ` --parent-sha256 ${report.parentSha256}` : '')
    + (input.harness === 'hermes' ? ' --expected-harness hermes' : '');
}
async function defaultSshRunner(target, command, options = {}) {
  const { bin, args } = codingSshCommand(target, command, options);
  return execFileAsync(bin, args, {
    timeout: Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true
  });
}
class CodingDispatchControl {
  constructor(options = {}) {
    const legacy = options.sshTarget ? [{ id: 'default', harness: 'dsh', sshTarget: options.sshTarget,
      remoteRoot: options.remoteRoot || registry.DEFAULT_ROOT }] : null;
    this.requireHarnessIdentity = Boolean(options.executors || (!legacy && process.env.CODING_EXECUTORS_JSON));
    try { this.executors = options.executors ? registry.normalizeAll(options.executors)
      : legacy ? registry.normalizeAll(legacy) : registry.fromEnvironment(); }
    catch (error) { throw new CodingDispatchControlError(error.message, { code: error.code, statusCode: error.statusCode }); }
    this.executors.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    this.target = this.executors[0]?.sshTarget || '';
    this.root = this.executors[0]?.remoteRoot || registry.DEFAULT_ROOT;
    this.runner = options.sshRunner || defaultSshRunner;
    this.sshOptions = options.sshOptions || {};
    this.launching = new Map();
    this.inferenceStatus = options.inferenceStatus || (() => null);
  }
  configured() { return this.executors.some(item => item.enabled); }
  registeredExecutors() { return this.executors.map(registry.publicExecutor); }
  executor(id) {
    const executor = this.executors.find(item => item.enabled && item.id === id);
    if (!executor) throw new CodingDispatchControlError('The selected coding executor is unavailable.', { code: 'CODING_EXECUTOR_UNAVAILABLE', statusCode: 503 });
    return executor;
  }
  async admitExistingOrNew(executor, requestId) {
    if (executor.acceptNewWork !== false) return executor;
    if (requestId) {
      const observed = await this.statusOn(executor, exactRequestId(requestId));
      if (!observed.run?.phase || observed.run.phase !== 'not_received' && observed.run.requestId !== requestId) {
        throw new CodingDispatchControlError('The original native request receipt cannot be verified.', {
          code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503
        });
      }
      if (observed.run.phase !== 'not_received') return executor;
    }
    throw new CodingDispatchControlError('This executor accepts existing requests only; choose an executor accepting new work.', {
      code: 'CODING_EXECUTOR_DRAINING', statusCode: 409
    });
  }
  async call(executor, command, options = {}) {
    let payload;
    try {
      const result = await this.runner(executor.sshTarget, command, { ...this.sshOptions, ...options });
      payload = JSON.parse(typeof result === 'string' ? result : result.stdout);
    } catch {
      throw new CodingDispatchControlError('The host response is unavailable. Refresh the same request; acceptance may already have occurred.', { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    }
    if (payload.status === 'error') throw new CodingDispatchControlError(payload.message, { code: payload.code, statusCode: payload.statusCode, data: payload.data });
    if (payload.status !== 'success' || !payload.data) throw new CodingDispatchControlError('The host response was incomplete. Refresh the same request.', { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    return payload.data;
  }
  command(executor, action) {
    return `/usr/bin/python3 ${executor.remoteRoot}/integrations/coding/coding_dispatch_control.py ${action}`;
  }
  decorate(data, executor) {
    const identity = registry.publicExecutor(executor);
    // The host may keep historical receipts after changing its active harness.
    // Candidates are current, but the request's original session owner is immutable.
    const unboundHistory = executor.harness === 'hermes' && data.run?.phase !== 'not_received';
    const harness = data.run?.harness ?? (unboundHistory ? 'unknown' : executor.harness);
    if (typeof harness !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(harness))
      throw new CodingDispatchControlError('The recorded coding harness is invalid.', {
        code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    return { ...data, executor: identity,
      ...(data.run && { run: { ...data.run, executorId: executor.id, executorLabel: executor.label, harness } }),
      candidates: (data.candidates || []).map(row => ({ ...row, executorId: executor.id, executorLabel: executor.label,
        executorProfiles: [...executor.profiles], harness: executor.harness })) };
  }
  async statusOn(executor, requestId = '') {
    const data = await this.call(executor, this.command(executor, `status${requestId ? ` ${requestId}` : ''}`));
    if ((data.harness && data.harness !== executor.harness) || (this.requireHarnessIdentity && !data.harness))
      throw new CodingDispatchControlError('The coding executor harness differs from its registry entry.', {
        code: 'CODING_EXECUTOR_HARNESS_MISMATCH', statusCode: 503 });
    if (requestId && data.run?.requestId === requestId && data.run.phase === 'not_received') {
      // The host can fence an unreceived UUID under its launch/stop lock.
      return this.decorate({ ...data, run: { canCancel: true, ...data.run } }, executor);
    }
    return this.decorate(data, executor);
  }
  async allStatuses(requestId = '') {
    const enabled = this.executors.filter(item => item.enabled);
    const settled = await Promise.allSettled(enabled.map(item => this.statusOn(item, requestId)));
    return { answered: settled.filter(row => row.status === 'fulfilled').map(row => row.value),
      failed: settled.flatMap((row, index) => row.status === 'rejected' ? [registry.publicExecutor(enabled[index])] : []) };
  }
  async status(input = {}) {
    const requestId = input.requestId ? exactRequestId(input.requestId) : '';
    if (!this.configured()) return { contractVersion: 2, available: false, candidates: [], excluded: [], busy: false, executors: [] };
    if (input.executorId) return this.statusOn(this.executor(input.executorId), requestId);
    const { answered, failed } = await this.allStatuses(requestId);
    if (!answered.length) throw new CodingDispatchControlError('No coding executor answered.', { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    const received = requestId ? answered.filter(row => row.run && row.run.phase !== 'not_received') : [];
    if (received.length > 1) throw new CodingDispatchControlError('More than one executor has a receipt for this request.', { code: 'CODING_DISPATCH_REQUEST_CONFLICT' });
    if (requestId && !received.length && failed.length) throw new CodingDispatchControlError('Not every executor answered; the request outcome is unknown.', { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    const selected = received[0];
    const accepting = answered.filter(row => row.executor.acceptNewWork !== false);
    const candidates = accepting.filter(row => row.available && !row.busy).flatMap(row => row.candidates || []);
    const status = selected || { contractVersion: 2, available: accepting.some(row => row.available),
      busy: accepting.filter(row => row.available).every(row => row.busy), candidates,
      excluded: answered.flatMap(row => row.excluded || []),
      ...(requestId && { run: { requestId, phase: 'not_received', canCancel: true } }) };
    const active = this.inferenceStatus();
    return { ...status, contractVersion: 2, candidates: selected
      ? selected.executor.acceptNewWork === false ? [] : selected.candidates : candidates,
      executors: answered.map(row => ({ ...row.executor, available: row.available, busy: row.busy,
        observedAt: row.observedAt })), unavailableExecutors: failed,
      ...(active && { inference: { pipelineId: active.pipelineId, attempt: active.attempt, requestCount: active.requestCount, ...active.inference } }) };
  }
  async owner(input, profile = null) {
    if (input.executorId) {
      const selected = this.executor(input.executorId);
      if (profile && !selected.profiles.includes(profile)) throw new CodingDispatchControlError('The selected executor does not support this work profile.', { code: 'CODING_EXECUTOR_PROFILE_UNAVAILABLE' });
      return profile ? this.admitExistingOrNew(selected, input.requestId) : selected;
    }
    // Draining keeps original receipts discoverable even when only one other
    // executor accepts the requested profile. Never reassign that original UUID.
    if (input.requestId && this.executors.some(item => item.enabled && !item.acceptNewWork)) {
      const observed = await this.status({ requestId: input.requestId });
      if (observed.run?.phase !== 'not_received' && observed.run?.executorId)
        return this.admitExistingOrNew(this.executor(observed.run.executorId), input.requestId);
    }
    const compatible = this.executors.filter(item => item.enabled && item.acceptNewWork && (!profile || item.profiles.includes(profile)));
    if (compatible.length === 1) return compatible[0];
    if (input.requestId) {
      const observed = await this.status({ requestId: input.requestId });
      if (observed.run?.phase !== 'not_received' && observed.run?.executorId) return this.executor(observed.run.executorId);
    }
    const { answered } = await this.allStatuses();
    const available = answered.filter(row => row.executor.acceptNewWork && row.available && !row.busy && (!profile || row.executor.profiles.includes(profile)));
    if (!available.length) throw new CodingDispatchControlError('No compatible coding executor is available.', { code: 'CODING_DISPATCH_BUSY' });
    return this.executor(available[0].executor.id);
  }
  async select(input = {}) {
    const profile = input.profile || 'code';
    if (input.executorId) {
      const executor = this.executor(input.executorId);
      if (!executor.profiles.includes(profile)) throw new CodingDispatchControlError('The selected executor does not support this work profile.', { code: 'CODING_EXECUTOR_PROFILE_UNAVAILABLE' });
      await this.admitExistingOrNew(executor, input.requestId);
      const status = await this.statusOn(executor);
      if (!status.available || status.busy) throw new CodingDispatchControlError('The required coding executor is not available.', { code: 'CODING_DISPATCH_BUSY' });
      return status.executor;
    }
    if (input.requestId) {
      const observed = await this.status({ requestId: exactRequestId(input.requestId) });
      if (observed.run?.phase !== 'not_received' && observed.run?.executorId)
        return this.select({ profile, executorId: observed.run.executorId, requestId: input.requestId });
      throw new CodingDispatchControlError('The original coding executor cannot be identified.', { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN', statusCode: 503 });
    }
    const { answered } = await this.allStatuses();
    const row = answered.find(status => status.executor.acceptNewWork && status.available && !status.busy && status.executor.profiles.includes(profile));
    if (!row) throw new CodingDispatchControlError('No compatible coding executor is available.', { code: 'CODING_DISPATCH_BUSY' });
    return row.executor;
  }
  async launch(input = {}) {
    const pipelineId = exactPipelineId(input.pipelineId);
    const requestId = exactRequestId(input.requestId);
    const expectedAttemptCount = observedAttemptCount(input.expectedAttemptCount);
    if (input.confirm !== true) throw new CodingDispatchControlError('Explicit confirmation is required for a one-shot launch.', { code: 'CODING_DISPATCH_CONFIRMATION_REQUIRED', statusCode: 400 });
    const report = reportSelection(input);
    const role = input.distributedRole;
    if (role !== undefined && role !== 'step' && role !== 'assembly') throw new CodingDispatchControlError('Distributed role must be step or assembly.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
    if (role && !input.executorId) throw new CodingDispatchControlError('A distributed launch requires its pinned executor.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
    const executor = await this.owner(input, report.reportName ? 'report' : input.autonomous === true || role ? 'autonomous' : 'code');
    if (input.harness !== undefined && input.harness !== executor.harness)
      throw new CodingDispatchControlError('This request targets a different coding harness. Inspect its original receipt.', {
        code: 'CODING_EXECUTOR_HARNESS_MISMATCH', statusCode: 409 });
    const identity = role ? { distributedRole: role, graphId: exactGraphId(input.graphId),
      stepId: role === 'step' ? exactStepId(input.stepId) : null, manifestFingerprint: exactFingerprint(input.manifestFingerprint) } : {};
    if (role === 'assembly' && input.stepId !== undefined && input.stepId !== null) throw new CodingDispatchControlError('Assembly launches do not have a step id.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
    if (role && (report.reportName || input.autonomous === true)) throw new CodingDispatchControlError('Distributed roles cannot replace manual, report or root autonomous launches.', { code: 'CODING_DISPATCH_INVALID_REQUEST', statusCode: 400 });
    const pending = this.launching.get(requestId);
    if (pending) {
      if (pending.executorId !== executor.id || pending.pipelineId !== pipelineId || pending.expectedAttemptCount !== expectedAttemptCount || pending.autonomous !== (input.autonomous === true) || pending.reportName !== report.reportName || pending.modelCallLimit !== report.modelCallLimit || pending.parentRequestId !== report.parentRequestId || pending.parentSha256 !== report.parentSha256 || pending.distributedRole !== identity.distributedRole || pending.graphId !== identity.graphId || pending.stepId !== identity.stepId || pending.manifestFingerprint !== identity.manifestFingerprint) throw new CodingDispatchControlError('This request id belongs to a different selection.', { code: 'CODING_DISPATCH_REQUEST_CONFLICT' });
      return pending.promise;
    }
    const promise = this.call(executor, launchCommand({ pipelineId, requestId, expectedAttemptCount, root: executor.remoteRoot,
      executorId: executor.id, harness: executor.harness, autonomous: input.autonomous, ...report, ...identity }))
      .then(data => this.decorate(data, executor));
    this.launching.set(requestId, { executorId: executor.id, pipelineId, expectedAttemptCount, autonomous: input.autonomous === true,
      ...report, ...identity, promise });
    try { return await promise; } finally { this.launching.delete(requestId); }
  }
  async cancel(input = {}) {
    const executor = await this.owner(input);
    return this.call(executor, this.command(executor, `cancel-waiting ${exactPipelineId(input.pipelineId)} ${exactRequestId(input.requestId)}`));
  }
  async observe(input = {}) {
    const executor = await this.owner(input);
    return this.call(executor, this.command(executor, `observe ${exactPipelineId(input.pipelineId)} ${exactRequestId(input.requestId)}`));
  }
  async reconcile(input = {}) {
    const executor = await this.owner(input);
    return this.call(executor, this.command(executor, `reconcile ${exactPipelineId(input.pipelineId)} ${exactRequestId(input.requestId)}`));
  }
  async checkpoint(input = {}) {
    if (typeof input.path !== 'string' || input.path.length > 300 || !/^\.review-work\/[A-Za-z0-9_./-]+\.md$/.test(input.path)
      || input.path.split('/').includes('..')) throw new CodingDispatchControlError('Choose the exact private review artifact.', { statusCode: 400 });
    const executor = await this.owner(input);
    return this.call(executor, this.command(executor, `read-checkpoint ${exactPipelineId(input.pipelineId)} ${exactRequestId(input.requestId)} ${input.path}`));
  }
  async stop(input = {}) {
    const pipelineId = exactPipelineId(input.pipelineId);
    const requestId = exactRequestId(input.requestId);
    if (input.confirm !== true) throw new CodingDispatchControlError('Explicit confirmation is required to stop this worker.', { code: 'CODING_DISPATCH_CONFIRMATION_REQUIRED', statusCode: 400 });
    const executor = await this.owner(input);
    return this.call(executor, this.command(executor, `stop ${pipelineId} ${requestId}`));
  }
}
function sendError(res, error, logger) {
  const statusCode = Number(error?.statusCode) || 500;
  const code = error?.code || 'CODING_DISPATCH_CONTROL_ERROR';
  if (statusCode >= 500) logger?.warn?.('Coding dispatcher one-shot control failed', { code });
  const message = String(error?.message || 'Coding dispatcher launch failed.');
  return res.status(statusCode).json({ status: 'error', message, error: { code, message }, ...(error?.data ? { data: error.data } : {}) });
}
function registerCodingDispatchControlRoutes({ express, control, preparation, logger }) {
  const router = express.Router();
  router.post('/prepare', async (req, res) => {
    try {
      if (!preparation) throw new CodingDispatchControlError('Task preparation is unavailable.', { statusCode: 503 });
      return res.json({ status: 'success', data: await preparation.prepare(req.body || {}) });
    } catch (error) { return sendError(res, error, logger); }
  });
  router.get('/status', async (req, res) => {
    try { return res.json({ status: 'success', data: await control.status(req.query || {}) }); }
    catch (error) { return sendError(res, error, logger); }
  });
  router.post('/runs', async (req, res) => {
    try { return res.status(202).json({ status: 'success', data: await control.launch(req.body || {}) }); }
    catch (error) { return sendError(res, error, logger); }
  });
  router.post('/runs/:requestId/cancel', async (req, res) => {
    try { return res.json({ status: 'success', data: await control.cancel({ ...req.body, requestId: req.params.requestId }) }); }
    catch (error) { return sendError(res, error, logger); }
  });
  router.post('/runs/:requestId/reconcile', async (req, res) => {
    try {
      if (req.body?.confirm !== true) throw new CodingDispatchControlError('Explicit confirmation is required to reconcile this report.', { code: 'CODING_DISPATCH_CONFIRMATION_REQUIRED', statusCode: 400 });
      return res.json({ status: 'success', data: await control.reconcile({ ...req.body, requestId: req.params.requestId }) });
    }
    catch (error) { return sendError(res, error, logger); }
  });
  router.post('/runs/:requestId/stop', async (req, res) => {
    try { return res.status(202).json({ status: 'success', data: await control.stop({ ...req.body, requestId: req.params.requestId }) }); }
    catch (error) { return sendError(res, error, logger); }
  });
  require('./coding-sessions-control').registerCodingSessionsRoutes({ router, control, logger });
  return router;
}
module.exports = { CodingDispatchControl, CodingDispatchControlError, exactPipelineId, exactRequestId, launchCommand, registerCodingDispatchControlRoutes, remoteRoot, transientUnitName };

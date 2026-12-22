'use strict';

// A brief lives on the engineering card. No transcript, selected chat, "last
// task" pointer or assistant message can identify an approval.
const { randomUUID } = require('node:crypto');
const Task = require('../../models/PipelineTask');
const plans = require('./pipelineTaskPlans');
const intake = require('./taskIntakePolicy');
const policy = require('./pipelineCodingAutonomyPolicy');
const readiness = require('./pipelineCodingReadiness');
const planning = require('./pipelineBriefPlanning');
const autonomy = () => require('./pipelineCodingAutonomyService');
const BY = 'owner-via-nestor';
const SOURCE = 'pipeline-brief';
const LIMITS = Object.freeze({ maxResumes: 2, reviewResumes: 2, workSeconds: 3900, testSeconds: 1320,
  modelSeconds: 2100, modelCalls: 96, ciSeconds: 3600, noProgressSeconds: 720 });
const fail = (msg, code = 'PIPELINE_BRIEF_CONFLICT') => policy.fail(msg, code);
const wc = { w: 1, j: true };
const active = { service: 'agentx-coding', status: { $in: ['queued', 'blocked', 'in_progress', 'review'] },
  profileId: null, origin: { $ne: 'family' }, 'resolution.kind': { $ne: 'superseded' } };
const normalize = text => text.trim().toLowerCase().normalize('NFKC').replace(/\s+/g, ' ');
const iso = () => new Date().toISOString();
const summary = task => ({ pipelineId: task.pipelineId, title: task.title, status: task.status,
  intake: intake.stateOf(task), path: '/pipeline?task=' + task.pipelineId });
async function load(id) {
  if (typeof id !== 'string' || !/^\d{3,4}$/.test(id)) throw fail('Name the exact Pipeline card.');
  const task = await autonomy().readTask(id);
  if (task.service !== 'agentx-coding' || !intake.applicable(task) || task.source !== SOURCE)
    throw fail('Only a conversational engineering proposal can use this workflow.');
  return task;
}

async function change(task, fields, extra = {}) {
  const query = plans.basisGuard({ pipelineId: task.pipelineId, updatedAt: task.updatedAt,
    'codingBrief.version': task.codingBrief?.version ?? null, ...extra }, task);
  const saved = await Task.findOneAndUpdate(query, { $set: fields, $inc: { 'codingBrief.version': 1 } },
    { new: true, writeConcern: wc }).lean();
  if (!saved) throw fail('The card changed. Read it again before acting.');
  return saved;
}
function draft(task) {
  const a = task.codingBrief?.approval;
  if (intake.fenced(task) || task.status !== 'queued' || task.codingAutonomy || task.automationAttemptCount
    || !['accepted', 'proposed'].includes(intake.stateOf(task)) || task.resolution
    || (a && !a.cancelledAt && (a.queueRequestId || a.expiresAt > iso())))
    throw fail('This card has a decision, an active campaign or another owner. Inspect the existing work.');
}
function current(task) {
  const b = task.codingBrief;
  const latest = plans.planView(task);
  return Boolean(b?.plan && latest.current && b.fingerprint === latest.current.fingerprint
    && b.revision === latest.revision && !latest.current.changedSince.length
    && b.planHash === policy.digest(b.plan) && b.reviewKey && b.intent === task.automation?.fingerprint);
}
function render(task) {
  const brief = task.codingBrief || {};
  const auth = brief.approval;
  const run = task.codingAutonomy;
  const c = brief.consultation;
  const latest = plans.planView(task);
  const stage = auth?.finishedAt ? auth.outcome : run?.state || (auth?.refused ? 'refused'
    : auth?.cancelledAt ? 'cancelled' : auth?.expiresAt <= iso() ? 'expired'
      : auth ? 'awaiting_queue' : current(task) ? 'review_plan' : brief.plan ? 'stale' : 'proposal');
  return { ...summary(task), objective: task.spec, stage, revision: latest.revision || 0,
    ...(c && { consultation: { mode: c.mode, requestId: c.requestId, revision: c.revision,
      ...c.result, stale: c.basis !== plans.basisRef(task) || c.revision !== (latest.revision || 0) } }),
    ...(current(task) && { plan: brief.plan, reviewKey: brief.reviewKey, limits: LIMITS,
      executorId: brief.executorId, minutes: 65, startWithinMinutes: 120,
      decision: latest.state, publication: 'public draft PR, independent Codex review, human merge and deployment' }),
    ...(auth && { approval: auth }),
    ...(run && { execution: { state: run.state, reason: run.reason, attempts: run.runs?.length,
      pr: run.pr, ci: run.delivery?.ci, reviews: (run.codexReviews || []).map(({ head, verdict }) => ({ head, verdict })) } }) };
}

async function capture(input) {
  const { title, objective } = require('./todoAuthoringService').validateRequest(input);
  // The stable source key serializes an identical capture from both channels.
  // A different request sharing only a title needs a human choice.
  const key = input.requestId.toLowerCase();
  const byId = await Task.findOne({ source: SOURCE, sourceKey: key }).lean();
  if (byId) {
    if (byId.title !== title || byId.spec !== objective) throw fail('This request identity already has another objective.');
    return { ...render(await load(byId.pipelineId)), replayed: true };
  }
  const match = await Task.findOne({ ...active, source: SOURCE,
    'codingBrief.objectiveKey': policy.digest(normalize(objective)) }).lean();
  if (match) return { ...render(await load(match.pipelineId)), duplicate: true };
  const words = normalize(title).match(/[\p{L}\p{N}]{4,}/gu) || [];
  const candidates = await Task.find(active).select('pipelineId title status intake spec source service')
    .sort({ updatedAt: -1 }).limit(250).lean();
  const same = candidates.filter(t => normalize(t.title) === normalize(title) || normalize(t.spec || '') === normalize(objective)
    || (words.length >= 2 && words.filter(w => normalize(t.title).includes(w)).length >= Math.ceil(words.length * 0.75)));
  if (same.length && input.confirmDistinct !== true)
    return { stage: 'possible_duplicates', created: false, candidates: same.slice(0, 5).map(summary) };
  const objectiveKey = policy.digest(normalize(objective));
  let result;
  try {
    result = await require('./pipelineTaskService').createTaskInMongo({ title, spec: objective, objective,
      service: 'agentx-coding', source: SOURCE, sourceKey: key }, { briefObjectiveKey: objectiveKey });
  } catch (err) {
    if (err.code !== 11000) throw err;
    const prior = await Task.findOne({ ...active, source: SOURCE, 'codingBrief.objectiveKey': objectiveKey }).lean();
    if (!prior) throw err;
    return { ...render(await load(prior.pipelineId)), duplicate: true };
  }
  const task = await load(result.pipelineId);
  if (task.title !== title || task.spec !== objective) throw fail('Request already belongs to another task.');
  return { ...render(task), created: !result.alreadyExisting };
}

async function consultation(task, input) {
  const { action, mode = 'local', cloudConsent, brief } = input;
  let c = task.codingBrief?.consultation;
  const finished = value => ['completed', 'failed'].includes(value?.result?.state);
  if (action === 'consult') {
    draft(task);
    const requestId = input.requestId.toLowerCase();
    if (mode !== 'local' && (!brief || cloudConsent !== true)) throw fail('Confirm the exact public text for cloud use.');
    if (mode === 'cloud_review' && (!current(task) || input.reviewKey !== task.codingBrief.reviewKey))
      throw fail('Cloud review requires the exact displayed plan and key.');
    const prepared = planning.prepare({ mode, brief: brief || task.spec, cloudConsent,
      ...(mode === 'cloud_review' && { plan: task.codingBrief.plan }) });
    if (requestId === c?.requestId) {
      if (c.prepared.digest !== prepared.digest) throw fail('A consultation identity cannot change.');
    } else {
      if (c && !finished(c)) throw fail('Poll the outstanding consultation before another request.');
      c = { requestId, mode, prepared, revision: task.planRevision || 0, basis: plans.basisRef(task), result: { state: 'pending' } };
      task = await change(task, { 'codingBrief.consultation': c });
    }
  }
  if (!c) throw fail('There is no consultation to poll.');
  if (finished(c)) return render(task);
  // Native consultations deduplicate a repeated request ID. Polling never starts a model.
  let result;
  try {
    result = await planning.consult(c.prepared, { requestId: c.requestId, action: action === 'consult' ? 'request' : 'status' });
  } catch (err) {
    if (!['CLOUD_DELEGATION_NOT_ADMITTED', 'CONSULTATION_MEMBER_UNAVAILABLE'].includes(err.code)) throw err;
    result = { state: 'failed', issue: err.code };
  }
  return render(await change(task, { 'codingBrief.consultation.result': result }));
}

function executor() {
  const list = autonomy().readExecutorRegistry({ profile: 'autonomous' }).executors
    .filter(x => x.enabled && x.acceptNewWork && x.harness === 'hermes');
  if (list.length !== 1) throw fail('Select a single enabled Hermes autonomous worker in the deployment.');
  return list[0].id;
}
async function propose(task, input) {
  draft(task);
  const plan = planning.normalizePlan(input.plan);
  if ([plan.text, ...plan.steps].join('\n').length > 2700)
    throw fail('Shorten the reviewed work order so it fits completely in the worker context.');
  const b = task.codingBrief;
  if (task.automation && (!b?.intent || task.automation.fingerprint !== b.intent)) throw fail('The card already has a different scope.');
  if (input.expectedRevision !== (task.planRevision || 0)) throw fail('Read the current revision before proposing changes.');
  const automation = autonomy().reviewedIntent(plan, LIMITS);
  readiness.assertReady({ ...task, automation }, LIMITS, plan.qualification);
  const revision = plans.buildRevision(task, { automation, text: plan.text, steps: plan.steps, declaredActor: BY, channel: 'plan_api' });
  const record = { ...b, version: b.version + 1, revision: revision.revision, plan, planHash: policy.digest(plan),
    reviewKey: randomUUID(), fingerprint: revision.fingerprint, intent: automation.fingerprint, executorId: executor() };
  delete record.approval;
  const query = plans.basisGuard({ _id: task._id, updatedAt: task.updatedAt, 'codingBrief.version': b.version }, task);
  const update = { $set: { codingBrief: record, automation } };
  plans.recordPlanRevision(query, update, task, revision);
  const saved = await Task.findOneAndUpdate(query, update, { new: true, runValidators: true, writeConcern: wc }).lean();
  if (!saved) throw fail('Plan changed. Read the exact new version.');
  return render(saved);
}
function checkKey(task, input) {
  if (input.confirm !== true || !current(task) || input.reviewKey !== task.codingBrief.reviewKey)
    throw fail('Show the current plan and obtain fresh explicit approval.');
}
async function approve(task, input) {
  checkKey(task, input);
  const b = task.codingBrief;
  if (input.publicLowRisk !== true || typeof input.shareAcceptanceCriteria !== 'boolean')
    throw fail('Explicit public low-risk approval and a criteria sharing choice are required.');
  if (b.approval) {
    if (b.approval.shareAcceptanceCriteria !== input.shareAcceptanceCriteria || b.approval.notifyTelegram !== (input.notifyTelegram === true)) throw fail('A new decision requires a new revision.');
    return render(task);
  }
  draft(task);
  if (b.consultation && !['completed', 'failed'].includes(b.consultation.result.state))
    throw fail('Read the pending consultation before deciding.');
  if (b.executorId !== executor() || !(await autonomy().settings()).enabled) throw fail('Reviewed worker or autonomy unavailable.');
  const view = intake.view(task);
  if (view.state === 'proposed') {
    task = (await require('./taskIntakeService').decide(task.pipelineId, { state: 'accepted', by: BY, confirm: true,
      requestId: b.reviewKey, expectedRevision: view.revision, expectedScopeFingerprint: view.scopeFingerprint,
      reason: 'Owner confirmed the public engineering request and reviewed plan.' })).task;
  }
  await require('./pipelineTaskPlanService').decidePlan(task.pipelineId, { revision: b.revision, planFingerprint: b.fingerprint,
    by: BY, outcome: 'approved', reason: 'Owner confirmed this exact revision for a reviewed draft PR.' });
  task = await load(task.pipelineId);
  checkKey(task, input);
  draft(task);
  intake.assertAccepted(task);
  if (plans.planView(task).state !== 'approved') throw fail('Stale plan decision.');
  const approval = { approvalId: randomUUID(), notBefore: iso(), expiresAt: new Date(Date.now() + 7200000).toISOString(),
    minutes: 65, intakeRevision: task.intake.revision, planFingerprint: b.fingerprint, executorId: b.executorId,
    shareAcceptanceCriteria: input.shareAcceptanceCriteria, notifyTelegram: input.notifyTelegram === true, limits: LIMITS };
  return render(await change(task, { 'codingBrief.approval': approval, risk: 'low' }, { 'codingBrief.approval': null }));
}
async function cancel(task, input) {
  checkKey(task, input);
  const a = task.codingBrief.approval;
  if (!a || a.queueRequestId || task.codingAutonomy) throw fail('Use the native stop control once the worker has been authorized.');
  if (a.cancelledAt) return render(task);
  return render(await change(task, { 'codingBrief.approval.cancelledAt': iso() }, { 'codingBrief.approval.queueRequestId': null }));
}
async function operate(input) {
  if (input.action === 'paths') return require('./pipelineBriefPaths').search(input.query);
  if (input.action === 'capture') return capture(input);
  if (input.action === 'list') return { tasks: (await Task.find({ ...active, source: SOURCE }).sort({ updatedAt: -1 })
    .limit(25).lean()).map(t => ({ ...summary(t), stage: render(t).stage })) };
  const task = await load(input.pipelineId);
  switch (input.action) {
    case 'read': return render(task);
    case 'consult': case 'poll': return consultation(task, input);
    case 'propose': return propose(task, input);
    case 'go': return approve(task, input);
    case 'cancel': return cancel(task, input);
    default: throw fail('Unsupported action.');
  }
}
module.exports = { operate, current, load, change, executor, SOURCE, LIMITS, fail };

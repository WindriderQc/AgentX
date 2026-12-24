'use strict';

// The original LEAD.md is the sole authority. Old clients see a nonempty
// holder that can never match their actor. One rename updates all grants.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class ActionError extends Error {
  constructor(message, { exitCode = 1, outcome = 'failed', details = {} } = {}) {
    super(message);
    Object.assign(this, { exitCode, outcome, details });
  }
}
const refuse = (message, details) => new ActionError(message, { exitCode: 4, outcome: 'refused', details });
const usage = message => new ActionError(message, { exitCode: 2 });
const SCOPED = 'agentx-resource-leases/v1';
const FIELD = 'resource_leases: ';
const GLOBAL = 'global';
const ACTOR = /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,99}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validNote = s => typeof s === 'string' && s.trim() && s.length <= 2000 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(s);
const minute = now => now.toISOString().slice(0, 16) + 'Z';
const nameOf = actor => 'agentx-action (' + actor + ')';
const RESOURCE = /^(?:checkout(?::(?:product|instance))?|service(?::(?:core|benchmark|rag|data))?|hermes(?::[a-z0-9][a-z0-9-]{0,62})?|telegram|networkx|gmail|operations|skills)$/;
function resources(value) {
  if (value === undefined || value === GLOBAL) return [GLOBAL];
  const list = [...new Set(value.split(',').map(s => s.trim()))].sort();
  if (list.length > 32 || list.some(s => !RESOURCE.test(s))) throw usage('Unknown or empty maintenance resource. Use canonical names or omit --resources for global exclusion.');
  return list.filter(s => !s.includes(':') || !list.includes(s.split(':')[0]));
}
function deployResources(services) {
  return resources(['checkout:product', ...services.map(s => 'service:' + (s === 'benchmark-runner' ? 'benchmark' : s))].join(','));
}
function overlaps(a, b) {
  return a === GLOBAL || b === GLOBAL || a === b || a.startsWith(b + ':') || b.startsWith(a + ':');
}

function validGrants(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.every((item, i) =>
    item && typeof item.actor === 'string' && ACTOR.test(item.actor) && typeof item.leaseId === 'string' && UUID.test(item.leaseId)
    && validNote(item.purpose) && typeof item.since === 'string' && Number.isFinite(Date.parse(item.since))
    && (item.estimatedEnd === null || typeof item.estimatedEnd === 'string' && Number.isFinite(Date.parse(item.estimatedEnd)))
    && Array.isArray(item.resources) && item.resources.length > 0 && item.resources.length <= 32
    && item.resources.every(key => typeof key === 'string' && RESOURCE.test(key))
    && !rows.slice(0, i).some(prior => prior.actor === item.actor || prior.leaseId === item.leaseId
      || prior.resources.some(a => item.resources.some(b => overlaps(a, b)))));
}

function readLead(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  function field(i, name) {
    if (!lines[i]?.startsWith(name + ':')) throw new ActionError(file + ' line ' + (i + 1) + ' is not "' + name + ':"');
    return lines[i].slice(name.length + 1).trimStart();
  }
  const heldBy = field(1, 'held_by').trim(), since = field(2, 'since').trim(), notes = field(3, 'notes');
  const scoped = heldBy === SCOPED;
  const malformed = () => refuse('Inconsistent LEAD.md grants. Verify ownership before recovery.');
  if (!heldBy || lines.slice(4).filter(s => /^\s*resource_leases\s*:/.test(s)).length !== Number(scoped)) throw malformed();
  let grants = [];
  if (scoped) {
    if (!lines[4]?.startsWith(FIELD)) throw malformed();
    try { grants = JSON.parse(lines[4].slice(FIELD.length)); } catch { throw malformed(); }
    if (!validGrants(grants)) throw malformed();
  } else if (heldBy !== 'none') {
    const actor = /^agentx-action \((.+)\)$/.exec(heldBy)?.[1] || heldBy;
    const prefix = since + ' ' + heldBy + ': ';
    const purpose = notes.startsWith(prefix) ? notes.slice(prefix.length).split(' || ', 1)[0] : null;
    grants = [{ actor, purpose, resources: [GLOBAL], since, estimatedEnd: null }];
  }
  return { lines, heldBy, since, notes, grants };
}

function writeLead(file, lead, grants, note) {
  const lines = [...lead.lines];
  const scoped = grants.length && grants[0].leaseId;
  lines[1] = 'held_by: ' + (scoped ? SCOPED : grants.length ? nameOf(grants[0].actor) : 'none');
  lines[2] = 'since: ' + (grants[0]?.since || '');
  lines[3] = 'notes: ' + note + (lead.notes ? ' || ' + lead.notes : '');
  lines.splice(4, Number(lead.heldBy === SCOPED), ...(scoped ? [FIELD + JSON.stringify(grants)] : []));
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', fs.statSync(file).mode & 0o777);
  try {
    fs.writeFileSync(fd, lines.join('\n'));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

// The short writer guard also coordinates with previous launcher versions.
// A retained sidecar is never removed on a timeout.
function withLeadWriter(file, action) {
  const lock = file + '.writer-lock';
  const deadline = performance.now() + 1000;
  let fd;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx', 0o600); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (performance.now() >= deadline) throw refuse('The LEAD.md writer is busy or requires operator recovery.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12);
    }
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return action(readLead(file));
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}

function publicGrant({ actor, purpose, resources, since, estimatedEnd }) {
  return { actor, purpose, resources, since, estimatedEnd };
}
function summary({ heldBy, since, grants }) {
  // Status is also exposed to read-only clients. Keep operator notes local.
  return { heldBy, since, holders: grants.map(({ actor, resources, since, estimatedEnd }) => ({ actor, resources, since, estimatedEnd })) };
}

function negotiate(lead, requested, actor) {
  const blockers = [];
  for (const grant of lead.grants) {
    const own = grant.actor === actor;
    const conflicts = requested.filter(key => own || grant.resources.some(other => overlaps(key, other)));
    if (conflicts.length) blockers.push({ ...publicGrant(grant), conflicts,
      ...(own ? { sameActor: true, leaseId: grant.leaseId } : {}) });
  }
  const unblocked = requested.filter(key => !blockers.some(b => b.conflicts.includes(key)));
  return { available: !blockers.length, resources: requested, blockers, unblocked };
}
function leadRefusal(lead, requested, actor) {
  const result = negotiate(lead, requested, actor);
  if (result.available) return null;
  const first = result.blockers[0];
  const holder = lead.heldBy === SCOPED ? nameOf(first.actor) : lead.heldBy;
  return refuse('LEAD.md is held by ' + holder + ' since ' + first.since + ' for ' + first.conflicts.join(', '),
    { heldBy: holder, ...result });
}

function acquireLead(file, actor, purpose, now = new Date(), requested = [GLOBAL], estimate = null) {
  if (!ACTOR.test(actor || '') || !validNote(purpose)) throw usage('Invalid actor or lease purpose');
  return withLeadWriter(file, lead => {
    const held = leadRefusal(lead, requested, actor);
    if (held) throw held;
    const holder = nameOf(actor);
    const grant = { actor, purpose, resources: requested, since: minute(now), estimatedEnd: null };
    if (requested[0] !== GLOBAL) {
      grant.leaseId = randomUUID();
      grant.since = now.toISOString();
      grant.estimatedEnd = estimate ? new Date(now.getTime() + estimate * 60000).toISOString() : null;
      if (!validGrants([...lead.grants, grant])) throw usage('Invalid maintenance grant');
    }
    const label = grant.leaseId ? '[' + requested.join(',') + '] ' : '';
    writeLead(file, lead, [...lead.grants, grant], minute(now) + ' ' + holder + ': ' + label + purpose);
    return grant.leaseId ? grant : holder;
  });
}

function releaseLead(file, holder, summary, now = new Date()) {
  return withLeadWriter(file, lead => {
    const scoped = typeof holder === 'object' && holder !== null;
    const grant = scoped
      ? lead.grants.find(g => g.leaseId && g.leaseId === holder.leaseId && g.actor === holder.actor)
      : lead.heldBy !== SCOPED && holder === lead.heldBy && lead.grants[0];
    if (!grant) return false;
    const note = String(summary).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 2000);
    writeLead(file, lead, lead.grants.filter(g => g !== grant), minute(now) + ' ' + nameOf(grant.actor) + ': ' + note + ' Released.');
    return true;
  });
}

function queueMinutes(value) {
  const minutes = Number(value ?? 0);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw usage('--queue-minutes must be between 0 and 1440');
  return minutes;
}
function estimateMinutes(value) {
  if (value === undefined) return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw usage('--estimate-minutes must be positive, at most 1440');
  return minutes;
}

// A waiter owns nothing. Watch the directory, since a successful write
// replaces the inode. A missed notification cannot suppress the next check.
function waitForChange(file, ms, observedInode) {
  return new Promise(resolve => {
    let watcher;
    const timer = setTimeout(done, Math.min(ms, 5000));
    function done() {
      clearTimeout(timer);
      watcher?.close();
      resolve();
    }
    try {
      watcher = fs.watch(path.dirname(file), (_, name) => {
        if (!name || name === path.basename(file)) done();
      });
      watcher.on('error', () => watcher.close());
      // A release between the initial read and watch registration replaces
      // the inode. Wake immediately even on a very short queue budget.
      if (observedInode !== undefined && fs.statSync(file).ino !== observedInode) done();
    } catch { /* bounded timer fallback */ }
  });
}

async function claim(file, actor, note, requested, options) {
  const estimate = estimateMinutes(options['estimate-minutes']);
  if (estimate && requested[0] === GLOBAL) throw usage('--estimate-minutes needs named resources');
  const duration = queueMinutes(options['queue-minutes']) * 60000;
  const deadline = performance.now() + duration;
  let last, previous;
  for (;;) {
    if (last && performance.now() >= deadline) throw last;
    const observedInode = duration ? fs.statSync(file).ino : undefined;
    const held = leadRefusal(readLead(file), requested, actor);
    if (!held) {
      try { return acquireLead(file, actor, note, new Date(), requested, estimate); }
      catch (error) {
        if (!error.details?.blockers) throw error;
        last = error;
      }
    } else last = held;
    const remaining = deadline - performance.now();
    if (remaining <= 0 || last.details.blockers.some(b => b.sameActor)) throw last;
    const notice = JSON.stringify({ state: 'waiting', ...last.details });
    const wake = waitForChange(file, remaining, observedInode);
    if (notice !== previous) process.stderr.write(notice + '\n');
    previous = notice;
    await wake;
  }
}

function preview(file, requested, actor) {
  if (actor !== undefined && !ACTOR.test(actor)) throw usage('Invalid actor');
  const result = negotiate(readLead(file), requested, actor);
  if (fs.existsSync(file + '.writer-lock')) {
    return { ...result, available: false, unblocked: [], writerBusy: true };
  }
  return result;
}

async function lease(config, options) {
  const file = config.leadFile;
  const actor = options.actor;
  const dry = options['dry-run'];
  const releasing = Object.hasOwn(options, 'release');
  const allowed = dry ? ['actor', 'dry-run', 'resources', 'claim']
    : releasing ? ['actor', 'release', 'lease-id'] : ['actor', 'claim', 'resources', 'estimate-minutes', 'queue-minutes'];
  if (Object.keys(options).some(k => !allowed.includes(k))) throw usage('Invalid flags for this lease operation');
  if (dry) return preview(file, resources(options.resources), actor);
  if (!ACTOR.test(actor || '')) throw usage('--actor needs a stable identifier of 1 to 100 characters');
  const note = releasing ? options.release : options.claim;
  if (!validNote(note)) throw usage('Use --claim or --release with one nonempty line of at most 2000 characters');
  const holder = nameOf(actor);
  let leaseId = options['lease-id'], requested;
  if (!releasing) {
    requested = resources(options.resources);
    const grant = await claim(file, actor, note.trim(), requested, options);
    leaseId = grant.leaseId;
  } else {
    if (leaseId !== undefined && !UUID.test(leaseId)) throw usage('Invalid --lease-id');
    if (!releaseLead(file, leaseId ? { actor, leaseId } : holder, note.trim())) {
      throw refuse('Only the current holder with its matching lease ID can release this lease.', summary(readLead(file)));
    }
  }
  return { operation: releasing ? 'release' : 'claim', holder, leaseId, resources: requested, lease: summary(readLead(file)) };
}

module.exports = { ActionError, refuse, usage, readLead, acquireLead, releaseLead, lease, summary, leadRefusal,
  deployResources, preview, waitForChange, queueMinutes, estimateMinutes };

#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { prepareEvaluation } = require('../src/services/collaboration/plan');
const { runEvaluation } = require('../src/services/collaboration/evaluation');

const usage = `Compare one solver, independent attempts, Council and a shared note board.
  npm run evaluate:collaboration -- --plan | --dry-run | --live [options]
  npm run evaluate:collaboration -- --stop | --status --request-id ID
  --stop                     Owner only. Request a stop after the current inference.
  --status                   Read release and checkpoint progress without inference.
  --resume-from ID           Live only. Use a NEW approved ID and the original plan.
  --recover-attempt ID       Retain complete trials from a proven failed resume of that ID.
  --suite math|repo          Fixed integer problems or isolated repository repairs.
  --tasks id,id              Subset from the plan, in the supplied order.
  --seats 2..4               Members per team (default 2).
  --tokens 256..4096         Base allowance per team call (default 1024). Plan shows phase caps.
  --seed n --repeats 1..5    First seed (default 101), spaced by 1000 per repetition.

Plan and dry-run are offline. Dry-run checks the reference answers only.
Live requires --request-id, --core, --host and --model from an approved plan.
Use the heavy-work queue first. Keep the same ID after a lost reply.`;

function parse(argv) {
  const flags = ['plan', 'dry-run', 'live', 'stop', 'status', 'help'];
  const fields = ['suite', 'tasks', 'seats', 'tokens', 'seed', 'repeats', 'request-id', 'core', 'host', 'model',
    'resume-from', 'recover-attempt'];
  const { values, tokens } = parseArgs({ args: argv, strict: true, tokens: true,
    options: Object.fromEntries([...flags, ...fields].map(key => [key, { type: flags.includes(key) ? 'boolean' : 'string' }])) });
  if (values.help) return { mode: 'help' };
  const options = tokens.filter(token => token.kind === 'option');
  if (new Set(options.map(token => token.name)).size !== options.length) throw new Error('Duplicate option');
  const modes = flags.filter(key => values[key]);
  if (modes.length !== 1) throw new Error('Choose one of --plan, --dry-run, --live, --stop or --status');
  if (values.stop || values.status) {
    if (!values['request-id'] || options.length !== 2) throw new Error('Supply only the exact --request-id');
    return { mode: modes[0], input: { requestId: values['request-id'] } };
  }
  const input = { suite: values.suite, tasks: values.tasks?.split(',').map(id => id.trim()) };
  if (values['resume-from'] !== undefined) {
    if (!values.live || !values['resume-from']) throw new Error('--resume-from requires --live and a stopped ID');
    input.resumeFrom = values['resume-from'];
  }
  if (values['recover-attempt'] !== undefined) {
    if (!input.resumeFrom || !values['recover-attempt']) throw new Error('--recover-attempt requires --resume-from');
    input.recoverAttempt = values['recover-attempt'];
  }
  for (const key of ['seats', 'tokens', 'seed', 'repeats']) {
    if (values[key] !== undefined) input[key] = Number(values[key]);
  }
  for (const key of ['request-id', 'core', 'host', 'model']) {
    if (values.live && !values[key]) throw new Error(`--${key} is required for live evaluation`);
    if (!values.live && values[key] !== undefined) throw new Error(`--${key} applies only to live evaluation`);
    if (values.live) input[key === 'request-id' ? 'requestId' : key] = values[key];
  }
  return { mode: modes[0], input };
}

async function main(argv) {
  const { mode, input } = parse(argv);
  if (mode === 'help') return usage;
  if (mode === 'plan' || mode === 'dry-run') {
    const prepared = prepareEvaluation(input);
    if (mode === 'plan') return prepared.plan;
    const { report } = await runEvaluation({ ...prepared, dryRun: true });
    return { kind: report.kind, verified: prepared.plan.tasks.map(task => task.id),
      simulatedCalls: report.execution.calls, modelCalls: 0, planFingerprint: prepared.plan.fingerprint };
  }
  const { requestStop, status, checkId } = require('../src/services/collaboration/control');
  checkId(input.requestId);
  const connect = require('../config/db');
  await connect();
  try {
    if (mode === 'stop') return await requestStop(input.requestId);
    if (mode === 'status') return await status(input.requestId);
    const { runCampaign } = require('../src/services/collaboration/campaign');
    return await runCampaign(input);
  } finally {
    await require('mongoose').disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => {
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    if (process.argv.includes('--live') && !['completed', 'stopped'].includes(result.status)) process.exitCode = 1;
  }).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { parse, main };

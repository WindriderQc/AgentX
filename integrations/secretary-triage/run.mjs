// Launch only under the instance's single Operations owner for this mailbox.
import { constants as fs } from 'node:fs';
import { access, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { progress } from './progress.mjs';
import { hermesSettings } from './hermes.mjs';
import { privateDirectory, privateJson } from '../openclaw/gmail-secretary/lib/private-state.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const valid = ok => { if (!ok) throw new Error('Invalid private triage configuration'); };

async function privateText(file) {
  valid(path.isAbsolute(file));
  const handle = await open(file, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  try {
    const st = await handle.stat();
    valid(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077) && st.size > 0 && st.size <= 1000000);
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

export async function configure(argv, env) {
  const token = env.AGENTX_LLM_SECRETARY_TOKEN?.trim();
  const requestId = env.AGENTX_OPERATION_REQUEST_ID;
  valid(argv.length === 2 && token && !/\s/.test(token) && uuid.test(requestId));
  const config = JSON.parse(await privateText(argv[0]));
  const prompt = await privateText(argv[1]);
  valid(prompt.trim() && typeof config.account === 'string' && config.account.trim()
    && config.account !== 'auto' && (config.agentIds === undefined ||
      (Array.isArray(config.agentIds) && config.agentIds.includes('secretary'))));
  for (const key of ['keyringPasswordFile', 'triageStateFile', 'evidenceHelperPath', 'evidenceRoot', 'auditLog']) {
    valid(path.isAbsolute(config[key]));
  }
  if (config.readingStateFile !== undefined) valid(path.isAbsolute(config.readingStateFile));
  valid(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/.test(config.coreUrl));
  valid(new URL(config.coreUrl).pathname === '/');
  valid(config.gogPath === 'gog' || path.isAbsolute(config.gogPath));
  if (config.gogPath !== 'gog') await access(config.gogPath, fs.X_OK);
  await access(config.keyringPasswordFile, fs.R_OK);
  await access(config.evidenceHelperPath, fs.R_OK);
  await access(config.evidenceRoot, fs.R_OK | fs.W_OK | fs.X_OK);
  const hermes = await hermesSettings(config, env);
  return { config, token, requestId, prompt, hermes };
}

// Keep the in-flight receipt even when killed. Only an exact verified receipt
// permits a reply to be replayed. The scheduler owns uncertain-run recovery.
export async function dispatch({ config, requestId }, run) {
  const dir = path.join(config.evidenceRoot, 'transport-state', 'gmail-triage');
  const file = path.join(dir, requestId + '.json');
  const receipt = { kind: 'gmail-triage', requestId, verified: true };
  const started = { ...receipt, verified: false, startedAt: new Date().toISOString() };
  await privateDirectory(dir);
  try { await privateJson(file, started, { exclusive: true }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const old = JSON.parse(await readFile(file, 'utf8'));
    valid(old.kind === receipt.kind && old.requestId === requestId && old.verified === true);
    return receipt;
  }
  const trace = progress(dir, started);
  let stats;
  try {
    stats = await run(trace.mark);
  } catch (error) {
    const failure = await trace.failed();
    if (!failure) throw error;
    return failure;
  }
  await trace.complete(stats);
  await privateJson(file, { ...started, verified: true, finishedAt: new Date().toISOString(), stats });
  return receipt;
}

if (import.meta.main) {
  process.umask(0o077);
  process.exitCode = 2;
  try {
    const settings = await configure(process.argv.slice(2), process.env);
    // Only the selected inference adapter receives this bearer, never Gmail or evidence helpers.
    delete process.env.AGENTX_LLM_SECRETARY_TOKEN;
    const { driver } = await import('./driver.mjs');
    const { runTriage } = await import('./triage.mjs');
    const tools = driver(settings.config, settings);
    process.exitCode = 1;
    const receipt = await dispatch(settings, mark => runTriage(tools, mark));
    process.stdout.write(JSON.stringify(receipt) + '\n');
    process.exitCode = receipt.verified ? 0 : 3;
  } catch {
    // Raw Gmail, inference and native diagnostics must not enter Operations.
  }
}

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, constants, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateDirectory, privateJson } from '../openclaw/gmail-secretary/lib/private-state.js';

const helper = fileURLToPath(new URL('./hermes_turn.py', import.meta.url));

async function invoke({ python, profile, baseUrl }, input) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'secretary-turn-'));
  try {
    return await new Promise((resolve, reject) => {
      const invalid = () => reject(new Error('Hermes Secretary did not confirm this turn'));
      const child = execFile(python, ['-IB', helper], {
        cwd: home, maxBuffer: 2000000, timeout: input.check ? 15000 : 240000, killSignal: 'SIGKILL',
        env: { HOME: home, HERMES_HOME: home, HERMES_DISABLE_LAZY_INSTALLS: '1',
          HERMES_API_TIMEOUT: '180', HERMES_STREAM_READ_TIMEOUT: '180', LANG: 'C.UTF-8',
          PATH: path.dirname(python) + ':/usr/bin:/bin' }
      }, (error, stdout) => {
        if (error) return invalid();
        try { resolve(JSON.parse(stdout)); } catch { invalid(); }
      });
      child.stdin.on('error', invalid);
      child.stdin.end(JSON.stringify({ profile, baseUrl, ...input }));
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function hermesSettings(config, env) {
  const python = env.AGENTX_TRIAGE_HERMES_PYTHON;
  const profile = env.AGENTX_TRIAGE_HERMES_PROFILE;
  if (python === undefined && profile === undefined) return null;
  if (!python || !profile || !path.isAbsolute(python) || !path.isAbsolute(profile)) {
    throw new Error('Incomplete Hermes Secretary settings');
  }
  await access(python, constants.X_OK);
  const settings = { python, profile, baseUrl: new URL('/api/llm/v1', config.coreUrl).href };
  if ((await invoke(settings, { check: true }))?.checked !== true) throw new Error('Invalid Secretary profile');
  return settings;
}

export function hermesExtractor({ hermes, evidenceRoot, requestId, token }, run = invoke) {
  const dir = path.join(evidenceRoot, 'transport-state', 'gmail-triage', requestId);
  let sequence = 0;
  return async (system, message, schema) => {
    const turnId = randomUUID();
    const file = path.join(dir, String(++sequence) + '.json');
    const intent = { engine: 'hermes', profile: 'secretary', requestId, turnId, startedAt: new Date().toISOString() };
    await privateDirectory(dir);
    await privateJson(file, intent, { exclusive: true });
    // No fallback on timeout or lost replies. The parent operation remains fenced.
    const reply = await run(hermes, { turnId, system, message, schema, token });
    if (reply?.turnId === turnId && reply.invalidOutput === true && Object.keys(reply).length === 2) {
      await privateJson(file, { ...intent, finishedAt: new Date().toISOString(), invalidOutput: true });
      return null; // No valid extraction. The caller records a validation failure.
    }
    if (reply?.turnId !== turnId || Object.keys(reply).length !== 2 || !reply.answer || typeof reply.answer !== 'object' || Array.isArray(reply.answer)) {
      throw new Error('Invalid Hermes answer');
    }
    await privateJson(file, { ...intent, finishedAt: new Date().toISOString() });
    return reply.answer;
  };
}

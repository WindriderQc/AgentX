'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fetch = require('node-fetch');
const { publishSnapshot } = require('./snapshotCopy');
const logger = require('../../config/logger');

const QDRANT_FETCH_TIMEOUT = Number(process.env.QDRANT_SNAPSHOT_TIMEOUT_MS) || 120000;
const PROFILE_HEADER = 'X-AgentX-Snapshot-Profile';

async function ragFetch(ragUrl, pathSuffix, options = {}) {
  const url = `${ragUrl}/api/rag${pathSuffix}`;
  const resp = await fetch(url, {
    timeout: QDRANT_FETCH_TIMEOUT,
    ...options,
    headers: { ...(options.headers || {}) }
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || body.ok === false) {
    const msg = body.error || `RAG ${options.method || 'GET'} ${pathSuffix} failed (${resp.status})`;
    const err = new Error(msg);
    err.code = resp.status === 404 ? 'NOT_FOUND' : 'RAG_ERROR';
    err.detail = body.detail;
    throw err;
  }
  return { data: body.data, meta: body.meta || {} };
}

async function downloadQdrantSnapshot(ragUrl, snapshotName, headers) {
  const resp = await fetch(`${ragUrl}/api/rag/snapshots/${encodeURIComponent(snapshotName)}/download`, {
    timeout: QDRANT_FETCH_TIMEOUT, headers
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || 'RAG snapshot download failed'), {
      code: resp.status === 404 ? 'NOT_FOUND' : 'RAG_ERROR'
    });
  }
  return resp;
}

function createQdrantBackups({
  getConfig, ensureBackupDir, secureBackupPath, validateQdrantSnapshotName, assertRestoreRehearsalEnabled
}) {
  async function createQdrantBackup() {
    ensureBackupDir();
    const { ragUrl, qdrantLocalDir } = getConfig();
    logger.info('Starting Qdrant snapshot via RAG');
    const { data, meta } = await ragFetch(ragUrl, '/snapshots', { method: 'POST' });
    const profile = meta.snapshotProfile;
    const scoped = typeof profile === 'string' && /^[0-9a-f]{64}$/.test(profile);
    const headers = scoped ? { [PROFILE_HEADER]: profile } : {};
    const result = { ...data, localPath: null, prunedLocal: [], prunedServer: [] };

    if (!validateQdrantSnapshotName(data?.name).valid) return result;
    try {
      const response = await downloadQdrantSnapshot(ragUrl, data.name, headers);
      result.localPath = await publishSnapshot(qdrantLocalDir, data, response, secureBackupPath);
    } catch (err) {
      logger.warn('Qdrant copy failed, preserving previous snapshots', { error: err.message });
      return result;
    }
    const { retentionDays } = getConfig();
    if (retentionDays > 0) {
      if (scoped) await pruneSnapshots(result, headers, retentionDays);
      else logger.warn('Qdrant retention skipped because RAG did not identify the snapshot profile');
    }
    return result;
  }

  // The local directory spans collections. Restrict retention to the inventory
  // of the profile that issued the verified copy, even during a rolling upgrade.
  async function pruneSnapshots(result, headers, retentionDays) {
    const { ragUrl, qdrantLocalDir } = getConfig();
    try {
      const { data: snapshots, meta } = await ragFetch(ragUrl, '/snapshots', { headers });
      const replacement = Array.isArray(snapshots) && snapshots.find(s => s?.name === result.name);
      if (!replacement || meta.snapshotProfile !== headers[PROFILE_HEADER]
          || (result.checksum && replacement.checksum !== result.checksum)
          || (result.size != null && replacement.size !== result.size)) {
        logger.warn('Qdrant retention skipped because the profile or replacement could not be verified');
        return;
      }
      const cutoff = Date.now() - retentionDays * 86400 * 1000;
      for (const snapshot of snapshots) {
        const name = snapshot?.name;
        if (name === result.name || !validateQdrantSnapshotName(name).valid
            || snapshot.creation_time == null || !(new Date(snapshot.creation_time).getTime() < cutoff)) continue;
        // A failed or ambiguous deletion must keep the local recovery copy.
        // The explicit operator delete also removes local-only files and is
        // intentionally not used for automatic retention.
        const { data } = await ragFetch(ragUrl, '/snapshots/' + encodeURIComponent(name), {
          method: 'DELETE', headers: { ...headers, 'X-AgentX-Confirm': 'DELETE ' + name }
        });
        if (data?.deleted !== true || data.name !== name) throw new Error('Unconfirmed snapshot deletion');
        result.prunedServer.push(name);
        const file = path.join(qdrantLocalDir, name);
        const local = fs.lstatSync(file, { throwIfNoEntry: false });
        if (local?.isFile() && local.mtimeMs < cutoff) {
          fs.unlinkSync(file);
          result.prunedLocal.push(name);
        }
      }
    } catch (err) {
      logger.warn('Qdrant retention stopped, preserving remaining snapshots', { error: err.message });
    }
  }

  async function listQdrantBackups() {
    const { data, meta } = await ragFetch(getConfig().ragUrl, '/snapshots');
    return { snapshots: data, meta };
  }

  async function restoreQdrantBackup(snapshotName) {
    assertRestoreRehearsalEnabled();
    if (!snapshotName || !/^[a-zA-Z0-9._-]+$/.test(snapshotName)) {
      throw Object.assign(new Error('Invalid snapshot name'), { code: 'INVALID_NAME' });
    }
    logger.info('Starting Qdrant restore', { snapshotName });
    const { data } = await ragFetch(getConfig().ragUrl, `/snapshots/${encodeURIComponent(snapshotName)}/restore`, {
      method: 'POST',
      headers: { 'X-AgentX-Confirm': `RESTORE ${snapshotName}` }
    });
    logger.info('Qdrant snapshot restored', { snapshotName });
    return data;
  }

  async function deleteQdrantBackup(snapshotName) {
    if (!snapshotName || !/^[a-zA-Z0-9._-]+$/.test(snapshotName)) {
      throw Object.assign(new Error('Invalid snapshot name'), { code: 'INVALID_NAME' });
    }

    // Best-effort server-side delete (may already be gone)
    let serverDeleted = false;
    try {
      await ragFetch(getConfig().ragUrl, `/snapshots/${encodeURIComponent(snapshotName)}`, {
        method: 'DELETE',
        headers: { 'X-AgentX-Confirm': `DELETE ${snapshotName}` }
      });
      serverDeleted = true;
    } catch (err) {
      if (err.code !== 'NOT_FOUND') throw err;
      logger.info('Qdrant server-side snapshot already gone', { snapshotName });
    }

    // Remove local copy if present
    const { qdrantLocalDir } = getConfig();
    let localDeleted = false;
    const localPath = path.join(qdrantLocalDir, snapshotName);
    const resolved = path.resolve(localPath);
    if (resolved.startsWith(qdrantLocalDir + path.sep) && fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
      localDeleted = true;
    }

    if (!serverDeleted && !localDeleted) {
      throw Object.assign(new Error(`Snapshot not found: ${snapshotName}`), { code: 'NOT_FOUND' });
    }

    logger.info('Qdrant snapshot deleted', { snapshotName, serverDeleted, localDeleted });
    return { name: snapshotName, serverDeleted, localDeleted };
  }

  return { createQdrantBackup, listQdrantBackups, restoreQdrantBackup, deleteQdrantBackup };
}

module.exports = { createQdrantBackups };

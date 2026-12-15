'use strict';

/**
 * Sibling endpoints a queued profile may also call: the other Ollama
 * endpoints of the same machine that its own Core heavy-work request covers
 * while that request is being executed. A profile started by hand, or a
 * request whose hosts name only the lane, gets none, so the concurrency probe
 * reports the other endpoints as not measured. Reads only; never throws.
 */

const { normalizeHostUrl } = require('../../helpers/ollamaHostConfig');
const { machineOf } = require('./laneCampaignPlan');
const logger = require('../../../config/logger');
const { getByUrl } = require('./hostProfileService');
const { runJournaledProfile } = require('./profilerRunJournal');

const EXECUTING = new Set(['dispatching', 'running']);

async function reservedSiblingEndpoints(queueRequestId, hostUrl, {
  list = () => require('../../clients/coreHeavyQueue').listHeavyWork()
} = {}) {
  if (!queueRequestId) return [];
  try {
    const job = ((await list())?.jobs || []).find(item => item.id === queueRequestId);
    if (!job || !EXECUTING.has(job.state)) return [];
    const own = normalizeHostUrl(hostUrl);
    if (!(job.hosts || []).some(url => normalizeHostUrl(url) === own)) return [];
    return [...new Set((job.hosts || []).map(url => normalizeHostUrl(url))
      .filter(url => url && url !== own && machineOf(url) === machineOf(own)))].sort();
  } catch (error) {
    logger.warn('Profiler: queue request unreadable; sibling endpoints left unmeasured', { queueRequestId, error: error.message });
    return [];
  }
}

async function reservedSiblingProfiles(queueRequestId, hostUrl) {
  const urls = await reservedSiblingEndpoints(queueRequestId, hostUrl);
  const hosts = await Promise.all(urls.map(async url => {
    const profile = await getByUrl(url);
    return profile?.hostId ? { hostUrl: url, hostId: profile.hostId } : null;
  }));
  return hosts.filter(Boolean);
}

function siblingRunner(lease, hosts) {
  const byUrl = new Map(hosts.map(host => [host.hostUrl, host]));
  return (hostUrl, modelName, operation) => {
    const host = byUrl.get(hostUrl);
    if (!host) throw new Error('Missing native admission for the profiler sibling endpoint');
    lease.identityFor(hostUrl);
    return runJournaledProfile(lease, { ...host, modelName }, operation);
  };
}

module.exports = { reservedSiblingEndpoints, reservedSiblingProfiles, siblingRunner };

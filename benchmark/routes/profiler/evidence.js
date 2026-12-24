'use strict';

const express = require('express');
const router = express.Router();
const HostProfile = require('../../models/HostProfile');
const modelProfiles = require('../../src/services/profiler/modelProfileService');
const performanceProfiles = require('../../src/services/profiler/modelPerformanceProfileService');
const { readStageCheckpoint } = require('../../src/services/profiler/profilerStageCheckpoint');
const contextProfiles = require('../../src/services/modelContextProfileService');
const { resolveRuntimeArtifactReceipt } = require('../../src/services/profiler/artifactIdentityService');
const laneCapabilities = require('../../src/services/profiler/laneCapabilityService');
const toolQualifications = require('../../src/services/qualification/toolCapabilityQualificationService');
const ModelPerformanceProfile = require('../../models/ModelPerformanceProfile');
const {
  projectReadinessEntry,
  projectReadinessProfiles
} = require('../../src/services/profiler/profilerReadinessProjectionService');
const { normalizeHostUrl } = require('../../../shared/artifactIdentity');
const { normalizeModelTag } = require('../../../shared/modelNames');

function mapToObject(value) {
  return value instanceof Map ? Object.fromEntries(value) : (value || {});
}

function serializeModelProfile(profile) {
  if (!profile) return null;
  const thinkingProfiles = Object.fromEntries(
    Object.entries(mapToObject(profile.thinkingProfiles)).filter(([, entry]) =>
      !new Set(['pending_reconciliation', 'authority_invalidated']).has(entry?.authorityState)
    )
  );
  return {
    name: profile.name,
    capabilities: profile.capabilities || {},
    thinkingProfiles,
    readiness: mapToObject(profile.readiness),
    updatedAt: profile.updatedAt || null
  };
}

function toolIdentityFromQuery(modelName, hostUrl, query = {}) {
  const identity = {
    modelName,
    hostUrl,
    hostId: String(query.hostId || '').trim(),
    artifactDigest: String(query.artifactDigest || '').trim(),
    runtimeFingerprint: String(query.runtimeFingerprint || '').trim()
  };
  return identity.hostId && identity.artifactDigest && identity.runtimeFingerprint
    ? identity
    : null;
}

function missingToolEvidence() {
  return {
    contract: toolQualifications.QUALIFICATION_SCHEMA_VERSION,
    state: 'unknown',
    supported: null,
    qualified: false,
    reasons: ['artifact_identity_required'],
    expected: toolQualifications.currentEvidenceContract(),
    evidence: null
  };
}

router.get('/readiness', async (_req, res) => {
  try {
    const profiles = (await modelProfiles.getAll()).map(profile => ({ name: profile.name, readiness: profile.readiness }));
    const projected = await projectReadinessProfiles(profiles);
    res.json({
      status: 'success',
      data: {
        profiles: projected
      }
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/host', async (req, res) => {
  try {
    const hostUrl = normalizeHostUrl(req.query.hostUrl);
    if (!hostUrl) {
      return res.status(400).json({ status: 'error', error: 'hostUrl is required' });
    }
    const hostProfile = await HostProfile.findOne({ hostUrl })
      .select('hostId hostUrl displayName gpu gpus gpuDriverIdentityVersion ollama cpu gpuDriverActivation.requestId gpuDriverActivation.preparationId gpuDriverActivation.targetFingerprint gpuDriverActivation.state')
      .lean();
    return res.json({ status: 'success', data: { hostProfile: hostProfile || null } });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/inference/:modelName', async (req, res) => {
  try {
    const modelName = normalizeModelTag(req.params.modelName);
    const hostUrl = normalizeHostUrl(req.query.hostUrl);
    if (!modelName || !hostUrl) {
      return res.status(400).json({ status: 'error', error: 'modelName and hostUrl are required' });
    }
    const toolIdentity = toolIdentityFromQuery(modelName, hostUrl, req.query);
    const readToolQualification = () => toolIdentity
      ? toolQualifications.resolveQualification(toolIdentity)
      : missingToolEvidence();
    // Core already read live readiness to resolve this artifact. Older clients
    // still receive the full projection, even when they supply an identity.
    if (req.query.toolOnly === '1') {
      const toolQualification = await readToolQualification();
      return res.json({ status: 'success', data: { toolQualification } });
    }
    const [hostProfile, modelProfile, toolQualification] = await Promise.all([
      HostProfile.findOne({ hostUrl })
        .select('hostId hostUrl displayName gpu gpus gpuDriverIdentityVersion ollama cpu gpuDriverActivation.requestId gpuDriverActivation.preparationId gpuDriverActivation.targetFingerprint gpuDriverActivation.state')
        .lean(),
      modelProfiles.getByName(modelName),
      readToolQualification()
    ]);
    let serializedModelProfile = serializeModelProfile(modelProfile);
    const hostId = hostProfile?.hostId || null;
    const rawReadiness = hostId ? mapToObject(modelProfile?.readiness)?.[hostId] : null;
    if (serializedModelProfile && hostId && rawReadiness) {
      const evidence = rawReadiness.evidenceId
        ? await ModelPerformanceProfile.findOne({ _id: rawReadiness.evidenceId }).lean()
        : null;
      const projected = await projectReadinessEntry(
        modelName,
        hostId,
        rawReadiness,
        new Map(evidence ? [[String(evidence._id), evidence]] : [])
      );
      serializedModelProfile = {
        ...serializedModelProfile,
        readiness: { [hostId]: projected }
      };
    }
    return res.json({
      status: 'success',
      data: {
        hostProfile: hostProfile || null,
        modelProfile: serializedModelProfile,
        toolQualification
      }
    });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

// Lane capability profiles (#832): what each pinned or routed model can do on
// its host, from existing evidence only. Read-only; starts no measurement.
router.get('/lanes', async (_req, res) => {
  try {
    return res.json({ status: 'success', data: await laneCapabilities.listLaneCapabilities() });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

// Read-only preview: which lanes, at what time on which machine, and whether
// they all fit in the window. Records nothing.
router.get('/lanes/campaign/plan', async (req, res) => {
  try {
    const data = await laneCapabilities.previewLaneCampaign({
      notBefore: req.query.notBefore, startBefore: req.query.startBefore, all: req.query.all === 'true'
    });
    return res.json({ status: 'success', data });
  } catch (err) {
    return res.status(err.statusCode || 502).json({ status: 'error', error: err.statusCode ? err.message : 'The campaign plan is unavailable' });
  }
});

router.post('/lanes/campaign', async (req, res) => {
  try {
    const data = await laneCapabilities.requestLaneCampaign({
      notBefore: req.body?.notBefore, startBefore: req.body?.startBefore, all: req.body?.all === true,
      autoStart: req.body?.autoStart === true, planFingerprint: req.body?.planFingerprint
    });
    return res.status(201).json({ status: 'success', data });
  } catch (err) {
    if (err.code === 'LANE_CAMPAIGN_PLAN_CHANGED') {
      return res.status(409).json({ status: 'error', code: err.code, error: err.message, data: err.plan });
    }
    return res.status(err.statusCode || 502).json({ status: 'error', error: err.statusCode ? err.message : 'Check the campaign in Calendar before retrying.' });
  }
});

router.post('/lanes/measure', async (req, res) => {
  try {
    const data = await laneCapabilities.requestLaneMeasurement(req.body || {});
    return res.status(201).json({ status: 'success', data });
  } catch (err) {
    const status = err.statusCode || (err.status >= 400 && err.status < 500 ? 409 : 502);
    return res.status(status).json({ status: 'error', error: err.statusCode ? err.message : 'Check the measurement in Calendar before retrying.' });
  }
});

router.get('/capability/:modelName', async (req, res) => {
  try {
    const model = normalizeModelTag(req.params.modelName);
    const hostUrl = normalizeHostUrl(req.query.hostUrl);
    if (!model || !hostUrl) {
      return res.status(400).json({ status: 'error', error: 'modelName and hostUrl are required' });
    }
    const digest = String(req.query.artifactDigest || '').trim();
    const runtimeFingerprint = String(req.query.runtimeFingerprint || '').trim();
    const capability = await laneCapabilities.capabilityFor({
      model, hostUrl, artifact: digest && runtimeFingerprint ? { digest, runtimeFingerprint } : null
    });
    return res.json({ status: 'success', data: { capability } });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/context/:modelName', async (req, res) => {
  try {
    const modelName = normalizeModelTag(req.params.modelName);
    const hostUrl = normalizeHostUrl(req.query.hostUrl);
    const artifact = {
      digest: String(req.query.artifactDigest || '').trim(),
      runtimeFingerprint: String(req.query.runtimeFingerprint || '').trim()
    };
    if (!modelName || !hostUrl || !artifact.digest || !artifact.runtimeFingerprint) {
      return res.status(400).json({
        status: 'error',
        error: 'modelName, hostUrl, artifactDigest, and runtimeFingerprint are required'
      });
    }
    const contextProfile = await contextProfiles.findContextProfile(modelName, hostUrl, artifact);
    return res.json({ status: 'success', data: { contextProfile: contextProfile || null } });
  } catch (err) {
    return res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/roster', async (req, res) => {
  try {
    const data = await performanceProfiles.getRoster({
      hostId: req.query.hostId || undefined,
      modelName: req.query.modelName || undefined
    });
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/runtime/:modelName', async (req, res) => {
  const modelName = normalizeModelTag(req.params.modelName);
  const hostId = String(req.query.hostId || '').trim();
  const hostUrl = normalizeHostUrl(req.query.hostUrl);
  if (!modelName || !hostId || !hostUrl) {
    return res.status(400).json({
      status: 'error',
      code: 'RUNTIME_ARTIFACT_IDENTITY_SELECTOR_REQUIRED',
      error: 'modelName, hostId, and hostUrl are required'
    });
  }
  try {
    const receipt = await resolveRuntimeArtifactReceipt(modelName, hostId, hostUrl);
    return res.json({ status: 'success', data: { receipt } });
  } catch (err) {
    return res.status(err.statusCode || 409).json({
      status: 'error',
      code: err.code || 'RUNTIME_ARTIFACT_IDENTITY_UNAVAILABLE',
      error: err.message
    });
  }
});

router.get('/checkpoint/:modelName/:hostId', async (req, res) => {
  try {
    const data = await readStageCheckpoint(req.params.hostId, normalizeModelTag(req.params.modelName), req.query.driverPreparationId);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

router.get('/:modelName/:hostId', async (req, res) => {
  try {
    const data = await performanceProfiles.getActiveProfile(req.params.modelName, req.params.hostId);
    if (!data) return res.status(404).json({ status: 'error', error: 'Profile evidence not found' });
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

module.exports = router;
module.exports.projectReadinessEntry = projectReadinessEntry;

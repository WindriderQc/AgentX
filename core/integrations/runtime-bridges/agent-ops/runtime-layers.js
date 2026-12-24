'use strict';

// Runtime roles are independent of both historical registry labels and gateway health.
function buildRuntimeLayers(ecosystemSnapshot, runtimeEvidence, hermesStatus) {
  const runtimeLayers = [
    {
      id: 'ecosystem', name: 'AgentX Core',
      host: `${Number(ecosystemSnapshot.health?.onlineHosts || 0)}/${Number(ecosystemSnapshot.health?.configuredHosts || 0)} hosts online`,
      type: 'product control plane', status: ecosystemSnapshot.health?.status || 'degraded',
      model: `${Number(ecosystemSnapshot.health?.observedModels || 0)} observed models`,
      boundary: 'Product-owned machine, model, routing, alert, and inference evidence.',
    },
    {
      id: 'hermes', name: 'Hermes', host: process.env.HERMES_PUBLIC_URL || process.env.HERMES_DASHBOARD_URL || 'external runtime',
      type: 'active agent runtime', status: hermesStatus, model: null,
    },
    ...(runtimeEvidence ? [{
      id: 'openclaw', name: 'OpenClaw', host: process.env.OPENCLAW_INVENTORY_SSH_TARGET || 'external runtime', type: 'retiring runtime',
      status: runtimeEvidence.source?.degraded ? 'degraded' : runtimeEvidence.status?.online ? 'ok' : 'unknown',
      model: runtimeEvidence.models?.default || null,
    }] : []),
  ];
  if (process.env.DSH_STUDIO_PUBLIC_URL) {
    let dshHost = 'configured external runtime';
    try { dshHost = new URL(process.env.DSH_STUDIO_PUBLIC_URL).host; } catch {}
    const isolation = String(process.env.DSH_STUDIO_ISOLATION || 'bubblewrap').trim().toLowerCase();
    runtimeLayers.push({
      id: 'dsh', name: 'DSH Studio', host: dshHost, type: 'interactive coding harness',
      status: 'unknown',
      model: String(process.env.DSH_STUDIO_MODEL || '').trim(),
      boundary: `Human-operated DSH workspace. Configured service isolation: ${isolation}; live state unverified.`,
      launchUrl: '/api/dsh/control-launch',
    });
  }
  return runtimeLayers;
}

module.exports = { buildRuntimeLayers };

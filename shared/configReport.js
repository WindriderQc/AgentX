'use strict';

const { buildEnvStatus } = require('./envStatus');

// Never copy arbitrary strings (addresses, paths, tokens, free-form JSON or
// account identifiers) from a process or another service into the dashboard.
const choices = {
  HOUSEHOLD_CONVERSATION_BACKEND: ['agentx','hermes','auto','opencode','openclaw'],
  HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND: ['agentx','hermes','auto','opencode','openclaw'],
  HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: ['agentx','hermes','openclaw'],
  HOUSEHOLD_BROWSER_STT_FALLBACK: ['personal'],
  HOUSEHOLD_FAMILY_WAITING_REACTIONS: ['off','observe','on'],
  MEMORY_REVIEW_MODE: ['shadow','review','apply'],
  MEMORY_REVIEW_AUTOMATION_MODE: ['off','shadow','safe'],
  OPENCLAW_CONVERSATION_FALLBACK_TASK: ['nestor_answer_light']
};
function safeValue(item, value) {
  if (item.secret || typeof value !== 'string') return null;
  if (choices[item.name]?.includes(value)) return value;
  if (/URL|PATH|HOST|KEY|MODEL|JSON|CREDENTIAL|TOKEN|PASSWORD|SECRET|COOKIE|URI|HASH|AUTH|DSN/.test(item.name)) return null;
  if (['true','false'].includes(value)) return value;
  if (/_(?:MS|SECONDS|DAYS|MINUTES|LIMIT|TIMEOUT|HOURS|INTERVAL|RETRIES|CONCURRENCY|THRESHOLD|BATCH_SIZE)$/.test(item.name)
    && /^\d{1,12}(?:\.\d{1,6})?$/.test(value)) return value;
  return null;
}

function report(service, env = process.env) {
  const status = buildEnvStatus({ service, env });
  for (const item of status.variables) {
    item.value = safeValue(item, item.value);
    item.redacted = item.set && item.value === null;
  }
  return status;
}

function registerConfigReport(app, service) {
  app.get('/api/config/status', (_req, res) => {
    res.set('Cache-Control', 'private, no-store').json(report(service));
  });
}
module.exports = { report, registerConfigReport, safeValue };

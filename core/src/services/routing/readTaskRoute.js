'use strict';

const router = require('../modelRouterConfig');
const hostConfig = require('../../helpers/ollamaHostConfig');

// The effective configuration is the same one used by GET /api/router/config.
// Role routes acquire their execution host later, when a request is dispatched.
module.exports = async function readTaskRoute({ taskType }) {
  await router.ensureTaskModelOverridesLoaded();
  router.refreshHosts();
  const routes = router.getEffectiveTaskModels();
  if (!Object.hasOwn(routes, taskType)) {
    throw Object.assign(new Error('Unknown router task type.'), { code: 'UNKNOWN_TASK_TYPE' });
  }
  const route = routes[taskType];
  const url = route.host && router.HOSTS[route.host];
  const registered = url && hostConfig.getConfiguredHosts().find(host => hostConfig.hostUrlKey(host.url) === hostConfig.hostUrlKey(url));
  return {
    source: 'router.taskModels', checkedAt: new Date().toISOString(), taskType, route,
    host: url ? { id: route.host, hostname: new URL(url).hostname, name: registered?.name || null,
      residency: registered?.residency || null } : null
  };
};

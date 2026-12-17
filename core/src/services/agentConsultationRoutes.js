'use strict';

const { createHash } = require('node:crypto');

// Fixed owner vocabulary. Configuration selects a transport, never a user-supplied URL.
const OPENCLAW = ['secretary', 'comptable', 'leadx', 'cloudx', 'main'];
const MEMBERS = [...OPENCLAW, 'reviewer'];
const digest = value => createHash('sha256').update(value).digest('hex');
const unavailable = () => Object.assign(new Error('The collaborator has no usable consultation route.'),
  { code: 'CONSULTATION_MEMBER_UNAVAILABLE' });

function endpoint(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw unavailable();
  return url.href.replace(/\/$/, '');
}

function routes(env) {
  const config = JSON.parse(env.AGENTX_TEAM_HERMES_JSON || '{}');
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).some(key => !MEMBERS.includes(key))) throw unavailable();
  const endpoints = new Set();
  if (env.HOUSEHOLD_HERMES_URL && Object.keys(config).length) endpoints.add(endpoint(env.HOUSEHOLD_HERMES_URL));
  return MEMBERS.flatMap(member => {
    if (!Object.hasOwn(config, member)) {
      return OPENCLAW.includes(member) ? [{ member, runtime: 'openclaw', profile: member,
        configured: Boolean(env.OPENCLAW_GATEWAY_URL && env.OPENCLAW_GATEWAY_TOKEN) }] : [];
    }
    const spec = config[member];
    if (!spec || typeof spec.profile !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(spec.profile)
      || typeof spec.token !== 'string' || !/^[!-~]+$/.test(spec.token) || spec.token === env.HOUSEHOLD_HERMES_TOKEN
      || spec.access !== undefined && spec.access !== 'read'
      || typeof spec.url !== 'string' || Object.keys(spec).some(k => !['profile','url','token','access'].includes(k))) throw unavailable();
    const url = endpoint(spec.url);
    if (endpoints.has(url)) throw unavailable();
    endpoints.add(url);
    return [{ member, runtime: 'hermes', profile: spec.profile, configured: true, ...(spec.access && { access: spec.access }),
      routeId: digest(JSON.stringify([member, spec.profile, url, ...(spec.access ? [spec.access] : [])])), config: { url, token: spec.token } }];
  });
}

function selectRoute(env, member) {
  try {
    const route = routes(env).find(row => row.member === member);
    if (route) return route;
  } catch { /* No secrets from parsing errors. Never fall back to another agent. */ }
  throw unavailable();
}

function describeRoutes(env = process.env) {
  try {
    return routes(env).map(({ member, runtime, profile, configured, access }) =>
      ({ member, runtime, profile, configured, ...(access && { access }) }));
  } catch { return []; }
}

module.exports = { MEMBERS, OPENCLAW, describeRoutes, selectRoute };

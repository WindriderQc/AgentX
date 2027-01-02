'use strict';

const { createHash } = require('node:crypto');

// Built-ins retain their default transports. Additional instance readers
// require a dedicated Hermes binding, never an OpenClaw fallback.
const OPENCLAW = ['secretary', 'comptable', 'leadx', 'cloudx', 'main'];
const MEMBERS = [...OPENCLAW, 'reviewer'];
const digest = value => createHash('sha256').update(value).digest('hex');
const NAME = /^[a-zA-Z][a-zA-Z0-9 _-]{2,39}$/;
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
    || Object.keys(config).length > 32) throw unavailable();
  const readers = Object.keys(config).filter(key => !MEMBERS.includes(key));
  const reserved = ['family', 'child', 'nestor', 'owner', 'default', 'constructor', 'prototype'];
  const names = new Set([...MEMBERS, ...reserved]);
  // Names make a collaborator directly addressable. A reader always has them;
  // a built-in role may declare them for the same read-only conversation.
  const named = MEMBERS.filter(member => config[member]?.names !== undefined);
  for (const member of [...named, ...readers]) {
    const spec = config[member];
    if (spec?.access !== 'read' || !Array.isArray(spec.names) || !spec.names.length || spec.names.length > 5
        || typeof spec.names[0] !== 'string' || spec.names[0].toLowerCase() !== member) throw unavailable();
    for (const [index, name] of spec.names.entries()) {
      if (typeof name !== 'string' || !NAME.test(name) || name !== name.trim()
          || names.has(name.toLowerCase()) && !(index === 0 && MEMBERS.includes(member))) throw unavailable();
      names.add(name.toLowerCase());
    }
  }
  for (const member of readers) {
    const spec = config[member];
    if (!/^[a-z][a-z0-9_-]{2,39}$/.test(member) || spec.profile !== member
        || typeof spec.expertise !== 'string' || !/^[\p{L}\p{N} ,.'()-]{3,160}$/u.test(spec.expertise)) throw unavailable();
    if (Object.values(config).some(other => other !== spec && (other?.token === spec.token || other?.profile === member))
        || [env.HOUSEHOLD_FAMILY_HERMES_TOKEN, env.AGENTX_NETWORK_READ_TOKEN].includes(spec.token)) throw unavailable();
  }
  const endpoints = new Set();
  if (env.HOUSEHOLD_HERMES_URL && Object.keys(config).length) endpoints.add(endpoint(env.HOUSEHOLD_HERMES_URL));
  if (env.HOUSEHOLD_FAMILY_HERMES_URL && readers.length) endpoints.add(endpoint(env.HOUSEHOLD_FAMILY_HERMES_URL));
  return [...MEMBERS, ...readers].flatMap(member => {
    const reader = readers.includes(member);
    const fields = ['profile', 'url', 'token', 'access', 'names'];
    if (reader) fields.push('expertise');
    if (!Object.hasOwn(config, member)) {
      return OPENCLAW.includes(member) ? [{ member, runtime: 'openclaw', profile: member,
        configured: Boolean(env.OPENCLAW_GATEWAY_URL && env.OPENCLAW_GATEWAY_TOKEN) }] : [];
    }
    const spec = config[member];
    if (!spec || typeof spec.profile !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(spec.profile)
      || typeof spec.token !== 'string' || !/^[!-~]+$/.test(spec.token) || spec.token === env.HOUSEHOLD_HERMES_TOKEN
      || spec.access !== undefined && spec.access !== 'read'
      || typeof spec.url !== 'string' || Object.keys(spec).some(k => !fields.includes(k))) throw unavailable();
    const url = endpoint(spec.url);
    if (endpoints.has(url) || reader && new URL(url).pathname !== '/') throw unavailable();
    endpoints.add(url);
    return [{ member, runtime: 'hermes', profile: spec.profile, configured: true, ...(spec.access && { access: spec.access }),
      ...(spec.names && { names: spec.names }), ...(reader && { expertise: spec.expertise }),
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
    return routes(env).map(({ member, runtime, profile, configured, access, names, expertise }) =>
      ({ member, runtime, profile, configured, ...(access && { access }), ...(names && { names }), ...(expertise && { expertise }) }));
  } catch { return []; }
}

module.exports = { MEMBERS, OPENCLAW, describeRoutes, selectRoute };

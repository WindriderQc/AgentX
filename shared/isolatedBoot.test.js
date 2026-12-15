'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { isolatedBoot } = require('./isolatedBoot');

const env = {
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/agentx_product',
  QDRANT_URL: 'http://127.0.0.1:6333'
};
const loopback = { lo: [{ address: '127.0.0.1', internal: true }, { address: '::1', internal: true }] };

test('normal service startup never depends on rehearsal networking', t => {
  const inspect = t.mock.method(os, 'networkInterfaces');
  assert.equal(isolatedBoot('core', undefined, {}), false);
  assert.equal(isolatedBoot('core', '0', {}), false);
  assert.throws(() => isolatedBoot('core', 'true', {}), /AGENTX_ISOLATED_BOOT/);
  assert.equal(inspect.mock.callCount(), 0);
});

test('all four service images acknowledge their own loopback-only boot', t => {
  t.mock.method(os, 'networkInterfaces', () => loopback);
  const marker = t.mock.method(console, 'error', () => {});
  for (const service of ['core', 'rag', 'data', 'benchmark']) {
    assert.equal(isolatedBoot(service, '1', env), true);
    assert.deepEqual(marker.mock.calls.at(-1).arguments, ['[isolated-boot] ' + service]);
  }
  assert.throws(() => isolatedBoot('other', '1', env), /Isolated boot/);
  assert.equal(marker.mock.callCount(), 4);
});

test('a local bind alone cannot qualify a connected or unknown namespace', t => {
  const marker = t.mock.method(console, 'error', () => {});
  for (const network of [{}, { ...loopback, eth0: [{ address: '192.0.2.1', internal: false }] }]) {
    const inspect = t.mock.method(os, 'networkInterfaces', () => network);
    assert.throws(() => isolatedBoot('benchmark', '1', env), /loopback-only/);
    inspect.mock.restore();
  }
  assert.equal(marker.mock.callCount(), 0);
});

test('rejects test URI overrides, non-loopback binds and unexpected database settings', t => {
  t.mock.method(os, 'networkInterfaces', () => loopback);
  for (const [service, override] of [
    ['core', { NODE_ENV: 'test', MONGODB_URI_TEST: 'mongodb://mongo/test' }],
    ['core', { HOST: '0.0.0.0' }],
    ['rag', { QDRANT_URL: 'http://qdrant:6333' }],
    ['core', { QDRANT_URL: undefined }],
    ['data', { MONGO_URL: 'mongodb://mongo/agentx_product' }],
    ['data', { MONGODB_URI: 'mongodb://mongo/agentx_product' }],
    ['benchmark', { MONGODB_URI: env.MONGODB_URI + '?replicaSet=other' }]
  ]) {
    assert.throws(() => isolatedBoot(service, '1', { ...env, ...override }), /loopback-only/);
  }
});

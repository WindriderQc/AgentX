'use strict';

const os = require('node:os');

// This check verifies the launcher's network namespace. It cannot isolate the
// process or establish that the databases in that namespace are disposable.
function isolatedBoot(service, flag, env = process.env) {
  if (flag === undefined || flag === '0') return false;
  if (flag !== '1') throw new Error('AGENTX_ISOLATED_BOOT must be 0 or 1');
  const addresses = Object.values(os.networkInterfaces()).flat();
  if (!['core', 'benchmark', 'data', 'rag'].includes(service)
    || env.NODE_ENV !== 'production'
    || env.HOST !== '127.0.0.1'
    || env.MONGODB_URI !== 'mongodb://127.0.0.1:27017/agentx_product'
    || (service === 'data' && env.MONGO_URL && env.MONGO_URL !== env.MONGODB_URI)
    || (['core', 'rag'].includes(service) && env.QDRANT_URL !== 'http://127.0.0.1:6333')
    || !addresses.some(addr => addr.address === '127.0.0.1')
    || addresses.some(addr => !addr.internal)) {
    throw new Error('Isolated boot requires a known production image and disposable loopback-only network and databases');
  }
  console.error('[isolated-boot] ' + service);
  return true;
}

module.exports = { isolatedBoot };

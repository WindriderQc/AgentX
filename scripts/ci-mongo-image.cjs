'use strict';

// Run on stdin in each disposable Compose service, so resolution starts in
// the built /app with development dependencies omitted. With the disposable
// project, environment file and data profile selected, run from the repo root
// after Compose health checks. Each run uses its own synthetic database, which
// is discarded with that project's volumes. Never run against a live stack.
//
// for service in data core benchmark rag; do
//   docker compose exec -T "$service" node - < scripts/ci-mongo-image.cjs || exit 1
// done
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');

const service = require('./package.json').name;
assert.equal(process.env.MONGODB_URI, 'mongodb://mongo:27017/agentx_product');
const database = 'agentx_ci_' + randomUUID().replaceAll('-', '');
const uri = 'mongodb://mongo:27017/' + database;

function checkDriver(load) {
  const version = load('mongodb/package.json').version;
  const [major, minor] = version.split('.').map(Number);
  assert.ok(major > 7 || (major === 7 && minor >= 8), 'MongoDB driver must include the SRV fix');
  console.log(service, process.version, 'mongodb', version, load.resolve('mongodb'));
}

async function checkData() {
  checkDriver(require);
  const client = new (require('mongodb').MongoClient)(uri);
  try {
    await client.connect();
    const db = client.db();
    await require('./utils/indexes').ensureIndexes(db);
    const files = db.collection('nas_files');
    assert.ok((await files.indexes()).some(index => index.name === 'path_unique' && index.unique));
    const { insertedId } = await files.insertOne({ path: '/synthetic' });
    assert.equal((await files.findOne({ _id: insertedId })).path, '/synthetic');
    assert.equal(await files.countDocuments({ path: '/synthetic' }), 1);
    assert.equal((await files.deleteOne({ _id: insertedId })).deletedCount, 1);
  } finally {
    await client.close();
  }
}

async function checkMongoose() {
  const mongoose = require('mongoose');
  const load = createRequire(require.resolve('mongoose'));
  checkDriver(load);
  assert.equal(mongoose.mongo.MongoClient, load('mongodb').MongoClient);
  console.log(service, 'mongoose', mongoose.version);
  const fixtures = {
    'agentx-core': ['ModelPricingConfig', { provider: 'other', modelName: 'synthetic', updatedAt: new Date(0) }],
    'agentx-benchmark': ['BenchmarkConfig', { key: 'synthetic', value: 42 }],
    'agentx-rag': ['IngestJob', { jobId: 'synthetic', status: 'success' }]
  };
  const [name, input] = fixtures[service];
  try {
    await mongoose.connect(uri);
    const Model = require('./models/' + name);
    await Model.init();
    assert.ok((await Model.listIndexes()).some(index => index.name !== '_id_'));
    const { _id } = await Model.create(input);
    const saved = await Model.findById(_id).lean();
    assert.ok(saved);
    if (service === 'agentx-core') assert.ok(saved.updatedAt.getTime() > 0);
    assert.equal(await Model.countDocuments({ _id }).setOptions({ sanitizeFilter: true }), 1);
    assert.equal((await Model.deleteOne({ _id })).deletedCount, 1);
  } finally {
    await mongoose.disconnect();
  }
}

(service === 'agentx-data' ? checkData() : checkMongoose()).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

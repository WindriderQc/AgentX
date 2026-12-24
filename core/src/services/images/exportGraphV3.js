'use strict';
// Builder 3 is frozen. Verify using the saved inputs and its immutable node
// contract. Never read a replacement profile or submit a worker request.
const { isDeepStrictEqual } = require('node:util');
const { object, uuid, digest, sha } = require('./exportGraphV1');
const { creationGraph } = require('./distilledCreation');

function validateGraph(op, referenceCount) {
  const { execution: e, request: r, profile: p } = op;
  try {
    if (referenceCount !== 0 || !uuid(op._id) || !object(e) || e.version !== 1
        || !isDeepStrictEqual(e.builder, { id: 'agentx.local-images.workflows', version: 3 })
        || !object(r) || !object(p) || !p.qualifiedSizes.some(s => s.width === r.width && s.height === r.height)
        || !isDeepStrictEqual(e.parameters, { width: r.width, height: r.height, seed: r.seed, steps: 16 })
        || !object(e.graph) || !digest(e.graphSha256)) throw new Error();
    const bytes = Buffer.from(JSON.stringify(e.graph));
    const expected = creationGraph(p, { prompt: r.prompt, seed: r.seed, width: r.width, height: r.height }, [], op._id);
    if (bytes.length > 65536 || sha(bytes) !== e.graphSha256 || !isDeepStrictEqual(e.graph, expected)) throw new Error();
    return bytes;
  } catch {
    throw Object.assign(new Error('Le graphe de création enregistré est incohérent.'), { statusCode: 503 });
  }
}
module.exports = { validateGraph };

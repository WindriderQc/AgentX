'use strict';
const Images = require('../../../models/ImageOperation');

// Reads only. A queue observer must never initialize the image service, start
// recovery, contact a worker or return the stored request, graph or file path.
function actionIdentity(actionKey) {
  return Images.findOne({ actionKey }).select('requestHash').lean();
}

function dispatchBinding({ operationId, actionKey }) {
  return Images.findOne({ _id: operationId, actionKey }).select('state requestHash workerUrl').lean();
}

function publicArtifact({ _id, artifact, illustration }) {
  if (!artifact) return {};
  const visible = !illustration || illustration.keep?.state === 'completed'
    || (illustration.contentRetained === true && illustration.expiresAt > new Date().toISOString());
  if (!visible) return {};
  const { sha256, mimeType, width, height } = artifact;
  return { artifact: { sha256, mimeType, width, height, url: `/api/images/operations/${_id}/image` } };
}

// Manual dispatch may have lost the acceptance reply. Discover the unique
// action in that case only. A known operation ID always constrains the read.
async function readReceipt(actionKey, operationId) {
  const op = await Images.findOne({ actionKey, ...(operationId && { _id: operationId }) })
    .select('state runtimeRestored artifact.sha256 artifact.mimeType artifact.width artifact.height '
      + 'illustration.keep.state illustration.contentRetained illustration.expiresAt').lean();
  if (!op) return null;
  return { id: op._id, state: op.state, runtimeRestored: op.runtimeRestored, ...publicArtifact(op) };
}

module.exports = { actionIdentity, dispatchBinding, publicArtifact, readReceipt };

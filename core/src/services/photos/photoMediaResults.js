'use strict';
const Results = require('../../../models/PhotoMediaAnalysis');
const resultId = (libraryId, sha) => libraryId + ':' + sha;

// Exclude incomplete receipts from coverage. The browser needs the proposal,
// the aggregate only needs proof, and the planner must see uncertain claims.
async function mediaResults(libraryId, ids, { proofOnly = false, maxTimeMS = 4000, results = Results } = {}) {
  if (!ids.length) return new Map();
  const query = { libraryId, _id:{ $in:ids.map(sha => resultId(libraryId, sha)) } };
  const fields = { sha256:1, state:1 };
  if (proofOnly) {
    query.state = 'completed';
    query['analysis.proposal.description'] = { $type:'string', $ne:'' };
  } else {
    fields['analysis.proposal.description'] = 1;
    fields.analysisId = 1;
  }
  const rows = await results.find(query, fields).maxTimeMS(maxTimeMS).lean();
  return new Map(rows.filter(row => row._id === resultId(libraryId, row.sha256)).map(row => [row.sha256, row]));
}
module.exports = { mediaResults, resultId };

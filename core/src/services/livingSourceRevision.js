'use strict';

const { createHash } = require('node:crypto');
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const revisionPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}$/;

// A reference to a producer projection. The projection stays with its original
// owner. Re-reading with the same scope is sufficient to check derived claims.
function sourceRevision({ audience, input, result, evidence, stable }) {
  const brief = ['secretary', 'comptable'].includes(input.source);
  const scope = { audience, source: input.source, section: input.section || (input.source === 'weather' ? 'current' : null) };
  if (brief) Object.assign(scope, {
    asOf: result.data?.asOf || input.asOf || null, days: Number(input.days || (input.source === 'secretary' ? 2 : 90)),
    limit: input.limit === undefined ? null : Number(input.limit), recordOffset: Number(input.recordOffset || 0)
  });
  const scopeHash = hash(scope);
  let content = result.data;
  // A retrieval of unchanged measurements has the same evidence revision.
  // Keep the transport hash separate: it covers the exact full JSON bytes.
  if (content && input.source === 'weather') {
    const { fetchedAt, ...observation } = content;
    content = observation;
  } else if (brief) {
    content = result.data?.sections;
  }
  const sections = Object.values(result.data?.sections || {});
  const partial = sections.some(section => section?.truncated === true || section?.pagination?.hasMore === true);
  const token = ['unavailable', 'partial'].includes(result.status) || content == null ? null : scopeHash + '.' + hash(stable(content));
  let comparison = 'first_read';
  if (input.previousRevision) {
    if (!token || result.status === 'partial') comparison = 'unverified';
    else if (!input.previousRevision.startsWith(scopeHash + '.')) comparison = 'different_scope';
    else comparison = input.previousRevision === token ? 'unchanged' : 'changed';
  }
  return {
    token, comparison,
    scope: partial || scope.recordOffset > 0 ? 'selected_record_page' : 'selected_projection',
    publishedAt: evidence.forecastIssuedAt || null,
    observedAt: evidence.observedAt || null
  };
}

module.exports = { sourceRevision, revisionPattern };

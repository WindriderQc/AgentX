// Applies a list of { op, path, value } operations to a JSON document.
function applyPatch(document, operations) {
  for (const { op, path, value } of operations) {
    const keys = path.split('/').slice(1);
    const last = keys.pop();
    const parent = keys.reduce((node, key) => node[key], document);
    if (op === 'remove') delete parent[last];
    else parent[last] = value;
  }
  return document;
}

module.exports = applyPatch;

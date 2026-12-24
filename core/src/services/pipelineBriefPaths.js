'use strict';

// Generate from the public build context and retain names only. No arbitrary
// path supplied by a caller is ever resolved or read.
const fs = require('node:fs');
const path = require('node:path');
const files = path.resolve(__dirname, '../../product-config/pipeline-paths.json');
function catalog(root) {
  const { PROFILES } = require('./pipelineCodingReadiness');
  const result = [];
  function visit(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = dir + '/' + item.name;
      if (item.isDirectory() && !item.name.startsWith('.') && !['node_modules', 'coverage', '__pycache__'].includes(item.name))
        visit(name);
      else if (item.isFile() && /\.(?:py|c?js|ejs|css)$/.test(name)) {
        const match = Object.entries(PROFILES).find(([, covered]) => covered(name));
        if (match) result.push({ path: name, profile: match[0] });
      }
    }
  }
  for (const dir of ['integrations/coding', 'core/src', 'core/public', 'core/views', 'core/tests',
    'benchmark/src/services/benchmark', 'benchmark/tests/unit/benchmark']) {
    if (fs.existsSync(path.join(root, dir))) visit(dir);
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
let installed;
function search(query) {
  installed ||= fs.existsSync(files) ? JSON.parse(fs.readFileSync(files, 'utf8')) : catalog(path.resolve(__dirname, '../../..'));
  const normalize = text => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  const term = normalize(query.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  if (!term) throw Object.assign(new Error('Search by one technical file name or keyword.'), { code: 'BRIEF_SEARCH_REQUIRED' });
  const matches = installed.filter(row => normalize(row.path).includes(term));
  return { total: matches.length, paths: matches.slice(0, 30), revision: process.env.AGENTX_BUILD_REVISION || null,
    note: 'Installed verification coverage only. Confirm names against the target revision before authorizing changes.' };
}
if (require.main === module) {
  const result = catalog(process.argv[2]);
  if (!result.length) throw new Error('No verified paths in build context');
  fs.writeFileSync(files, JSON.stringify(result));
}
module.exports = { catalog, search };

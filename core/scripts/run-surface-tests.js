'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const components = ['surfaces/household', 'surfaces/data-toolbox', 'surfaces/diskx', 'surfaces/graphysx', 'integrations/runtime-bridges'];
const isTestFile = name => /\.test\.[cm]?js$/.test(name);

function testFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? testFiles(filename) : isTestFile(entry.name) ? [filename] : [];
  }).sort();
}

if (require.main === module) {
  for (const component of components) {
    const cwd = path.join(__dirname, '..', component);
    // Node's default discovery also executes support servers in test/ directories.
    const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...process.argv.slice(2), ...testFiles(path.join(cwd, 'test'))], {
      cwd,
      stdio: 'inherit'
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
}

// scripts/test-file-coverage.cjs reads these to know which test files CI runs.
module.exports = { components, isTestFile };

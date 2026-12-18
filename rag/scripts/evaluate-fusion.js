#!/usr/bin/env node
'use strict';

const { runControl } = require('../src/evaluation/fusionReplay');
const { resultText } = require('../../shared/experimentResult');

const [flag = '--text', ...extra] = process.argv.slice(2);
if (extra.length || !['--text', '--json'].includes(flag)) {
  console.error('Usage: node rag/scripts/evaluate-fusion.js [--text|--json]');
  process.exitCode = 2;
} else {
  const report = runControl();
  console.log(flag === '--json' ? JSON.stringify(report) : resultText(report));
}

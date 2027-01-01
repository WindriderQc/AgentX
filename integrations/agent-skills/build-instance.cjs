'use strict';
// Rebuild using Core's production assembler from a clean product checkout.
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { buildOperatorSkill, archive } = require('../../core/src/services/operatorSkill');

async function main([instanceRoot, output]) {
  if (!instanceRoot || !output) throw Error('Expected instance root and new zip path');
  const cwd = path.join(__dirname, '../..');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--', 'skills/agentx', 'core/src/services/operatorSkill.js')) {
    throw Error('Product skill or builder has local changes');
  }
  const skill = await buildOperatorSkill({
    revision: git('rev-parse', 'HEAD'), instanceRoot: path.resolve(instanceRoot),
    productDirs: [path.join(cwd, 'skills/agentx')]
  });
  if (!skill?.instanceSheet) throw Error('Missing instance sheet');
  writeFileSync(output, archive(skill), { flag: 'wx', mode: 0o600 });
}
main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });

#!/usr/bin/env node
'use strict';

// Which tracked test files does CI run? This reads the launchers themselves:
// the commands of .github/workflows/ci.yml, the npm scripts they call, the
// Jest configurations, core/scripts/run-surface-tests.js and
// scripts/test-native-tools.cjs. A test file no launcher reaches is reported.
//
//   node scripts/test-file-coverage.cjs          list the files CI does not run
//
// scripts/test-file-coverage.test.cjs fails on such a file, so a new test is
// either wired into a launcher or listed in NOT_RUN_IN_CI with its reason.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const WORKFLOW = '.github/workflows/ci.yml';

// Test files by name: *.test.* and *.spec.* scripts, test_*.py and *_test.py.
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]*\.py|_test\.py)$/;
const NODE_TEST_FILE = /\.test\.[cm]?js$/;
const JEST_DEFAULT_MATCH = ['**/__tests__/**/*.[jt]s?(x)', '**/?(*.)+(spec|test).[jt]s?(x)'];

// Tracked test files CI does not run, each with the reason it stays out.
const NOT_RUN_IN_CI = {
  'integrations/hermes/dashboard-voice/host/slot-context.test.tsx':
    'A Vitest file for the Hermes dashboard. prepare_host.py copies it into that checkout, where ./slots exists; it cannot run from this repository.'
};

const posix = path.posix;
const join = (...parts) => posix.normalize(posix.join(...parts)).replace(/^\.\//, '');
const under = (file, directory) => directory === '.' || file.startsWith(`${directory}/`);
// A pattern without wildcards names one file; the text before its first
// wildcard rules most files out before the glob is evaluated.
function glob(file, pattern) {
  const wildcard = pattern.search(/[*?[{(]/);
  if (wildcard < 0) return file === pattern;
  return file.startsWith(pattern.slice(0, wildcard)) && posix.matchesGlob(file, pattern);
}
const fnmatch = (name, pattern) => posix.matchesGlob(name, pattern);

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
}

function words(command) {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(word => word.replace(/^(["'])(.*)\1$/, '$2'));
}

// The `run:` commands of a workflow, each with its working directory. A step
// whose directory is `${{ matrix.service }}` yields one command per service.
function workflowCommands(text) {
  const commands = [];
  let services = [];
  let step = null;
  const flush = () => {
    if (!step) return;
    const directories = step.directory.includes('matrix.service') ? services : [step.directory];
    // A `${{ ... }}` expression is one word of its command.
    for (const cwd of directories) {
      for (const command of step.run) commands.push({ cwd, command: command.replace(/\$\{\{.*?\}\}/g, expression => expression.replace(/\s+/g, '')) });
    }
    step = null;
  };
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    // A key at the second level opens a job: its matrix starts empty.
    if (/^ {2}[\w-]+:\s*$/.test(line)) { flush(); services = []; continue; }
    const matrix = line.match(/^\s+service:\s*\[([^\]]*)\]/);
    if (matrix) { services = matrix[1].split(',').map(name => name.trim()).filter(Boolean); continue; }
    const start = line.match(/^(\s+)- (.*)$/);
    if (start && start[1].length === 6) { flush(); step = { run: [], directory: '.' }; }
    if (!step) continue;
    const key = (start ? start[2] : line.trim()).match(/^(run|working-directory):\s*(.*)$/);
    if (!key) continue;
    if (key[1] === 'working-directory') { step.directory = key[2].trim(); continue; }
    if (key[2].trim() !== '|') { step.run.push(key[2].trim()); continue; }
    const indent = lines[index + 1] ? lines[index + 1].search(/\S/) : -1;
    while (index + 1 < lines.length && (lines[index + 1].trim() === '' || lines[index + 1].search(/\S/) >= indent)) {
      index += 1;
      if (lines[index].trim()) step.run.push(lines[index].trim());
    }
  }
  flush();
  return commands;
}

function jestConfiguration(cwd, configFile) {
  const file = path.join(root, cwd, configFile || 'jest.config.js');
  if (fs.existsSync(file)) return require(file);
  return JSON.parse(fs.readFileSync(path.join(root, cwd, 'package.json'), 'utf8')).jest || {};
}

// Jest matches its patterns against the whole path, so a repository-relative
// path gives the same answer as the absolute one.
function jestFiles(cwd, args, files) {
  const configAt = args.indexOf('--config');
  const config = jestConfiguration(cwd, configAt >= 0 ? args[configAt + 1] : null);
  const match = config.testMatch || JEST_DEFAULT_MATCH;
  const ignored = (config.testPathIgnorePatterns || ['/node_modules/']).map(pattern => new RegExp(pattern));
  const filters = args.filter((arg, index) => !arg.startsWith('-') && args[index - 1] !== '--config');
  return files.filter(file => under(file, cwd)
    && match.some(pattern => glob(file, pattern))
    && !ignored.some(pattern => pattern.test(`/${file}`))
    && (!filters.length || filters.some(filter => file.includes(filter))));
}

// `node --test` with paths or globs; without any, Node looks for test files
// by name below the working directory.
function nodeTestFiles(cwd, args, files) {
  const patterns = args.filter(arg => !arg.startsWith('-'));
  if (!patterns.length) return files.filter(file => under(file, cwd) && NODE_TEST_FILE.test(file));
  const wanted = patterns.map(pattern => join(cwd, pattern));
  return files.filter(file => wanted.some(pattern => glob(file, pattern)));
}

// unittest discovery loads a file whose name is a module name and enters a
// sub-directory only when it is a package with such a name.
const MODULE_NAME = /^[_a-z]\w*$/i;
function unittestDiscoverFiles(cwd, args, files, tracked) {
  const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const start = join(cwd, option('-s') || option('--start-directory') || '.');
  const pattern = option('-p') || option('--pattern') || 'test*.py';
  return files.filter(file => {
    const name = posix.basename(file);
    if (!under(file, start) || !fnmatch(name, pattern) || !MODULE_NAME.test(name.replace(/\.py$/, ''))) return false;
    for (let directory = posix.dirname(file); directory !== start; directory = posix.dirname(directory)) {
      if (!tracked.has(`${directory}/__init__.py`) || !MODULE_NAME.test(posix.basename(directory))) return false;
    }
    return true;
  });
}

// pytest reads `testpaths` from pytest.ini and collects test_*.py and
// *_test.py below them, packages or not.
function pytestFiles(cwd, files) {
  const ini = path.join(root, cwd, 'pytest.ini');
  const configured = fs.existsSync(ini) ? (fs.readFileSync(ini, 'utf8').match(/^testpaths\s*=\s*(.+)$/m) || [])[1] : null;
  const roots = (configured ? configured.trim().split(/\s+/) : ['.']).map(entry => join(cwd, entry));
  return files.filter(file => /(?:^|\/)test_[^/]*\.py$|_test\.py$/.test(file) && roots.some(entry => under(file, entry)));
}

function nativeToolCommands(skipCodingPython) {
  return require('./test-native-tools.cjs').testCommands('linux', { skipCodingPython })
    .map(([command, args]) => [command === process.execPath ? 'node' : 'python3', ...args]);
}

function surfaceFiles(files) {
  const { components, isTestFile } = require('../core/scripts/run-surface-tests.js');
  return files.filter(file => components.some(component => under(file, `core/${component}/test`)) && isTestFile(posix.basename(file)));
}

// The test files one command runs. Commands that run no test files yield none.
function commandFiles(command, cwd, context) {
  const { files, tracked } = context;
  const covered = [];
  for (const part of Array.isArray(command) ? [command] : command.split(/\s*&&\s*/).map(words)) {
    // `$(ls <glob> | ...)` names the files of that glob.
    const listed = part.join(' ').match(/\$\(ls (\S+)/);
    // Leading NAME=value assignments are scoped to this command. Carry the
    // CI native-tools opt-out into nested npm scripts, just like the shell.
    const start = part.findIndex(word => !/^\w+=/.test(word));
    if (start < 0) continue;
    const codingFlag = part.slice(0, start).findLast(word => word.startsWith('AGENTX_CI_SKIP_CODING_PYTHON='));
    const skipCodingPython = codingFlag === undefined ? context.skipCodingPython === true : codingFlag === 'AGENTX_CI_SKIP_CODING_PYTHON=1';
    const [program, ...args] = part.slice(start);
    if (!program) continue;
    const name = posix.basename(program.replace(/\\/g, '/'));
    if (name === 'npm') {
      const own = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
      const extra = args.slice(own.length + 1);
      const prefixAt = own.indexOf('--prefix');
      const directory = prefixAt >= 0 ? join(cwd, own[prefixAt + 1]) : cwd;
      const named = own.filter((arg, index) => !arg.startsWith('-') && (prefixAt < 0 || index !== prefixAt + 1));
      const script = named[0] === 'run' ? named[1] : named[0];
      const key = `${directory}:${script}:${skipCodingPython}`;
      const manifest = path.join(root, directory, 'package.json');
      if (context.visited.has(key) || !fs.existsSync(manifest)) continue;
      context.visited.add(key);
      const body = (JSON.parse(fs.readFileSync(manifest, 'utf8')).scripts || {})[script];
      if (body) covered.push(...commandFiles(`${body} ${extra.join(' ')}`.trim(), directory, { ...context, skipCodingPython }));
    } else if (name === 'jest' || (name === 'node' && /^scripts\/run-(?:jest|tests)\.js$/.test(args[0] || ''))) {
      covered.push(...jestFiles(cwd, name === 'jest' ? args : args.slice(1), files));
    } else if (name === 'node' && args.includes('--test')) {
      covered.push(...nodeTestFiles(cwd, args, files));
    } else if (name === 'node' && args[0] === 'scripts/run-surface-tests.js') {
      covered.push(...surfaceFiles(files));
    } else if (name === 'node' && args[0] === 'scripts/test-native-tools.cjs') {
      for (const native of nativeToolCommands(skipCodingPython)) covered.push(...commandFiles(native, cwd, { ...context, skipCodingPython }));
    } else if (/^python[\d.]*$/.test(name) && args[0] === '-m' && args[1] === 'unittest') {
      if (args[2] === 'discover') covered.push(...unittestDiscoverFiles(cwd, args.slice(3), files, tracked));
      else if (listed) covered.push(...files.filter(file => glob(file, join(cwd, listed[1]))));
    } else if (name === 'pytest' || (/^python[\d.]*$/.test(name) && args[0] === '-m' && args[1] === 'pytest')) {
      covered.push(...pytestFiles(cwd, files));
    }
  }
  return covered;
}

// { commands, testFiles, covered: Map(file -> first command that runs it), uncovered }
function coverage({ tracked = trackedFiles(), workflow = fs.readFileSync(path.join(root, WORKFLOW), 'utf8') } = {}) {
  const testFiles = tracked.filter(file => TEST_FILE.test(file));
  const context = { files: testFiles, tracked: new Set(tracked), visited: new Set() };
  const covered = new Map();
  const commands = workflowCommands(workflow);
  for (const { cwd, command } of commands) {
    for (const file of commandFiles(command, cwd, context)) {
      if (!covered.has(file)) covered.set(file, `${cwd === '.' ? '' : `${cwd}: `}${command}`);
    }
  }
  return { commands, testFiles, covered, uncovered: testFiles.filter(file => !covered.has(file)) };
}

if (require.main === module) {
  const { testFiles, uncovered } = coverage();
  const unexplained = uncovered.filter(file => !NOT_RUN_IN_CI[file]);
  console.log(`${testFiles.length} tracked test files; ${uncovered.length} not run by CI, ${unexplained.length} without a recorded reason.`);
  for (const file of uncovered) console.log(`${NOT_RUN_IN_CI[file] ? 'recorded  ' : 'UNLISTED  '}${file}`);
  if (unexplained.length) process.exitCode = 1;
}

module.exports = { coverage, trackedFiles, workflowCommands, commandFiles, NOT_RUN_IN_CI, TEST_FILE };

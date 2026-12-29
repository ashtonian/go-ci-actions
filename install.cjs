#!/usr/bin/env node
'use strict';
// Places this repository at one commit in a directory named by that commit,
// for a caller that runs its tools outside an action step (docs/local-tools.md):
//
//   node install.cjs <commit>
//   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/<commit>/install.cjs | node - <commit>
//
// The directory is printed on standard output; everything else goes to
// standard error.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const COMMIT = /^[0-9a-f]{40}$/;
const DEFAULT_REPOSITORY = 'https://github.com/ashtonian/go-ci-actions';
const DEFAULT_KEEP = 5;
// An install used this recently may have a tool running from it, so pruning
// leaves it whatever the count.
const IN_USE_MS = 24 * 60 * 60 * 1000;
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
// A directory being built, and one being removed: neither is an install.
const BUILDING = '.building-';
const REMOVING = '.removing-';
// git reads these in place of the directory it runs in (git rev-parse
// --local-env-vars); a caller inside a hook has them set for its own
// repository.
const GIT_LOCATION = ['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE'];

// settings reads where installs live, where they come from and how many stay.
function settings(env) {
  const cache = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const home = path.resolve(env.GO_CI_ACTIONS_HOME || path.join(cache, 'go-ci-actions'));
  const repository = env.GO_CI_ACTIONS_REPOSITORY || DEFAULT_REPOSITORY;
  if (repository.startsWith('-')) throw new Error('GO_CI_ACTIONS_REPOSITORY must be a URL or a path, not ' + repository);
  const keep = env.GO_CI_ACTIONS_KEEP === undefined || env.GO_CI_ACTIONS_KEEP === '' ? String(DEFAULT_KEEP) : env.GO_CI_ACTIONS_KEEP;
  if (!/^[1-9][0-9]*$/.test(keep)) throw new Error('GO_CI_ACTIONS_KEEP must be a positive whole number, not ' + keep);
  return {home, repository, keep: Number(keep)};
}

function run(command, args, cwd, env) {
  const title = command + ' ' + args[0];
  // The command's output joins this one's diagnostics: standard output holds the directory alone.
  const result = spawnSync(command, args, {cwd, env, stdio: ['ignore', 2, 2], timeout: STEP_TIMEOUT_MS});
  if (result.error) throw new Error(title + ' in ' + cwd + ': ' + result.error.message);
  if (result.status !== 0) throw new Error(title + ' in ' + cwd + ' exited ' + (result.status ?? result.signal));
}

function capture(command, args, cwd, env) {
  const result = spawnSync(command, args, {cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 2], timeout: STEP_TIMEOUT_MS});
  if (result.error) throw new Error(command + ' ' + args[0] + ' in ' + cwd + ': ' + result.error.message);
  if (result.status !== 0) throw new Error(command + ' ' + args[0] + ' in ' + cwd + ' exited ' + (result.status ?? result.signal));
  return result.stdout.trim();
}

function remove(directory) {
  fs.rmSync(directory, {recursive: true, force: true, maxRetries: 3});
}

// lockfileDirectories names the top-level directories of a checkout whose
// tools run from their own package-lock.json.
function lockfileDirectories(checkout) {
  const names = [];
  for (const entry of fs.readdirSync(checkout, {withFileTypes: true})) {
    if (entry.isDirectory() && fs.existsSync(path.join(checkout, entry.name, 'package-lock.json'))) names.push(entry.name);
  }
  return names.sort();
}

// build fetches the commit into a new directory beside the installs and
// installs its tools' dependencies there, so the install appears under its
// commit's name complete or not at all.
function build(commit, {home, repository}, env) {
  const directory = fs.mkdtempSync(path.join(home, BUILDING));
  try {
    const gitEnv = {...env};
    for (const name of GIT_LOCATION) delete gitEnv[name];
    run('git', ['init', '--quiet'], directory, gitEnv);
    run('git', ['fetch', '--quiet', '--depth', '1', repository, commit], directory, gitEnv);
    run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], directory, gitEnv);
    const head = capture('git', ['rev-parse', 'HEAD'], directory, gitEnv);
    if (head !== commit) throw new Error(repository + ' answered ' + commit + ' with ' + head);
    remove(path.join(directory, '.git'));
    for (const name of lockfileDirectories(directory)) {
      run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], path.join(directory, name), env);
    }
    return directory;
  } catch (error) {
    remove(directory);
    throw error;
  }
}

// place gives a built directory its commit's name. Whichever of two installs
// of one commit renames first wins; the other's copy is dropped.
function place(built, target) {
  try {
    fs.renameSync(built, target);
  } catch (error) {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
    remove(built);
  }
}

function modified(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

// discard takes an install out from under its name in one step, then deletes
// it, so no caller finds half an install under a commit's name. False when
// another process took it first.
function discard(home, name) {
  const aside = fs.mkdtempSync(path.join(home, REMOVING));
  let taken = true;
  try {
    fs.renameSync(path.join(home, name), path.join(aside, name));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    taken = false;
  } finally {
    remove(aside);
  }
  return taken;
}

// prune keeps the installs used most recently, `keep` of them, and every
// install or unfinished directory touched within IN_USE_MS; it removes the
// rest and returns their names.
function prune(home, {keep, now}) {
  const installs = [], removed = [];
  for (const name of fs.readdirSync(home)) {
    const at = modified(path.join(home, name));
    if (at === undefined) continue;
    if (COMMIT.test(name)) installs.push({name, at});
    else if ((name.startsWith(BUILDING) || name.startsWith(REMOVING)) && now - at > IN_USE_MS) {
      remove(path.join(home, name));
      removed.push(name);
    }
  }
  installs.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  for (const {name, at} of installs.slice(keep)) {
    if (now - at <= IN_USE_MS) continue;
    const taken = discard(home, name);
    if (taken) removed.push(name);
  }
  return removed;
}

// install returns the directory holding this repository at the commit,
// building it when it is not there, records the use and prunes the others.
function install(commit, env, {now = Date.now(), log = message => process.stderr.write(message + '\n')} = {}) {
  if (!COMMIT.test(commit || '')) throw new Error('usage: install.cjs <commit>, a full 40-character commit SHA');
  const options = settings(env);
  fs.mkdirSync(options.home, {recursive: true});
  const target = path.join(options.home, commit);
  if (!fs.existsSync(target)) {
    log('go-ci-actions: installing ' + commit + ' from ' + options.repository + ' in ' + options.home);
    place(build(commit, options, env), target);
  }
  // The directory's time is its last use, which pruning orders by.
  const used = new Date(now);
  fs.utimesSync(target, used, used);
  for (const name of prune(options.home, {keep: options.keep, now})) log('go-ci-actions: removed ' + name);
  return target;
}

// Read from standard input, as the curl form runs it, the script has no main module.
if (require.main === module || require.main === undefined) {
  try {
    process.stdout.write(install(process.argv[2], process.env) + '\n');
  } catch (error) {
    process.stderr.write('go-ci-actions: ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = {IN_USE_MS, install, prune, settings};

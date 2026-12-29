'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {execFileSync, spawnSync} = require('node:child_process');
const {IN_USE_MS, install, prune, settings} = require('../install.cjs');

const INSTALLER = path.join(__dirname, '..', 'install.cjs');
const NOW = Date.parse('2030-01-02T03:04:05Z');
const DAY = 24 * 60 * 60 * 1000;

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com',
    '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

// A repository laid out as this one is where the installer looks: two tool
// directories with a lockfile each, a manifest without one at the root and
// in a third directory, and files beside them. Returns its two commits.
function origin(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'go-ci-install-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repository = path.join(root, 'origin');
  const manifest = {name: 'fixture', version: '1.0.0', private: true};
  for (const name of ['release-please', 'expressions']) {
    fs.mkdirSync(path.join(repository, name), {recursive: true});
    fs.writeFileSync(path.join(repository, name, 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(repository, name, 'package-lock.json'), JSON.stringify({
      name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {'': manifest},
    }));
  }
  fs.mkdirSync(path.join(repository, 'unlocked'));
  fs.writeFileSync(path.join(repository, 'unlocked', 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(repository, 'lib'));
  fs.writeFileSync(path.join(repository, 'lib', 'tool.txt'), 'first\n');
  git(repository, 'init', '-q', '-b', 'main');
  git(repository, 'add', '-A');
  git(repository, 'commit', '-q', '-m', 'first');
  const first = git(repository, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repository, 'lib', 'tool.txt'), 'second\n');
  git(repository, 'commit', '-q', '-am', 'second');
  const second = git(repository, 'rev-parse', 'HEAD');
  const home = path.join(root, 'home');
  return {root, repository, home, first, second, env: {...process.env, GO_CI_ACTIONS_HOME: home, GO_CI_ACTIONS_REPOSITORY: repository}};
}

const quiet = {log: () => {}};

function entries(home) {
  return fs.readdirSync(home).sort();
}

// An install directory of the given age, as prune sees one.
function aged(home, name, age) {
  const directory = path.join(home, name);
  fs.mkdirSync(directory, {recursive: true});
  fs.writeFileSync(path.join(directory, 'file'), name);
  const at = new Date(NOW - age);
  fs.utimesSync(directory, at, at);
  return directory;
}

const sha = digit => String(digit).repeat(40);

test('a commit is installed whole under its own name', t => {
  const fixture = origin(t);
  const directory = install(fixture.first, fixture.env, {...quiet, now: NOW});
  assert.equal(directory, path.join(fixture.home, fixture.first));
  assert.equal(fs.readFileSync(path.join(directory, 'lib', 'tool.txt'), 'utf8'), 'first\n');
  assert.equal(fs.existsSync(path.join(directory, '.git')), false);
  assert.deepEqual(entries(fixture.home), [fixture.first]);
  assert.equal(fs.statSync(directory).mtimeMs, NOW);
});

test('each directory with a lockfile has its dependencies installed before the install has its name', t => {
  const fixture = origin(t);
  const bin = path.join(fixture.root, 'bin');
  const record = path.join(fixture.root, 'npm-ran');
  fs.mkdirSync(bin);
  // One line a run: where npm ran, its arguments, and what the installs' directory held then.
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "$(pwd -P)|$*|$(ls -A '${fixture.home}' | tr '\\n' ' ')" >> '${record}'\n`, {mode: 0o755});
  const env = {...fixture.env, PATH: bin + path.delimiter + process.env.PATH};
  install(fixture.first, env, {...quiet, now: NOW});
  const runs = fs.readFileSync(record, 'utf8').trim().split('\n').map(line => line.split('|').map(field => field.trim()));
  const building = runs[0][2];
  assert.match(building, /^\.building-[^ ]+$/, 'the install has no name yet');
  const built = path.join(fs.realpathSync(fixture.home), building);
  assert.deepEqual(runs, ['expressions', 'release-please'].map(name =>
    [path.join(built, name), 'ci --ignore-scripts --no-audit --no-fund', building]));
});

test('an installed commit is not fetched again, and its use is recorded', t => {
  const fixture = origin(t);
  const directory = install(fixture.first, fixture.env, {...quiet, now: NOW});
  fs.writeFileSync(path.join(directory, 'lib', 'tool.txt'), 'as installed\n');
  const offline = {...fixture.env, GO_CI_ACTIONS_REPOSITORY: path.join(fixture.root, 'gone')};
  assert.equal(install(fixture.first, offline, {...quiet, now: NOW + DAY}), directory);
  assert.equal(fs.readFileSync(path.join(directory, 'lib', 'tool.txt'), 'utf8'), 'as installed\n');
  assert.equal(fs.statSync(directory).mtimeMs, NOW + DAY);
});

test('each commit has its own directory', t => {
  const fixture = origin(t);
  const first = install(fixture.first, fixture.env, {...quiet, now: NOW});
  const second = install(fixture.second, fixture.env, {...quiet, now: NOW});
  assert.equal(fs.readFileSync(path.join(first, 'lib', 'tool.txt'), 'utf8'), 'first\n');
  assert.equal(fs.readFileSync(path.join(second, 'lib', 'tool.txt'), 'utf8'), 'second\n');
});

test('a commit that cannot be fetched leaves nothing behind', t => {
  const fixture = origin(t);
  assert.throws(() => install(sha('a'), fixture.env, {...quiet, now: NOW}), /git fetch in .* exited/);
  assert.deepEqual(entries(fixture.home), []);
});

test('an install that loses the race to its name keeps the winner', t => {
  const fixture = origin(t);
  // The other install finishes while this one builds: npm, the last build step, is where it lands.
  const bin = path.join(fixture.root, 'bin');
  fs.mkdirSync(bin);
  const winner = path.join(fixture.home, fixture.first);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nmkdir -p '${winner}' && echo winner > '${winner}/won'\n`, {mode: 0o755});
  const env = {...fixture.env, PATH: bin + path.delimiter + process.env.PATH};
  assert.equal(install(fixture.first, env, {...quiet, now: NOW}), winner);
  assert.deepEqual(entries(fixture.home), [fixture.first]);
  assert.deepEqual(entries(winner), ['won']);
});

test('pruning keeps the installs used last and any used within a day', t => {
  const fixture = origin(t);
  fs.mkdirSync(fixture.home, {recursive: true});
  aged(fixture.home, sha(1), 0);
  aged(fixture.home, sha(2), 2 * DAY);
  aged(fixture.home, sha(3), 3 * DAY);
  aged(fixture.home, sha(4), 4 * DAY);
  // Beyond the count, but used within the day: a tool may be running from it.
  assert.deepEqual(prune(fixture.home, {keep: 1, now: NOW + IN_USE_MS}), [sha(2), sha(3), sha(4)]);
  assert.deepEqual(entries(fixture.home), [sha(1)]);
  aged(fixture.home, sha(5), 2 * DAY);
  aged(fixture.home, sha(6), 3 * DAY);
  assert.deepEqual(prune(fixture.home, {keep: 2, now: NOW}), [sha(6)]);
  assert.deepEqual(entries(fixture.home), [sha(1), sha(5)]);
  aged(fixture.home, sha(7), IN_USE_MS);
  aged(fixture.home, sha(8), IN_USE_MS - 1000);
  assert.deepEqual(prune(fixture.home, {keep: 1, now: NOW}), [sha(5)]);
  assert.deepEqual(entries(fixture.home), [sha(1), sha(7), sha(8)]);
});

test('pruning removes an unfinished directory a day old and nothing it does not own', t => {
  const fixture = origin(t);
  fs.mkdirSync(fixture.home, {recursive: true});
  aged(fixture.home, '.building-old', 2 * DAY);
  aged(fixture.home, '.removing-old', 2 * DAY);
  aged(fixture.home, '.building-new', 60 * 1000);
  aged(fixture.home, 'release-please', 30 * DAY);
  aged(fixture.home, sha('a').slice(1), 30 * DAY);
  assert.deepEqual(prune(fixture.home, {keep: 1, now: NOW}).sort(), ['.building-old', '.removing-old']);
  assert.deepEqual(entries(fixture.home), ['.building-new', sha('a').slice(1), 'release-please']);
});

test('installing prunes the other installs', t => {
  const fixture = origin(t);
  fs.mkdirSync(fixture.home, {recursive: true});
  aged(fixture.home, sha(1), 2 * DAY);
  aged(fixture.home, sha(2), 3 * DAY);
  const logged = [];
  const env = {...fixture.env, GO_CI_ACTIONS_KEEP: '2'};
  install(fixture.first, env, {now: NOW, log: message => logged.push(message)});
  assert.deepEqual(entries(fixture.home), [sha(1), fixture.first].sort());
  assert.deepEqual(logged.filter(message => message.includes('removed')), ['go-ci-actions: removed ' + sha(2)]);
});

test('settings come from the environment, with defaults', () => {
  assert.deepEqual(settings({XDG_CACHE_HOME: '/cache'}),
    {home: '/cache/go-ci-actions', repository: 'https://github.com/ashtonian/go-ci-actions', keep: 5});
  assert.deepEqual(settings({}).home, path.join(os.homedir(), '.cache', 'go-ci-actions'));
  assert.deepEqual(settings({GO_CI_ACTIONS_HOME: '/installs', GO_CI_ACTIONS_REPOSITORY: '/mirror', GO_CI_ACTIONS_KEEP: '2'}),
    {home: '/installs', repository: '/mirror', keep: 2});
  for (const keep of ['0', '-1', '1.5', 'many']) assert.throws(() => settings({GO_CI_ACTIONS_KEEP: keep}), /GO_CI_ACTIONS_KEEP/);
  assert.throws(() => settings({GO_CI_ACTIONS_REPOSITORY: '--upload-pack=x'}), /GO_CI_ACTIONS_REPOSITORY/);
});

test('anything but a full commit SHA is refused before anything is written', t => {
  const fixture = origin(t);
  for (const commit of [undefined, '', 'main', 'v1.0.0', fixture.first.slice(0, 12), fixture.first.toUpperCase(), fixture.first + '0']) {
    assert.throws(() => install(commit, fixture.env, quiet), /usage: install\.cjs <commit>/);
  }
  assert.equal(fs.existsSync(fixture.home), false);
});

test('git variables naming the caller\'s repository do not redirect the install', t => {
  const fixture = origin(t);
  const caller = path.join(fixture.root, 'caller');
  fs.mkdirSync(caller);
  git(caller, 'init', '-q', '-b', 'main');
  const env = {...fixture.env, GIT_DIR: path.join(caller, '.git'), GIT_WORK_TREE: caller, GIT_INDEX_FILE: path.join(caller, '.git', 'index')};
  const directory = install(fixture.first, env, {...quiet, now: NOW});
  assert.equal(fs.readFileSync(path.join(directory, 'lib', 'tool.txt'), 'utf8'), 'first\n');
  assert.deepEqual(entries(caller), ['.git']);
  assert.equal(fs.existsSync(path.join(caller, '.git', 'FETCH_HEAD')), false);
});

// Both ways a caller runs it: the file, and the same text on standard input.
for (const [form, args, input] of [['as a file', [INSTALLER], undefined], ['from standard input', ['-'], fs.readFileSync(INSTALLER)]]) {
  test('run ' + form + ', it prints the directory alone and fails with a reason', t => {
    const fixture = origin(t);
    const ran = spawnSync(process.execPath, [...args, fixture.first], {env: fixture.env, input, encoding: 'utf8'});
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, path.join(fixture.home, fixture.first) + '\n');
    assert.match(ran.stderr, /go-ci-actions: installing /);
    const refused = spawnSync(process.execPath, [...args, 'main'], {env: fixture.env, input, encoding: 'utf8'});
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /^go-ci-actions: usage: install\.cjs <commit>/);
  });
}

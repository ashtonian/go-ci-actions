import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setLogger } from 'release-please';
import { mergeUpdates } from 'release-please/build/src/updaters/composite.js';
import { Version } from 'release-please/build/src/version.js';
import { treeGitHub } from './config-check.mjs';
import { readHistory } from './first-parent.mjs';
import { parseGoMod, parseGoWork } from './gomod.mjs';
import { runnerManifest } from './manifest.mjs';
import { ROOT_GROUP_CONFIG_FILE, ROOT_GROUP_MANIFEST_FILE, ROOT_GROUP_MODULES, rootGroupFiles } from './root-group-fixture.mjs';
import { WORKSPACE_FILES, workspaceFile as tree } from './workspace-fixture.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };
setLogger(quiet);

const released = JSON.parse(tree('.release-please-manifest.json'));

const RELEASE_PR = { headBranchName: 'release-please--branches--main', baseBranchName: 'main', number: 1, title: 'chore: release main', body: '', labels: ['autorelease: tagged'], files: [] };

// release-please's GitHub over the workspace fixture as main (treeGitHub):
// each configured path but those of unreleased released at its manifest
// version, and commits (newest first) since. updatePullRequest records the
// pull requests it would update.
function repository(manifest, commits, unreleased) {
  const updated = [];
  const github = treeGitHub(tree, { tracked: WORKSPACE_FILES, released, unreleased, commits, strategies: () => manifest().getStrategiesByPath() });
  Object.assign(github, {
    updated,
    async updatePullRequest(number, releasePullRequest) {
      updated.push({ number, title: releasePullRequest.title.toString() });
      return { ...RELEASE_PR, number };
    },
  });
  return github;
}

const NO_HISTORY = { mergeOf: new Map(), messageOf: new Map(), branchCommits: new Map() };

async function load(commits = [], unreleased = []) {
  let loaded;
  const github = repository(() => loaded, commits, unreleased);
  const warned = [];
  loaded = await runnerManifest(github, 'main', {
    configFile: 'release-please-config.json',
    manifestFile: '.release-please-manifest.json',
    history: NO_HISTORY,
    warn: type => warned.push(type),
  });
  return { manifest: loaded, github, warned };
}

// A quarry feature on the workspace, run through release-please's own
// Manifest with the runner's plugins: the linked group releases at quarry's
// next minor version in one release PR, whose go.mod files pin quarry, its
// Go client and the pgx transport at it, and whose go.work replaces each of
// those at it with the workspace's copy, so the go command checks no go.mod
// of theirs and go.work.sum gains no line. A module the manifest lists that
// has no release yet releases with the group: release-please takes its
// manifest version for its latest release, and the group's next version for
// its first tag. That holds for a module joining a released group and for
// the group's first release, when no module of it has a tag.
const GROUP = ['quarry', 'quarry/client', 'quarry/client/quarryclient', 'quarry/internal/pgxconn', 'quarry/quarrycrdb', 'quarry/quarrypgx', 'quarry/quarrysql'];
const firstReleases = [
  { name: 'every module released before', unreleased: [] },
  { name: 'quarry/quarrycrdb joining the group', unreleased: ['quarry/quarrycrdb'] },
  { name: 'the group released for the first time', unreleased: GROUP },
];
for (const { name, unreleased } of firstReleases) {
  test(`the runner builds one release PR that moves the group's pins and leaves go.work.sum alone, ${name}`, async () => {
    await releasesTheGroup(unreleased);
  });
}

async function releasesTheGroup(unreleased) {
  const { manifest, github, warned } = await load([
    { sha: 'b'.repeat(40), message: 'feat(quarry): a capability (#2)', files: ['quarry/capability.go'] },
  ], unreleased);
  assert.deepEqual(warned, [], 'the config names every plugin');

  const pullRequests = await manifest.buildPullRequests();

  assert.equal(pullRequests.length, 1);
  const [pr] = pullRequests;
  assert.equal(pr.title.toString(), 'chore: release main');
  const quarry = Version.parse(released.quarry);
  const next = `${quarry.major}.${quarry.minor + 1}.0`;
  // The release PR's releases are the tags release-please cuts once it
  // merges, each a component at its version.
  const releases = pr.body.releaseData.map(release => `${release.component} ${release.version}`).sort();
  assert.deepEqual(releases, GROUP.map(path => `${path} ${next}`));
  const changes = await github.buildChangeSet(mergeUpdates(pr.updates), 'main');
  const content = path => changes.get(path)?.content ?? tree(path);

  const manifestAfter = JSON.parse(content('.release-please-manifest.json'));
  const releasedNow = Object.keys(released).filter(path => manifestAfter[path] !== released[path]).sort();
  assert.deepEqual(releasedNow, GROUP);
  for (const path of releasedNow) assert.equal(manifestAfter[path], next, path);
  for (const path of ['quarry/internal/pgxconn', 'quarry/quarrycrdb', 'quarry/quarrypgx', 'quarry/quarrysql']) {
    assert.equal(parseGoMod(content(`${path}/go.mod`), `${path}/go.mod`).requires.get('github.com/ashtonian/pkg/quarry'), `v${next}`, path);
  }
  for (const path of ['quarry/quarrycrdb', 'quarry/quarrypgx']) {
    assert.equal(parseGoMod(content(`${path}/go.mod`), `${path}/go.mod`).requires.get('github.com/ashtonian/pkg/quarry/internal/pgxconn'), `v${next}`, path);
  }
  assert.equal(parseGoMod(content('quarry/client/quarryclient/go.mod'), 'quarry/client/quarryclient/go.mod').requires.get('github.com/ashtonian/pkg/quarry/client'), `v${next}`);
  const work = parseGoWork(content('go.work'), 'go.work');
  const replaced = work.replaces.map(r => `${r.path} ${r.version} => ${r.dir}`).sort();
  assert.deepEqual(replaced, ['quarry', 'quarry/client', 'quarry/internal/pgxconn'].map(path => `github.com/ashtonian/pkg/${path} v${next} => ./${path}`));
  assert.equal(changes.get('go.work.sum'), undefined, 'the release PR leaves go.work.sum alone');
}

// A release PR's go.work.sum lines are computed from main's go.mod files as
// it is built, and check-release-sums refuses one behind main. release-please
// pushes an open release PR again only when its notes change, unless the
// config sets always-update: a push that changes a go.mod without a release
// note (a dependency bump) would leave it behind main for good.
test('an open release PR whose notes are unchanged is rebuilt on the branch', async () => {
  const { manifest, github } = await load();
  const open = { ...RELEASE_PR, number: 7, labels: ['autorelease: pending'], body: 'the notes' };
  const candidate = { headRefName: open.headBranchName, title: { toString: () => open.title }, body: { toString: () => open.body } };

  await manifest.createOrUpdatePullRequest(candidate, [open], []);

  assert.deepEqual(github.updated, [{ number: 7, title: 'chore: release main' }]);
});

// The root-group fixture as main, every package released at its manifest
// version and commits (newest first) since; merged are the merged pull
// requests GitHub lists, whose releases release-please tags, and history what
// readHistory read of the commits.
async function loadRootGroup(commits, { merged = [], history = NO_HISTORY } = {}) {
  const files = rootGroupFiles();
  const read = path => files[path];
  let loaded;
  const github = treeGitHub(read, {
    tracked: Object.keys(files).sort(),
    released: JSON.parse(files[ROOT_GROUP_MANIFEST_FILE]),
    commits,
    strategies: () => loaded.getStrategiesByPath(),
  });
  github.pullRequestIterator = async function* (branch, state) {
    if (state === 'MERGED') yield* merged;
  };
  const warned = [];
  loaded = await runnerManifest(github, 'main', {
    configFile: ROOT_GROUP_CONFIG_FILE,
    manifestFile: ROOT_GROUP_MANIFEST_FILE,
    history,
    warn: type => warned.push(type),
  });
  assert.deepEqual(warned, [], 'the config names every plugin');
  return loaded;
}

// The root module is tagged v<version>, without its component, and joins
// the group by the component its config sets. A fix in the root alone would
// release it at 0.32.1; a feature anywhere in the group releases every member
// at 0.33.0, the root included, and a member with no commit of its own
// releases with them.
const rootGroupChanges = [
  {
    name: 'a fix in the root and a feature in a module below it',
    commits: [
      { sha: 'c'.repeat(40), message: 'feat: a client capability (#3)', files: ['client/capability.go'] },
      { sha: 'b'.repeat(40), message: 'fix: a root fix (#2)', files: ['bind.go'] },
    ],
  },
  {
    name: 'a feature in a module below it alone',
    commits: [{ sha: 'c'.repeat(40), message: 'feat: a client capability (#3)', files: ['client/capability.go'] }],
  },
];
for (const { name, commits } of rootGroupChanges) {
  test(`a root module in a linked group releases at the group's version, tagged v<version>: ${name}`, async () => {
    const pullRequests = await (await loadRootGroup(commits)).buildPullRequests();
    assert.equal(pullRequests.length, 1);
    const [pr] = pullRequests;
    const releases = pr.body.releaseData.map(release => `${release.component || '.'} ${release.version}`).sort();
    assert.deepEqual(releases, ['.', ...ROOT_GROUP_MODULES].map(path => `${path} 0.33.0`).sort());
    const body = pr.body.toString();
    assert.match(body, /<summary>0\.33\.0<\/summary>/, 'the root\'s release is headed by its version alone');
    assert.match(body, /\/compare\/v0\.32\.0\.\.\.v0\.33\.0\)/, 'the root\'s notes compare its v<version> tags');

    const merged = {
      headBranchName: pr.headRefName,
      baseBranchName: 'main',
      number: 4,
      title: pr.title.toString(),
      body,
      labels: ['autorelease: pending'],
      files: [],
      sha: 'd'.repeat(40),
    };
    const tagged = await (await loadRootGroup([], { merged: [merged] })).buildReleases();
    const tags = tagged.map(release => `${release.path} ${release.tag.toString()}`).sort();
    assert.deepEqual(tags, ['. v0.33.0', ...ROOT_GROUP_MODULES.map(path => `${path} ${path}/v0.33.0`)].sort());
  });
}

// A repository can adopt release-please after changes no release has listed:
// the config's first version names paths whose files are older than it.
// release-please's own boundary, here the last release, ends the list.
test('a release lists the changes main holds from before its release-please config', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'before-config-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', env }).trim();
  git('init', '-q', '-b', 'main');
  const files = rootGroupFiles();
  const commits = [];
  const commit = (message, names) => {
    for (const name of names) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), files[name] ?? `${message}\n`);
    }
    git('add', '--all');
    git('commit', '-q', '-m', message);
    commits.unshift({ sha: git('rev-parse', 'HEAD'), message, files: names });
  };
  commit('feat!: move the modules', Object.keys(files).filter(name => name.endsWith('go.mod')));
  commit('fix: a client fix', ['client/fix.go']);
  commit('build: configure release-please', [ROOT_GROUP_CONFIG_FILE, ROOT_GROUP_MANIFEST_FILE]);
  commit('fix: a driver fix', ['driver/fix.go']);

  const history = readHistory(repo, 'HEAD', { configFile: ROOT_GROUP_CONFIG_FILE });
  const [pr] = await (await loadRootGroup(commits, { history })).buildPullRequests();

  const notes = Object.fromEntries(pr.body.releaseData.map(release => [release.component || '.', release.notes]));
  for (const module of ['.', ...ROOT_GROUP_MODULES]) assert.match(notes[module], /\* move the modules/, `${module} lists the move`);
  assert.match(notes.client, /\* a client fix/);
  assert.match(notes.driver, /\* a driver fix/);
});

// ashtonian/go-ci-actions#45: a below a/sub, released, then changed there,
// and only then split a/sub out. Its unreleased change is a/sub's to list.
test('a module split out lists the changes below it that its parent had not released', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'split-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', env }).trim();
  git('init', '-q', '-b', 'main');
  const configFile = 'release-please-config.json';
  const manifestFile = '.release-please-manifest.json';
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  const config = paths => json({
    'release-type': 'go',
    'include-component-in-tag': true,
    'include-v-in-tag': true,
    'tag-separator': '/',
    'bump-minor-pre-major': true,
    'separate-pull-requests': false,
    plugins: ['first-parent', 'go-work-sum'],
    packages: Object.fromEntries(paths.map(dir => [dir, { component: dir }])),
  });
  const files = {};
  const commits = [];
  const commit = (message, changed) => {
    for (const [name, text] of Object.entries(changed)) {
      files[name] = text;
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    git('add', '--all');
    git('commit', '-q', '-m', message);
    const sha = git('rev-parse', 'HEAD');
    commits.unshift({ sha, message, files: Object.keys(changed) });
    return sha;
  };
  const gomod = dir => `module example.com/repo/${dir}\n\ngo 1.26\n`;
  commit('build: configure release-please', {
    [configFile]: config(['a', 'b']),
    [manifestFile]: json({ a: '0.0.0', b: '0.0.0' }),
    'a/go.mod': gomod('a'),
    'b/go.mod': gomod('b'),
  });
  commit('chore: release main (#1)', { [manifestFile]: json({ a: '0.1.0', b: '0.1.0' }) });
  // release-please reads the commits since the release from GitHub.
  commits.length = 0;
  commit('feat: a change below a/sub, after the release (#2)', { 'a/sub/sub.go': 'package sub\n' });
  commit('fix: a change in a itself (#3)', { 'a/a.go': 'package a\n' });
  commit('feat: make a/sub a module of its own (#4)', {
    [configFile]: config(['a', 'a/sub', 'b']),
    [manifestFile]: json({ a: '0.1.0', 'a/sub': '0.0.0', b: '0.1.0' }),
    'a/sub/go.mod': gomod('a/sub'),
  });

  const history = readHistory(repo, 'HEAD', { configFile, manifestFile });
  let loaded;
  const github = treeGitHub(name => files[name], {
    tracked: Object.keys(files).sort(),
    released: { a: '0.1.0', b: '0.1.0' },
    unreleased: ['a/sub'],
    commits,
    strategies: () => loaded.getStrategiesByPath(),
  });
  loaded = await runnerManifest(github, 'main', { configFile, manifestFile, history, warn: () => {} });
  const [pr] = await loaded.buildPullRequests();

  const notes = Object.fromEntries(pr.body.releaseData.map(release => [release.component, release.notes]));
  assert.match(notes['a/sub'], /\* a change below a\/sub, after the release/);
  assert.match(notes['a/sub'], /\* make a\/sub a module of its own/);
  assert.doesNotMatch(notes.a, /a change below a\/sub/);
  assert.match(notes.a, /\* a change in a itself/);
});

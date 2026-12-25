import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setLogger } from 'release-please';
import { mergeUpdates } from 'release-please/build/src/updaters/composite.js';
import { Generic } from 'release-please/build/src/updaters/generic.js';
import { checkConfig, checkExtraFile, checkLinkedVersions, checkReplacements, extraFileUpdates, loadManifest, simulateRelease } from './config-check.mjs';
import { ROOT_GROUP_CONFIG, ROOT_GROUP_MODULES, rootGroupFiles } from './root-group-fixture.mjs';
import { WORKSPACE_FILES, WORKSPACE_GO_MODS, workspaceFile } from './workspace-fixture.mjs';

setLogger({ debug() {}, info() {}, warn() {}, error() {}, trace() {} });

const CLI = fileURLToPath(new URL('check-config.mjs', import.meta.url));
const CONFIG = 'release-please-config.json';
const MANIFEST = '.release-please-manifest.json';
const config = JSON.parse(workspaceFile(CONFIG));
const manifest = JSON.parse(workspaceFile(MANIFEST));
const files = { configFile: CONFIG, manifestFile: MANIFEST };

// The workspace with files replaced: a string is the file's content, and
// undefined removes it.
const edited = changes => path => (path in changes ? changes[path] : workspaceFile(path));
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const check = (read, tracked = WORKSPACE_FILES) => checkConfig(read, { ...files, tracked });

// The updates a release makes to the workspace's extra files, as its
// packages' release-please strategies build them.
const { manifest: loaded } = await loadManifest(workspaceFile, { ...files, tracked: WORKSPACE_FILES, released: manifest });
const extraFiles = await extraFileUpdates(await loaded.getStrategiesByPath());

test('a workspace that releases a linked group of Go modules holds every check', async () => {
  const { findings, counts } = await check(workspaceFile);
  assert.deepEqual(findings, []);
  assert.deepEqual(counts, { packages: 18, extraFiles: 15, groups: 1, goMods: 23 });
});

// A release rewrites each generic extra file with release-please's own
// updater: every version it pins moves to the release, and nothing else in
// the file changes.
test("release-please updates the workspace's extra files by marker, and the SDK's package.json by its version field", () => {
  assert.deepEqual(extraFiles.findings, []);
  assert.equal(extraFiles.updates.length, 15);
  assert.deepEqual(extraFiles.updates.filter(update => !(update.updater instanceof Generic)).map(update => update.path), ['quarry/sdk/ts/package.json']);
});
for (const file of extraFiles.updates.filter(update => update.updater instanceof Generic)) {
  test(`${file.path} pins ${file.dir}'s released version and a release moves only those pins`, () => {
    assert.deepEqual(checkExtraFile(file, workspaceFile(file.path), manifest[file.dir]), []);
  });
}

// release-please reads an extra file listed by name as generic, or by its
// structure for JSON, YAML, TOML and XML; a typed entry with glob set names
// every tracked file it matches, matched against the repository path. Each is
// checked as release-please updates it.
test('plain, structured and glob extra files are checked as release-please updates them', async () => {
  const pkg = { 'release-type': 'go', 'include-component-in-tag': true, 'tag-separator': '/', 'include-v-in-tag': true };
  const rootConfig = {
    'separate-pull-requests': false, 'always-update': true, plugins: ['first-parent', 'go-work-sum'],
    packages: {
      core: { ...pkg, component: 'core', 'extra-files': ['version.go', 'package.json', { type: 'generic', path: '/core/internal/**/pin.go', glob: true }] },
      tool: { ...pkg, component: 'tool' },
    },
  };
  const tree = {
    [CONFIG]: json(rootConfig),
    [MANIFEST]: json({ core: '0.3.0', tool: '0.1.0' }),
    'core/go.mod': 'module example.com/core\n',
    'core/version.go': 'package core\n\nconst Version = "0.3.0" // x-release-please-version\n',
    'core/package.json': json({ name: '@scope/core', version: '0.3.0' }),
    'core/internal/a/pin.go': 'package a\n\nconst pin = "v0.3.0" // x-release-please-version\n',
    'core/internal/b/pin.go': 'package b\n\nconst pin = "v0.3.0"\n',
    'tool/go.mod': 'module example.com/tool\n',
  };
  const read = path => tree[path];
  const { findings, counts } = await check(read, Object.keys(tree));
  assert.deepEqual(findings, ['core/internal/b/pin.go, an extra file of core, has no x-release-please marker around a version: a release would not move it']);
  assert.equal(counts.extraFiles, 4);

  tree['core/internal/b/pin.go'] = tree['core/internal/a/pin.go'];
  assert.deepEqual((await check(read, Object.keys(tree))).findings, []);
  tree['core/package.json'] = json({ name: '@scope/core' });
  assert.deepEqual((await check(read, Object.keys(tree))).findings, ['core/package.json, an extra file of core, holds no version a release would move']);
  tree['core/package.json'] = json({ name: '@scope/core', version: '0.3.0' });
  tree['core/version.go'] = 'package core\n';
  assert.deepEqual((await check(read, Object.keys(tree))).findings, ['core/version.go, an extra file of core, has no x-release-please marker around a version: a release would not move it']);
  tree['core/version.go'] = 'package core\n\nconst Version = "0.3.0" // x-release-please-version\n';

  // A glob written from the package matches nothing, nor one of no file.
  const globbing = glob => json({ ...rootConfig, packages: { ...rootConfig.packages, core: { ...rootConfig.packages.core, 'extra-files': [{ type: 'generic', path: glob, glob: true }] } } });
  tree[CONFIG] = globbing('internal/**/pin.go');
  assert.deepEqual((await check(read, Object.keys(tree))).findings, [
    "core's extra-files glob internal/**/pin.go matches no tracked file; release-please matches it against repository paths, so write it from the root: /core/internal/**/pin.go",
  ]);
  tree[CONFIG] = globbing('/core/**/missing.go');
  assert.deepEqual((await check(read, Object.keys(tree))).findings, ["core's extra-files glob /core/**/missing.go matches no tracked file"]);
});

test('an extra file is refused for a pin outside its markers, a marker around other text, or no marker', () => {
  const file = { dir: 'core', path: 'core/go.mod' };
  const pinned = 'module example.com/app\n\nrequire (\n\texample.com/core v0.3.0 // x-release-please-version\n)\n';
  assert.deepEqual(checkExtraFile(file, pinned, '0.3.0'), []);
  assert.deepEqual(checkExtraFile(file, `${pinned}// go get example.com/core@v0.3.0\n`, '0.3.0'), ['core/go.mod:6 pins core\'s v0.3.0 outside the x-release-please markers']);
  assert.deepEqual(checkExtraFile(file, pinned, '0.4.0'), ['core/go.mod:4 is marked but pins no 0.4.0 of core\'s 0.4.0']);
  assert.deepEqual(checkExtraFile(file, 'module example.com/app\n', '0.3.0'), ['core/go.mod, an extra file of core, has no x-release-please marker around a version: a release would not move it']);
  assert.deepEqual(checkExtraFile(file, undefined, '0.3.0'), ['core/go.mod, an extra file of core, does not exist']);
  const constants = 'const releaseMajor = 0 // x-release-please-major\n\nconst releaseMinor = 3 // x-release-please-minor\n';
  assert.deepEqual(checkExtraFile({ dir: 'core', path: 'core/release.go' }, constants, '0.3.0'), []);
  assert.deepEqual(checkExtraFile({ dir: 'core', path: 'core/release.go' }, constants, '0.4.0'), ['core/release.go:3 is marked but pins no 4 of core\'s 0.4.0']);
});

// A linked-versions group releases at one version, which its members' pins
// hold: the manifest gives every member the same one.
test("a linked group's members are at one version", () => {
  const componentOf = dir => config.packages[dir].component ?? dir;
  assert.deepEqual(checkLinkedVersions(config, manifest, componentOf), []);
  assert.deepEqual(checkLinkedVersions(config, { ...manifest, 'quarry/quarrysql': '0.31.0' }, componentOf), [
    `the quarry group's members are at different versions: ${config.plugins[1].components.map(c => `${c} ${c === 'quarry/quarrysql' ? '0.31.0' : manifest.quarry}`).join(', ')}`,
  ]);
  const { 'quarry/quarrycrdb': _, ...without } = manifest;
  assert.deepEqual(checkLinkedVersions(config, without, componentOf), ["the quarry group's quarry/quarrycrdb has no version in the manifest"]);
});

// A module of the repository that replaces others with their working trees
// builds against what those trees require, so go mod tidy raises its own
// requirement to the highest of them. A release moves the replaced modules'
// pinned requirements; the replacing module's must move with them.
test('each go.mod requires what the working trees it replaces require, after a release too', () => {
  assert.deepEqual(checkReplacements(WORKSPACE_GO_MODS, workspaceFile, workspaceFile), []);

  const server = 'quarry/examples/server/go.mod';
  const unmarked = workspaceFile(server).replace('github.com/ashtonian/pkg/quarry/client v0.32.0 // x-release-please-version', 'github.com/ashtonian/pkg/quarry/client v0.32.0');
  assert.notEqual(unmarked, workspaceFile(server));
  const read = edited({ [server]: unmarked });
  const releasedFiles = new Map(mergeUpdates(extraFiles.updates).map(update => [update.path, update.updater.updateContent(read(update.path))]));
  const released = path => releasedFiles.get(path) ?? read(path);
  const findings = checkReplacements(WORKSPACE_GO_MODS, read, released);
  assert.ok(findings.length > 0);
  assert.ok(findings.every(finding => finding.startsWith(`${server} (after a release) requires github.com/ashtonian/pkg/quarry/client v0.32.0, below the v99.98.97 that`)), findings.join('\n'));
});

test('the release a feature in every package gets is one release PR at one version per group', async () => {
  const { findings, changes } = await simulateRelease(workspaceFile, { ...files, tracked: WORKSPACE_FILES, config, released: manifest });
  assert.deepEqual(findings, []);
  const after = JSON.parse(changes.get(MANIFEST).content);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(manifest).sort());
  const group = config.plugins[1].components;
  assert.equal(new Set(group.map(component => after[component])).size, 1);
  assert.notEqual(after.quarry, manifest.quarry);
});

test('a configuration the action cannot release from is refused, naming what to change', async () => {
  const cases = [
    [{ [CONFIG]: json({ ...config, plugins: config.plugins.filter(p => p !== 'go-work-sum') }) },
      [`${CONFIG} names no go-work-sum plugin: list it in plugins, or release-please-action, which lacks it, would release from the same file`]],
    [{ [CONFIG]: json({ ...config, 'always-update': false }) },
      [`${CONFIG} does not set always-update: an open release PR whose notes are unchanged would stay behind the branch's go.mod files`]],
    [{ [CONFIG]: json({ ...config, 'ignore-pull-request-overrides': true }) },
      [`${CONFIG} sets ignore-pull-request-overrides: release-please would read each commit of a pull request where check-commits read its commit override, and the release notes would lack what it cannot read of them; leave it unset`]],
    [{ [CONFIG]: json({ ...config, 'separate-pull-requests': true }) },
      [`${CONFIG} releases its packages in separate pull requests (separate-pull-requests is true, or unset with one package): set it to false; the go-work-sum plugin needs one release PR for every module`]],
    [{ [CONFIG]: json({ ...config, packages: { ...config.packages, state: { ...config.packages.state, component: 'state-module' } } }) },
      [`${CONFIG} tags state's releases state-module/v1.2.3, not state/v1.2.3, its Go module tag: set include-component-in-tag, tag-separator "/", include-v-in-tag and component so it does`]],
    [{ [MANIFEST]: json({ ...manifest, state: undefined }) },
      [`state has no version in ${MANIFEST}: list it at the version its extra files pin`]],
    [{ [CONFIG]: undefined }, [`${CONFIG} does not exist`]],
    [{ [CONFIG]: json({ ...config, packages: { ...config.packages, state: { ...config.packages.state, 'extra-files': ['../outside.go'] } } }) },
      ["release-please refuses state's extra files: illegal pathing characters in path: state/../outside.go"]],
  ];
  for (const [changes, want] of cases) {
    const { findings } = await check(edited(changes));
    assert.deepEqual(findings, want, Object.keys(changes).join(', '));
  }
  const { findings } = await check(edited({ [MANIFEST]: '{' }));
  assert.equal(findings.length, 1);
  assert.match(findings[0], new RegExp(`^reading ${CONFIG} and \\${MANIFEST}: `));
});

test('a root module is tagged v<version>', async () => {
  const rootConfig = { 'release-type': 'go', 'include-component-in-tag': false, 'separate-pull-requests': false, 'always-update': true, plugins: ['first-parent', 'go-work-sum'], packages: { '.': {} } };
  const read = path => ({ [CONFIG]: json(rootConfig), [MANIFEST]: json({ '.': '0.1.0' }), 'go.mod': 'module example.com/app\n' })[path];
  const tracked = [CONFIG, MANIFEST, 'go.mod'];
  // One package releases in its own pull request unless the config says otherwise.
  assert.deepEqual((await check(read, tracked)).findings, []);
  const tagged = { ...rootConfig, 'include-component-in-tag': true, packages: { '.': { component: 'app' } } };
  assert.deepEqual((await check(path => (path === CONFIG ? json(tagged) : read(path)), tracked)).findings,
    [`${CONFIG} tags .'s releases app-v1.2.3, not v1.2.3, its Go module tag: set include-component-in-tag, tag-separator "/", include-v-in-tag and component so it does`]);
});

// A root module tagged v<version> joins a linked group by the component its
// config sets: release-please tags it without one, and a group cannot name a
// package by an empty component.
test('a root module tagged v<version> releases in a linked group by the component it sets', async () => {
  const checkRootGroup = rootGroupConfig => {
    const tree = rootGroupFiles(rootGroupConfig);
    return checkConfig(path => tree[path], { ...files, tracked: Object.keys(tree).sort() });
  };
  const { findings, counts } = await checkRootGroup(ROOT_GROUP_CONFIG);
  assert.deepEqual(findings, []);
  assert.deepEqual(counts, { packages: 1 + ROOT_GROUP_MODULES.length, extraFiles: 0, groups: 1, goMods: 1 + ROOT_GROUP_MODULES.length });

  const { component: _, ...root } = ROOT_GROUP_CONFIG.packages['.'];
  const unnamed = { ...ROOT_GROUP_CONFIG, packages: { ...ROOT_GROUP_CONFIG.packages, '.': root } };
  assert.deepEqual((await checkRootGroup(unnamed)).findings, [
    'the mono group\'s mono is no package\'s component: . is tagged without a component (include-component-in-tag is false) and sets none, so no group can name it; set its component to "mono"',
  ]);
});

// The command over a clone of the workspace, as the action runs it.
test('the command checks the checkout and fails naming each finding', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('testdata/workspace-ccead9df/', import.meta.url));
  for (const file of fs.readdirSync(fixture, { recursive: true })) {
    const from = path.join(fixture, file);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(repo, file.slice(0, -'.txt'.length));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  const run = (...args) => spawnSync(process.execPath, [CLI, '--checkout', path.join(repo, 'quarry'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true' } });

  let result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `${CONFIG}: 18 packages, 15 extra files, 1 linked groups and 23 go.mod files hold; a feature in every package builds one release PR\n`);

  fs.writeFileSync(path.join(repo, CONFIG), json({ ...config, 'always-update': false }));
  result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, `::error title=release-please config::${CONFIG} does not set always-update: an open release PR whose notes are unchanged would stay behind the branch's go.mod files\n${CONFIG}: 1 finding; fix it before the next release\n`);

  result = run('--config-file', 'release.json');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /release\.json does not exist/);

  // The command reads what git tracks: a symbolic link as the path it holds,
  // as GitHub serves it, and never a file outside the checkout; an untracked
  // file is one release-please would not find.
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-outside-')), 'secret');
  t.after(() => fs.rmSync(path.dirname(secret), { recursive: true, force: true }));
  fs.writeFileSync(secret, 'const leaked = "0.1.0" // x-release-please-version\n');
  fs.symlinkSync(secret, path.join(repo, 'state', 'link.go'));
  fs.writeFileSync(path.join(repo, 'state', 'untracked.go'), 'const pin = "0.1.0" // x-release-please-version\n');
  git('add', path.join('state', 'link.go'));
  fs.writeFileSync(path.join(repo, CONFIG), json({ ...config, packages: { ...config.packages, state: { ...config.packages.state, 'extra-files': ['link.go', 'untracked.go'] } } }));
  result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /state\/link\.go, an extra file of state, has no x-release-please marker/);
  assert.match(result.stdout, /state\/untracked\.go, an extra file of state, does not exist/);
  assert.doesNotMatch(result.stdout, /leaked/);

  result = spawnSync(process.execPath, [CLI, '--checkout', os.tmpdir(), '--no-such-flag'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^check-config failed: /);
});

// What the release-please action needs of a repository's release-please
// configuration, checked over the repository's files before a release
// depends on it (docs/release-please.md, "Configuration"). Each check returns
// findings, one line each naming the file and what to change; none means the
// configuration holds.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { GitHub } from 'release-please';
import { FileNotFoundError } from 'release-please/build/src/errors/index.js';
import { mergeUpdates } from 'release-please/build/src/updaters/composite.js';
import { Generic } from 'release-please/build/src/updaters/generic.js';
import { TagName } from 'release-please/build/src/util/tag-name.js';
import { Version } from 'release-please/build/src/version.js';
import { GO_WORK_SUM } from './go-work-sum.mjs';
import { compareSemver, parseGoMod } from './gomod.mjs';
import { runnerManifest } from './manifest.mjs';
import { FIRST_PARENT, linkedComponent } from './plugin.mjs';
import { releaseTag } from './release-sums.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };

// The commit the repository's releases are tagged at in the simulated
// history, the last release PR's merge.
const RELEASE_SHA = 'a'.repeat(40);
const RELEASE_PR = {
  headBranchName: 'release-please--branches--main', baseBranchName: 'main', number: 1, title: 'chore: release main', body: '', labels: ['autorelease: tagged'], files: [],
};

// A version no repository has released, for the pins a release moves.
export const PROBE_VERSION = new Version(99, 98, 97);

// The Git tree GitHub's API gives of the repository paths tracked, its
// directories included, as release-please's file cache lists it to match
// extra-file globs.
function gitTree(tracked) {
  const directories = new Set();
  for (const file of tracked) {
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
  }
  const objectId = path => createHash('sha1').update(path).digest('hex');
  const trees = [...directories].map(path => ({ path, mode: '040000', type: 'tree', sha: objectId(path) }));
  const blobs = tracked.map(path => ({ path, mode: '100644', type: 'blob', sha: objectId(path) }));
  const entries = [...trees, ...blobs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

// treeGitHub is release-please's GitHub over read(path), a repository's
// files as branch holds them (undefined for a file it lacks), and tracked,
// its paths, over which release-please's own file cache expands extra-file
// globs: every path of released, a manifest's versions, but those of
// unreleased is tagged at its version on RELEASE_SHA, the last release PR's
// merge, and commits (newest first) followed it. strategies() returns the
// loaded Manifest's strategies, which name each tag. Its buildChangeSet is
// release-please's own.
export function treeGitHub(read, { branch = 'main', tracked = [], released, unreleased = [], commits = [], strategies }) {
  const octokit = { git: { getTree: async () => ({ data: { tree: gitTree(tracked), truncated: false } }) } };
  const github = new GitHub({ repository: { owner: 'owner', repo: 'repo', defaultBranch: branch }, octokitAPIs: { octokit }, logger: quiet });
  Object.assign(github, {
    async getFileContentsOnBranch(path, ref) {
      if (ref !== branch) throw new Error(`read ${path} on ${ref}, not ${branch}`);
      const text = read(path);
      if (text === undefined) throw new FileNotFoundError(path);
      return { sha: 'sha', content: Buffer.from(text).toString('base64'), parsedContent: text, mode: '100644' };
    },
    async *releaseIterator() {
      const byPath = await strategies();
      for (const [path, version] of Object.entries(released)) {
        if (unreleased.includes(path) || byPath[path] === undefined) continue;
        const tag = await strategyTag(byPath[path], Version.parse(version));
        yield { name: tag, tagName: tag, sha: RELEASE_SHA, notes: '' };
      }
    },
    async *tagIterator() {},
    async *mergeCommitIterator() {
      yield* commits;
      yield { sha: RELEASE_SHA, message: 'chore: release main (#1)', files: [], pullRequest: RELEASE_PR };
    },
  });
  return github;
}

// The tag release-please gives a strategy's release of version
// (BaseStrategy's buildRelease).
async function strategyTag(strategy, version) {
  const component = strategy.includeComponentInTag ? await strategy.getComponent() : undefined;
  const tag = new TagName(version, component, strategy.tagSeparator, strategy.includeVInTag);
  return tag.toString();
}

// loadManifest loads the configuration as the action's release-please
// command does (runnerManifest), over read, with the history treeGitHub
// gives. It returns the Manifest, its GitHub and the plugins the
// configuration does not name.
export async function loadManifest(read, { configFile, manifestFile, tracked, released, unreleased, commits }) {
  let loaded;
  const github = treeGitHub(read, { tracked, released, unreleased, commits, strategies: () => loaded.getStrategiesByPath() });
  const unnamed = [];
  const history = { mergeOf: new Map(), messageOf: new Map(), branchCommits: new Map() };
  loaded = await runnerManifest(github, 'main', { configFile, manifestFile, history, warn: type => unnamed.push(type) });
  return { manifest: loaded, github, unnamed };
}

// extraFileUpdates returns the updates a release of PROBE_VERSION makes to
// each package's extra files, built by the package's own release-please
// strategy: plain and typed entries, root and package paths, globs expanded
// over the tracked tree. Each is {dir, path, createIfMissing, updater}. A
// package whose extra files release-please refuses (a path outside the
// repository, an unknown type) gives a finding instead, as does a glob that
// matches no file: release-please moves nothing for it, silently.
export async function extraFileUpdates(strategies) {
  const updates = [];
  const findings = [];
  for (const [dir, strategy] of Object.entries(strategies)) {
    try {
      for (const entry of strategy.extraFiles.filter(file => typeof file === 'object' && file.glob)) {
        const matched = await strategy.extraFilePaths(entry);
        if (matched.length > 0) continue;
        // release-please 17.13.1 matches a package's glob against repository
        // paths, so one written from the package matches nothing.
        const fromRoot = entry.path.startsWith('/') ? '' : `; release-please matches it against repository paths, so write it from the root: /${posix.join(dir, entry.path)}`;
        findings.push(`${dir}'s extra-files glob ${entry.path} matches no tracked file${fromRoot}`);
      }
      const own = await strategy.extraFileUpdates(PROBE_VERSION, new Map(), strategy.dateFormat);
      updates.push(...own.map(update => ({ dir, ...update })));
    } catch (err) {
      findings.push(`release-please refuses ${dir}'s extra files: ${err.message}`);
    }
  }
  return { updates, findings };
}

// checkStructuredExtraFile checks an extra file release-please updates by its
// structure (a JSON, YAML, TOML or XML path, or such a file listed by name):
// a release must change it.
function checkStructuredExtraFile({ dir, path, updater }, text) {
  if (text === undefined) return [`${path}, an extra file of ${dir}, does not exist`];
  let updated;
  try {
    updated = updater.updateContent(text);
  } catch (err) {
    return [`${path}, an extra file of ${dir}: release-please cannot update it: ${err.message}`];
  }
  if (updated === text) return [`${path}, an extra file of ${dir}, holds no version a release would move`];
  return [];
}

// pinned is what a line marked for scope pins of version: the whole version,
// or one of its numbers standing alone (x-release-please-major, -minor,
// -patch, as Go constants hold a release).
function pinned(line, version) {
  const scope = line.match(/x-release-please-(major|minor|patch)\b/)?.[1];
  if (scope === undefined) return { text: version.toString(), at: line.indexOf(version.toString()) };
  const number = String(version[scope]);
  const at = line.search(new RegExp(`\\b${number}\\b`));
  return { text: number, at };
}

// checkExtraFile checks a generic extra file of dir against its released
// version: release-please's own updater, releasing PROBE_VERSION, moves each
// version the file pins inside its markers and changes nothing else. A pin
// outside its markers stays behind; a marker around other text rewrites it.
export function checkExtraFile({ dir, path }, text, version) {
  if (text === undefined) return [`${path}, an extra file of ${dir}, does not exist`];
  const current = Version.parse(version);
  const updated = new Generic({ version: PROBE_VERSION, versionsMap: new Map() }).updateContent(text);
  const was = text.split('\n');
  const now = updated.split('\n');
  if (now.length !== was.length) return [`${path}: a release changes its line count`];
  const changed = was.flatMap((line, i) => (line === now[i] ? [] : [[i + 1, line, now[i]]]));
  if (changed.length === 0) return [`${path}, an extra file of ${dir}, has no x-release-please marker around a version: a release would not move it`];
  const findings = [];
  for (const [number, line, after] of changed) {
    const pin = pinned(line, current);
    if (pin.at < 0) {
      findings.push(`${path}:${number} is marked but pins no ${pin.text} of ${dir}'s ${version}`);
      continue;
    }
    const moved = pinned(line, PROBE_VERSION).text;
    if (after !== line.slice(0, pin.at) + moved + line.slice(pin.at + pin.text.length)) {
      findings.push(`${path}:${number}: a release rewrites more of the line than ${dir}'s ${pin.text}`);
    }
  }
  const missed = now.flatMap((line, i) => (line.includes(`@v${current}`) ? [`${path}:${i + 1} pins ${dir}'s v${current} outside the x-release-please markers`] : []));
  findings.push(...missed);
  return findings;
}

// checkLinkedVersions checks that each linked-versions group's members,
// found by componentOf(dir), the component the group names a package by
// (linkedComponent), are packages at one version in the manifest: the group
// releases at one version, which its members' pins hold. A package tagged
// without its component that sets none ('') is no group's member.
export function checkLinkedVersions(config, released, componentOf) {
  const findings = [];
  const dirs = Object.keys(config.packages ?? {});
  const unnamed = dirs.filter(dir => !componentOf(dir));
  for (const plugin of (config.plugins ?? []).filter(p => typeof p === 'object' && p.type === 'linked-versions')) {
    const pathOf = component => dirs.find(dir => componentOf(dir) === component);
    const absent = plugin.components.filter(component => pathOf(component) === undefined);
    for (const component of absent) findings.push(absentMember(plugin.groupName, component, unnamed));
    if (absent.length > 0) continue;
    const versions = plugin.components.map(component => [component, released[pathOf(component)]]);
    const missing = versions.filter(([, version]) => version === undefined).map(([component]) => component);
    if (missing.length > 0) {
      findings.push(`the ${plugin.groupName} group's ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no version in the manifest`);
      continue;
    }
    if (new Set(versions.map(([, version]) => version)).size > 1) {
      findings.push(`the ${plugin.groupName} group's members are at different versions: ${versions.map(([component, version]) => `${component} ${version}`).join(', ')}`);
    }
  }
  return findings;
}

// The finding for a linked group's component that no package is named by.
// A package tagged without its component (include-component-in-tag false, as
// a root module tagged v<version> is) joins a group only by the component it
// sets, so one that sets none is the likely member.
function absentMember(group, component, unnamed) {
  const finding = `the ${group} group's ${component} is no package's component`;
  if (unnamed.length === 0) return finding;
  const which = unnamed.length === 1 ? `${unnamed[0]} is` : `${unnamed.join(', ')} are`;
  const fix = unnamed.length === 1 ? `set its component to "${component}"` : `set "component": "${component}" on the one the group means`;
  return `${finding}: ${which} tagged without a component (include-component-in-tag is false) and ${unnamed.length === 1 ? 'sets' : 'set'} none, so no group can name ${unnamed.length === 1 ? 'it' : 'them'}; ${fix}`;
}

// checkReplacements checks that a go.mod replacing modules of the
// repository with their working trees requires at least what those trees
// require of the repository's modules, now and after a release, so go mod
// tidy leaves it alone. A release moves the replaced modules' marked
// requirements; the replacing module's must move with them, through markers
// and an extra-files entry.
export function checkReplacements(goModPaths, read, afterRelease) {
  const inRepo = new Set(goModPaths.map(path => parseGoMod(read(path), path).module));
  const findings = [];
  for (const path of goModPaths) {
    for (const [label, readMod] of [['now', read], ['after a release', afterRelease]]) {
      const mod = parseGoMod(readMod(path), path);
      for (const { path: module, dir } of mod.replaces.filter(r => r.dir !== undefined)) {
        const target = posix.join(posix.dirname(path), dir, 'go.mod');
        const text = readMod(target);
        if (text === undefined) {
          if (label === 'now' && inRepo.has(module)) findings.push(`${path} replaces ${module} with ${dir}, which holds no go.mod`);
          continue;
        }
        for (const [required, version] of parseGoMod(text, target).requires) {
          if (!inRepo.has(required)) continue;
          const own = mod.requires.get(required);
          if (own !== undefined && compareSemver(own, version) >= 0) continue;
          findings.push(`${path} (${label}) requires ${required} ${own ?? '(nothing)'}, below the ${version} that ${target} requires, the working tree it replaces ${module} with: `
            + 'mark the requirement x-release-please-version and list the file in that module\'s extra-files');
        }
      }
    }
  }
  return findings;
}

// A commit for path in the simulated release, which releases it.
const releaseCommit = path => ({
  sha: createHash('sha1').update(path).digest('hex'),
  message: 'feat: check the release configuration',
  files: [posix.join(path, '.release-please-check')],
});

// simulateRelease builds the release PR a feature in every package would
// get, through the runner's Manifest over read, and checks what the action
// needs of it: one release PR, every package released, each linked group at
// one version, and the manifest it writes at those versions. It returns the
// findings and the files the release PR writes.
export async function simulateRelease(read, { configFile, manifestFile, tracked, config, released }) {
  const paths = Object.keys(config.packages ?? {});
  const { manifest, github } = await loadManifest(read, { configFile, manifestFile, tracked, released, commits: paths.map(releaseCommit) });
  const pullRequests = await manifest.buildPullRequests();
  if (pullRequests.length !== 1) {
    return { findings: [`a feature in every package builds ${pullRequests.length} release PRs, not one`], changes: new Map() };
  }
  const [pr] = pullRequests;
  const strategies = await manifest.getStrategiesByPath();
  // A release names its package by the component it is tagged with; a group
  // names its members by linkedComponent's.
  const pathByComponent = new Map();
  const pathByMember = new Map();
  for (const path of paths) {
    pathByComponent.set(await strategies[path].getComponent() ?? '', path);
    pathByMember.set(await linkedComponent(strategies[path], manifest.repositoryConfig[path]), path);
  }
  const releasedNow = new Map(pr.body.releaseData.map(release => [pathByComponent.get(release.component ?? '') ?? release.component, release.version?.toString()]));
  const findings = [];
  const missing = paths.filter(path => !releasedNow.has(path));
  if (missing.length > 0) findings.push(`a feature in every package releases none of ${missing.join(', ')}`);
  for (const plugin of (config.plugins ?? []).filter(p => typeof p === 'object' && p.type === 'linked-versions')) {
    const versions = new Set(plugin.components.map(component => releasedNow.get(pathByMember.get(component))));
    if (versions.size > 1) findings.push(`the ${plugin.groupName} group releases at ${[...versions].join(' and ')}, not one version`);
  }
  const changes = await github.buildChangeSet(mergeUpdates(pr.updates), 'main');
  const manifestAfter = JSON.parse(changes.get(manifestFile)?.content ?? read(manifestFile));
  for (const [path, version] of releasedNow) {
    if (manifestAfter[path] !== version) findings.push(`the release PR writes ${path} ${manifestAfter[path] ?? '(nothing)'} to ${manifestFile}, not its release ${version}`);
  }
  return { findings, changes };
}

// checkConfig runs every check over read, the repository's files, and
// tracked, the paths it tracks. It returns the findings and what it read.
export async function checkConfig(read, { configFile, manifestFile, tracked }) {
  const goModPaths = tracked.filter(path => path === 'go.mod' || path.endsWith('/go.mod'));
  const configText = read(configFile);
  const manifestText = read(manifestFile);
  if (configText === undefined || manifestText === undefined) {
    return { findings: [`${configText === undefined ? configFile : manifestFile} does not exist`], counts: undefined };
  }
  let config;
  let released;
  try {
    config = JSON.parse(configText);
    released = JSON.parse(manifestText);
  } catch (err) {
    return { findings: [`reading ${configFile} and ${manifestFile}: ${err.message}`], counts: undefined };
  }
  const paths = Object.keys(config.packages ?? {});
  const findings = [];

  let loaded;
  try {
    loaded = await loadManifest(read, { configFile, manifestFile, tracked, released });
  } catch (err) {
    return { findings: [`release-please refuses ${configFile}: ${err.message}`], counts: undefined };
  }
  const { manifest, unnamed } = loaded;
  for (const type of [FIRST_PARENT, GO_WORK_SUM].filter(type => unnamed.includes(type))) {
    findings.push(`${configFile} names no ${type} plugin: list it in plugins, or release-please-action, which lacks it, would release from the same file`);
  }
  if (!manifest.alwaysUpdate) findings.push(`${configFile} does not set always-update: an open release PR whose notes are unchanged would stay behind the branch's go.mod files`);
  if (manifest.ignorePullRequestOverrides) findings.push(`${configFile} sets ignore-pull-request-overrides: release-please would read each commit of a pull request where check-commits read its commit override, and the release notes would lack what it cannot read of them; leave it unset`);
  if (manifest.separatePullRequests) findings.push(`${configFile} releases its packages in separate pull requests (separate-pull-requests is true, or unset with one package): set it to false; the go-work-sum plugin needs one release PR for every module`);

  const strategies = await manifest.getStrategiesByPath();
  const components = new Map();
  for (const path of paths) {
    components.set(path, await linkedComponent(strategies[path], manifest.repositoryConfig[path]));
    const tag = await strategyTag(strategies[path], Version.parse('1.2.3'));
    const want = releaseTag({ path, version: '1.2.3' });
    if (tag !== want) findings.push(`${configFile} tags ${path}'s releases ${tag}, not ${want}, its Go module tag: set include-component-in-tag, tag-separator "/", include-v-in-tag and component so it does`);
  }

  for (const path of paths.filter(dir => released[dir] === undefined)) {
    findings.push(`${path} has no version in ${manifestFile}: list it at the version its extra files pin`);
  }
  const extraFiles = await extraFileUpdates(strategies);
  findings.push(...extraFiles.findings);
  for (const update of extraFiles.updates) {
    const text = read(update.path);
    if (!(update.updater instanceof Generic)) {
      findings.push(...checkStructuredExtraFile(update, text));
      continue;
    }
    if (released[update.dir] !== undefined) findings.push(...checkExtraFile(update, text, released[update.dir]));
  }
  findings.push(...checkLinkedVersions(config, released, dir => components.get(dir)));

  // The files as a release leaves them: every extra file's updates applied,
  // as release-please merges them, to what the file holds now.
  const probed = new Map();
  for (const update of mergeUpdates(extraFiles.updates)) {
    const text = read(update.path);
    if (text === undefined) continue;
    try {
      probed.set(update.path, update.updater.updateContent(text));
    } catch {
      // checkStructuredExtraFile has named the file release-please cannot update.
    }
  }
  findings.push(...checkReplacements(goModPaths, read, path => probed.get(path) ?? read(path)));

  // A release builds on everything above; it runs once they hold.
  if (findings.length === 0) {
    try {
      const simulated = await simulateRelease(read, { configFile, manifestFile, tracked, config, released });
      findings.push(...simulated.findings);
    } catch (err) {
      findings.push(`building the release PR a feature in every package gets: ${err.message}`);
    }
  }
  const groups = (config.plugins ?? []).filter(p => typeof p === 'object' && p.type === 'linked-versions').length;
  return { findings, counts: { packages: paths.length, extraFiles: extraFiles.updates.length, groups, goMods: goModPaths.length } };
}

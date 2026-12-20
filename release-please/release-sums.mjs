// The go.work.sum lines a release requires (docs/release-please.md,
// "go.work.sum"), and the checks that a release PR's merge holds them before
// it happens and that its release commit holds them after. It imports nothing of release-please, so
// the release commit checks run with Node.js and git alone.
import { execFileSync, spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import { fileVersions } from './file-versions.mjs';
import { withToken } from './git-auth.mjs';
import { HttpError } from './github-api.mjs';
import { goModSum, parseGoMod, parseGoWork, readGoSum } from './gomod.mjs';
import { DEFAULT_MANIFEST_FILE } from './release-files.mjs';

const WORKSPACE = 'go.work';
export const WORKSPACE_SUMS = 'go.work.sum';

// requiredSums returns a go.mod checksum, {path, version, sum, heldIn}, for
// each released module version whose go.mod the go command checks in
// workspace mode once the release is tagged: each version a workspace
// module's go.mod requires, through the workspace's replacements
// (workspaceReplacement), that the release tags. go.work.sum holds its line,
// unless heldIn names a workspace module's go.sum that holds it: the go
// command keeps no go.work.sum line for a version one of those holds. read(path)
// resolves to a file's content as the release leaves it, or undefined;
// releases are {path, version}, a release path and the version it is tagged
// at, without the v. A go.work use the go command could not load (a directory
// outside the repository, without a go.mod, or whose go.mod it refuses), and a
// workspace go.sum holding another checksum for a released go.mod, throw.
export async function requiredSums(read, releases) {
  const workspace = await read(WORKSPACE);
  if (workspace === undefined) return [];
  const work = parseGoWork(workspace, WORKSPACE);
  const released = new Map();
  for (const { path, version } of releases) {
    const file = posix.join(path, 'go.mod');
    const goMod = await read(file);
    if (goMod === undefined) continue;
    released.set(parseGoMod(goMod, file).module, { version: `v${version}`, sum: goModSum(goMod) });
  }
  const modules = [];
  for (const dir of work.uses) {
    const file = posix.join(dir, 'go.mod');
    if (posix.isAbsolute(dir) || file.startsWith('../')) throw new Error(`${WORKSPACE}: use ${dir} is outside the repository`);
    const goMod = await read(file);
    if (goMod === undefined) throw new Error(`${WORKSPACE}: use ${dir} has no go.mod`);
    modules.push({ file, ...parseGoMod(goMod, file) });
  }
  const replace = workspaceReplacement(work.replaces, modules);
  const heldIn = await workspaceSums(read, modules);
  const sums = new Map();
  for (const { requires } of modules) {
    for (const [module, version] of requires) {
      const loaded = replace(module, version);
      if (loaded === null) continue;
      const release = released.get(loaded.path);
      if (release === undefined || release.version !== loaded.version) continue;
      const entry = { path: loaded.path, version: `${loaded.version}/go.mod`, sum: release.sum };
      sums.set(`${entry.path} ${entry.version}`, { ...entry, heldIn: heldIn(entry) });
    }
  }
  return [...sums.values()];
}

// workspaceSums reads the workspace modules' go.sum files and returns
// heldIn({path, version, sum}): the first that holds the module version, or
// undefined. The go command reads each beside go.work.sum and writes no
// go.work.sum line for a version one holds (cmd/go/internal/modfetch's
// tidyGoSum, sumInWorkspaceModulesLocked); another h1: checksum one holds for
// it fails every build (haveModSumLocked), so it throws.
async function workspaceSums(read, modules) {
  const files = [];
  for (const { file } of modules) {
    const sumFile = posix.join(posix.dirname(file), 'go.sum');
    const text = await read(sumFile);
    if (text !== undefined) files.push({ file: sumFile, entries: readGoSum(text, sumFile) });
  }
  return ({ path, version, sum }) => {
    let holder;
    for (const { file, entries } of files) {
      const held = entries.get(`${path} ${version}`);
      if (held === undefined) continue;
      const other = held.sums.find(h => h !== sum && h.startsWith('h1:'));
      if (other !== undefined) {
        throw new Error(`${file}: ${path} ${version} ${other} is not the checksum of the go.mod the release tags, ${sum}; the go command refuses it`);
      }
      holder ??= file;
    }
    return holder;
  };
}

// workspaceReplacement returns what the go command loads for module@version
// in workspace mode: the module version {path, version} it checks the go.mod
// checksum of, or null for a directory, which has none. go.work's replacement
// comes first; then the workspace modules' go.mod files', except for a module
// go.work replaces at any version. Each takes a replacement for the version
// before one for every version. As cmd/go/internal/modload's makeMainModules
// does, two modules replacing the same module version with different modules
// or directories (each relative to its go.mod) is an error.
export function workspaceReplacement(workReplaces, modules) {
  const keyOf = (path, version) => (version === undefined ? path : `${path} ${version}`);
  const work = new Map(workReplaces.map(r => [keyOf(r.path, r.version), r]));
  const workPaths = new Set(workReplaces.map(r => r.path));
  const own = new Map();
  for (const { file, replaces } of modules) {
    for (const r of replaces) {
      if (workPaths.has(r.path)) continue;
      const key = keyOf(r.path, r.version);
      const loads = r.dir === undefined ? `${r.target.path} ${r.target.version}` : posix.join(posix.dirname(file), r.dir);
      const prev = own.get(key);
      if (prev !== undefined && prev.loads !== loads) {
        throw new Error(`conflicting replacements for ${key}: ${prev.loads} (${prev.file}) and ${loads} (${file}); replace it in go.work`);
      }
      own.set(key, { ...r, file, loads });
    }
  }
  const lookup = (byKey, path, version) => byKey.get(keyOf(path, version)) ?? byKey.get(path);
  return (path, version) => {
    const found = lookup(work, path, version) ?? lookup(own, path, version);
    if (found === undefined) return { path, version };
    return found.dir === undefined ? found.target : null;
  };
}

// releasesBetween returns the release paths whose version two manifests'
// contents differ in, each {path, version} at the later one's version.
export function releasesBetween(before, after) {
  const was = JSON.parse(before ?? '{}');
  return Object.entries(JSON.parse(after)).filter(([path, version]) => was[path] !== version).map(([path, version]) => ({ path, version }));
}

// corrections compares go.work.sum's content with the checksums requiredSums
// returns: the lines to add, and the other lines it holds for those versions,
// every line for a version a workspace go.sum holds included.
export function corrections(workSum, sums) {
  const entries = readGoSum(workSum ?? '', WORKSPACE_SUMS);
  const add = [];
  const remove = [];
  for (const { path, version, sum, heldIn } of sums) {
    const held = entries.get(`${path} ${version}`)?.sums ?? [];
    if (heldIn !== undefined) {
      remove.push(...held.map(other => `${path} ${version} ${other}`));
      continue;
    }
    if (!held.includes(sum)) add.push(`${path} ${version} ${sum}`);
    // The go command refuses any other h1: checksum for the version.
    remove.push(...held.filter(other => other !== sum).map(other => `${path} ${version} ${other}`));
  }
  return { add, remove };
}

const gitIn = repoDir => (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });

// treeReader reads the files of treeish, a commit or a tree, by repository
// path; a path it lacks reads as undefined.
export function treeReader(repoDir, treeish) {
  const git = gitIn(repoDir);
  const paths = new Set(git('ls-tree', '-r', '--full-tree', '--name-only', '-z', treeish).split('\0'));
  return async path => (paths.has(path) ? git('show', `${treeish}:${path}`) : undefined);
}

// The go.work.sum entries a release requires of tree, a commit or a merge's
// tree, against parent's manifest (manifestFile), none without a parent, and
// the corrections its go.work.sum needs, for the releases of paths, all unless
// given. A version the manifest changes that carried(release)
// reports was released before is listed in carried, not released.
async function releaseSums(repoDir, tree, parent, { manifestFile, carried = () => false, paths }) {
  const read = treeReader(repoDir, tree);
  const parentManifest = parent === undefined ? undefined : await treeReader(repoDir, parent)(manifestFile);
  const releases = [];
  const earlier = [];
  for (const release of releasesBetween(parentManifest, await read(manifestFile))) {
    if (paths !== undefined && !paths.includes(release.path)) continue;
    if (carried(release)) earlier.push(release);
    else releases.push(release);
  }
  const sums = await requiredSums(read, releases);
  return { sums, releases, carried: earlier, ...corrections(await read(WORKSPACE_SUMS), sums) };
}

// releaseTag is the tag of a release {path, version}: its directory's Go
// module tag, which release-please-config.json's include-component-in-tag,
// tag-separator and include-v-in-tag give each package, its component its
// path.
export const releaseTag = ({ path, version }) => (path === '.' ? `v${version}` : `${path}/v${version}`);

// taggedBefore reports whether release's tag names a commit that commit
// descends from: a merge that carries in an earlier release, such as a
// branch's merge of main, changes the manifest without releasing it again. A
// tag the clone lacks counts as none, so the version is checked.
function taggedBefore(repoDir, release, commit) {
  const tag = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/tags/${releaseTag(release)}^{commit}`], { encoding: 'utf8' });
  const tagged = tag.stdout.trim();
  if (tag.status !== 0 || tagged === commit) return false;
  const ancestor = spawnSync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', tagged, commit], { encoding: 'utf8' });
  // Exit status 1 is not an ancestor; anything else is an error.
  if (ancestor.status !== 0 && ancestor.status !== 1) {
    throw new Error(`git merge-base --is-ancestor ${tagged} ${commit}: ${`${ancestor.stderr ?? ''}${ancestor.error?.message ?? ''}`.trim()}`);
  }
  return ancestor.status === 0;
}

// fetchBranches fetches each branch from remote, as it is there now, and
// returns its commit. A shallow clone fetches the whole history first, which
// releaseBranchBuild needs to walk the release branch down to main.
function fetchBranches(repoDir, remote, branches) {
  const git = gitIn(repoDir);
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true') fetch(repoDir, `the history of ${remote}`, '--unshallow', remote);
  return branches.map(branch => {
    fetch(repoDir, `${branch} from ${remote}`, remote, `refs/heads/${branch}`);
    return git('rev-parse', '--verify', 'FETCH_HEAD^{commit}').trim();
  });
}

// fetch runs git fetch with args and the process's GITHUB_TOKEN, when it has
// one, its errors as what it could not fetch.
function fetch(repoDir, what, ...args) {
  const run = spawnSync('git', ['-C', repoDir, 'fetch', '--quiet', '--no-tags', ...args], { encoding: 'utf8', env: withToken(process.env) });
  if (run.status === 0) return;
  const detail = `${run.stderr ?? ''}${run.error?.message ?? ''}`.trim();
  throw new Error(`fetching ${what}: ${/couldn't find remote ref/.test(detail) ? 'no such branch' : detail}`);
}

// GitHub's account for the commits it makes and signs itself: through its
// web interface, and through its API for a bot, such as the GITHUB_TOKEN's,
// that passes no author, committer or signature. release-please passes none
// (github.js, createPullRequest and updatePullRequest; code-suggester's
// github/create-commit.js).
export const WEB_FLOW = 'web-flow';
// The account release-please's commits are authored by while the
// RELEASE_PLEASE_AUTHOR repository variable names no other: the GITHUB_TOKEN's,
// which release-pr.yml passes while no RELEASE_PLEASE_TOKEN secret is set.
export const DEFAULT_RELEASE_PLEASE_AUTHOR = 'github-actions[bot]';

// releaseBranchBuild reads the release branch at head as release-please
// builds it, against target, the target branch's head: release-please's
// code-suggester (release-please/build/src/util/code-suggester) reads the
// target branch's head (github/branch.js, getBranchHead), commits the release
// PR's files onto it, up to 100 a commit, each commit the next one's only
// parent and every one with the same message (github/commit-and-push.js,
// commitAndPush; github/create-commit.js), and force-updates the branch to
// the last. It returns {base, commits, title}, the commit the branch was
// built on, the branch's commits from it, oldest first, and the first line of
// their message, the release PR's title when it was built, or {problem} when the
// commits head has and target lacks are not such a chain: none at all, a
// merge, a root, or a message that differs from the rest. Commits of one
// parent each, all that head has and target lacks, are one chain. Who made
// them is GitHub's to say (releaseBranchProvenance).
export function releaseBranchBuild(repoDir, target, head) {
  const listed = gitIn(repoDir)('log', '--reverse', '--topo-order', '--format=%H %P%x00%B%x00', `${target}..${head}`);
  const commits = [];
  const fields = listed.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [sha, ...parents] = fields[i].trim().split(' ');
    commits.push({ sha, parents, message: fields[i + 1] });
  }
  if (commits.length === 0) return { problem: `it has no commit ${target} lacks` };
  for (const { sha, parents, message } of commits) {
    if (parents.length !== 1) return { problem: `${sha} has ${parents.length === 0 ? 'no parent' : `${parents.length} parents`}, where each of its commits has one` };
    if (message !== commits[0].message) return { problem: `${sha}'s message differs from ${commits[0].sha}'s, where every one of its commits has the release PR's one message` };
  }
  return { base: commits[0].parents[0], commits: commits.map(commit => commit.sha), title: commits[0].message.split('\n')[0].trim() };
}

// releaseBranchProvenance asks GitHub (api, github-api.mjs) about each of the
// release branch's commits, and returns why one is not release-please's, or
// undefined: each must be authored by author's account and committed by
// web-flow under a signature GitHub verified. GitHub reports the author and
// committer accounts by the emails git recorded, which a clone writes as it
// likes, so they alone prove nothing: the evidence is GitHub's signature,
// which only a commit GitHub made has, and a commit GitHub made as web-flow
// names in its author the account it made it for. source, when given, says
// where author came from. An answer it cannot read throws.
export async function releaseBranchProvenance(api, repository, commits, author, source) {
  const account = (user, identity) => user?.login ?? `${identity?.name} <${identity?.email}> (no GitHub account)`;
  for (const sha of commits) {
    const endpoint = `repos/${repository}/commits/${sha}`;
    const answer = await api.get(endpoint);
    if (answer?.sha !== sha) throw new Error(`GET ${endpoint}: the answer is not that commit`);
    if (answer.author?.login !== author) return `${sha} authored by ${account(answer.author, answer.commit?.author)}, where release-please's commits are authored by ${author}${source ? ` (${source})` : ''}`;
    if (answer.committer?.login !== WEB_FLOW) return `${sha} committed by ${account(answer.committer, answer.commit?.committer)}, where GitHub commits release-please's itself, as ${WEB_FLOW}`;
    const verification = answer.commit?.verification;
    if (verification?.verified !== true) return `${sha}'s signature is not one GitHub verified (${verification?.reason ?? 'no verification'}), where GitHub signs release-please's commits`;
  }
  return undefined;
}

// The repository variable that names the account release-please's commits
// are authored by, beside the RELEASE_PLEASE_TOKEN secret whose account it is.
export const RELEASE_PLEASE_AUTHOR_VARIABLE = 'RELEASE_PLEASE_AUTHOR';

// releasePullRequestOptions returns what checkReleaseBranchBuild and
// checkReleasePullRequest take to check the release PR of branch in
// repository, its commits' provenance read through api (github-api.mjs) for
// the account releasePleaseAuthor names from env, and its release from
// manifestFile. Without branch it is the repository's default branch, which
// release-please releases. Only it loads release-please, which names the one
// release PR of a manifest by its target branch.
export async function releasePullRequestOptions({ api, repository, remote = 'origin', branch, manifestFile = DEFAULT_MANIFEST_FILE, env }) {
  const { BranchName } = await import('release-please/build/src/util/branch-name.js');
  const { account, source } = await releasePleaseAuthor(api, repository, env);
  const target = branch ?? (await defaultBranch(api, repository));
  return {
    remote,
    branch: target,
    manifestFile,
    releaseBranch: BranchName.ofTargetBranch(target).toString(),
    provenance: commits => releaseBranchProvenance(api, repository, commits, account, source),
  };
}

async function defaultBranch(api, repository) {
  const reading = `reading ${repository}'s default branch (--branch names it instead)`;
  let repo;
  try {
    repo = await api.get(`repos/${repository}`);
  } catch (err) {
    throw new Error(`${reading}: ${err.message}`);
  }
  const branch = repo?.default_branch;
  if (typeof branch !== 'string' || branch === '') throw new Error(`${reading}: GitHub answered with default_branch ${JSON.stringify(branch)}`);
  return branch;
}

// releasePleaseAuthor returns {account, source}: the account release-please's
// commits are authored by, the RELEASE_PLEASE_AUTHOR repository variable or
// DEFAULT_RELEASE_PLEASE_AUTHOR while it is unset, and where it came from. A
// workflow passes the variable in env (empty when unset), since its
// GITHUB_TOKEN cannot read variables, and env overrides it anywhere; elsewhere
// it is read through api, and an answer other than the variable or a 404
// (which GitHub also gives a token that cannot see it) throws.
export async function releasePleaseAuthor(api, repository, env) {
  const name = RELEASE_PLEASE_AUTHOR_VARIABLE;
  if (name in env) {
    return env[name]
      ? { account: env[name], source: `${name} in the environment` }
      : { account: DEFAULT_RELEASE_PLEASE_AUTHOR, source: `the default: ${name} is empty in the environment` };
  }
  try {
    const variable = await api.find(`repos/${repository}/actions/variables/${name}`);
    if (variable === undefined) return { account: DEFAULT_RELEASE_PLEASE_AUTHOR, source: `the default: GitHub reports no ${name} repository variable` };
    return variable.value
      ? { account: variable.value, source: `the ${name} repository variable` }
      : { account: DEFAULT_RELEASE_PLEASE_AUTHOR, source: `the default: the ${name} repository variable is empty` };
  } catch (err) {
    const denied = err instanceof HttpError && (err.status === 401 || err.status === 403);
    throw new Error(`reading the ${name} repository variable${denied ? ", which needs a token that can (GITHUB_TOKEN, such as gh auth token's)" : ''}: ${err.message}`);
  }
}

// checkReleaseBranchBuild checks that the release PR on releaseBranch, as
// remote has it now, is release-please's build: a chain of its commits
// (releaseBranchBuild) that GitHub says it made (provenance, a function of
// the chain's commits that answers as releaseBranchProvenance does). It
// returns {head, target} with problem for one that is not, or with base, the
// commit it was built on, and title, its release PR's title then. A branch
// or history it cannot fetch throws.
export async function checkReleaseBranchBuild(repoDir, { remote = 'origin', branch = 'main', releaseBranch, provenance }) {
  const [target, head] = fetchBranches(repoDir, remote, [branch, releaseBranch]);
  const build = releaseBranchBuild(repoDir, target, head);
  if (build.problem !== undefined) return { head, target, problem: build.problem };
  const problem = await provenance(build.commits);
  if (problem !== undefined) return { head, target, problem };
  return { head, target, base: build.base, title: build.title };
}

// checkReleasePullRequest checks the release PR on releaseBranch before it
// merges into branch, both as remote has them now. The branch must be
// release-please's build (checkReleaseBranchBuild) on branch's head: one
// built on an earlier head is stale, {stale: true, base}, whatever it
// changes, and one release-please did not build is {problem}. A current
// build's merge commit gets head's tree, so its release is what head changes
// in the manifest against target, and head's go.work.sum must hold the lines
// that release requires; one that releases nothing is reported as such. A
// branch or history it cannot fetch throws.
export async function checkReleasePullRequest(repoDir, options) {
  const build = await checkReleaseBranchBuild(repoDir, options);
  if (build.problem !== undefined) return build;
  if (build.base !== build.target) return { ...build, stale: true };
  const manifestFile = options.manifestFile ?? DEFAULT_MANIFEST_FILE;
  return { ...build, stale: false, ...(await releaseSums(repoDir, build.head, build.target, { manifestFile })) };
}

// The SHA-1 or SHA-256 GitHub gives for no commit.
const NO_COMMIT = /^(0{40}|0{64})$/;

// parsePushed reads a push's range, <before>..<after>, as the workflows pass
// github.event.before and github.sha. Neither revision may read as an option.
// GitHub gives a push that creates its branch an all-zero before, which names
// no commit: before is then undefined.
export function parsePushed(text) {
  const [before, after, ...rest] = text.split('..');
  if (rest.length > 0 || !before || !after || [before, after].some(revision => revision.startsWith('-'))) {
    throw new Error(`--pushed takes <before>..<after>, not ${JSON.stringify(text)}`);
  }
  return { before: NO_COMMIT.test(before) ? undefined : before, after };
}

// parseReleaseShas reads the release-please job's release_shas output, as
// the workflows pass it to --release-shas: a JSON array of commits, or empty
// when the job created no release or failed.
export function parseReleaseShas(text) {
  if (text === undefined || text === '') return [];
  let shas;
  try {
    shas = JSON.parse(text);
  } catch {
    shas = undefined;
  }
  if (!Array.isArray(shas) || !shas.every(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))) {
    throw new Error(`--release-shas takes a JSON array of commit SHAs, not ${JSON.stringify(text)}`);
  }
  return shas;
}

// PushOutsideHistory is a push's before or after commit that the clone's
// history lacks, as after a force push. Each command says how to go on
// without the push's range.
export class PushOutsideHistory extends Error {
  constructor(name, revision) {
    super(`the push's ${name} commit ${revision} is not in the history`);
    this.name = 'PushOutsideHistory';
  }
}

// pushedReleaseCommits lists the release commits a push to an existing branch
// brought, oldest first: each commit on after's first-parent chain since
// before whose manifest differs from its first parent's.
export function pushedReleaseCommits(repoDir, { remote = 'origin', before, after, manifestFile = DEFAULT_MANIFEST_FILE }) {
  readPushHistory(repoDir, remote, { before, after });
  return manifestCommits(repoDir, `${before}..${after}`, manifestFile);
}

// standingReleases lists the releases that stand at after, the head of a
// branch a push created, as { commit, paths }, oldest first: each commit on
// after's first-parent chain that gave paths the versions after's manifest
// names. The history's other releases are superseded: no build of after
// reads their checksums.
export function standingReleases(repoDir, { remote = 'origin', after, manifestFile = DEFAULT_MANIFEST_FILE }) {
  readPushHistory(repoDir, remote, { after });
  const versions = fileVersions(repoDir, manifestCommits(repoDir, after, manifestFile), manifestFile);
  const [newest, ...older] = versions.reverse();
  if (newest === undefined) return [];
  const current = JSON.parse(newest.text);
  const standing = [];
  let commit = newest.sha;
  let unsettled = Object.keys(current);
  for (const { sha, text } of older) {
    if (unsettled.length === 0) break;
    const was = JSON.parse(text);
    const paths = unsettled.filter(path => was[path] !== current[path]);
    if (paths.length > 0) standing.unshift({ commit, paths });
    unsettled = unsettled.filter(path => was[path] === current[path]);
    commit = sha;
  }
  if (unsettled.length > 0) standing.unshift({ commit, paths: unsettled });
  return standing;
}

// manifestCommits lists the commits on range's first-parent chain whose
// manifest differs from their first parent's, oldest first.
function manifestCommits(repoDir, range, manifestFile) {
  return gitIn(repoDir)('rev-list', '--first-parent', '--reverse', range, '--', manifestFile).split('\n').filter(Boolean);
}

// readPushHistory readies the clone to list a push's commits. A shallow one
// fetches the whole history, and the tags checkReleaseCommit reads; a push's
// commit (by name in commits) the history lacks throws PushOutsideHistory.
function readPushHistory(repoDir, remote, commits) {
  const git = gitIn(repoDir);
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true') {
    fetch(repoDir, `the history of ${remote}`, '--unshallow', remote);
    fetch(repoDir, `the tags of ${remote}`, remote, 'refs/tags/*:refs/tags/*');
  }
  for (const [name, revision] of Object.entries(commits)) {
    if (spawnSync('git', ['-C', repoDir, 'cat-file', '-e', `${revision}^{commit}`]).status !== 0) {
      throw new PushOutsideHistory(name, revision);
    }
  }
}

// checkReleaseCommit checks a release commit, the release PR's merge, after
// its release is tagged: its go.work.sum must hold the lines that the go.mod
// files its tags serve require. The release is what the merge changed in the
// manifest against its first parent, less the versions tagged on a commit it
// descends from (carried), which an earlier release commit holds to its own.
// A repository's first commit has no parent, so it releases its whole
// manifest. With paths, only their releases are checked.
export async function checkReleaseCommit(repoDir, commit, { manifestFile = DEFAULT_MANIFEST_FILE, paths } = {}) {
  const [sha, parent] = gitIn(repoDir)('rev-list', '--parents', '--max-count=1', `${commit}^{commit}`).trim().split(' ');
  const carried = release => taggedBefore(repoDir, release, sha);
  return { commit: sha, ...(await releaseSums(repoDir, sha, parent, { manifestFile, carried, paths })) };
}

// The go.work.sum lines a check found wrong, each removed line before each
// added one, as the checks print them.
export const sumLines = ({ add, remove }) => [...remove.map(line => `- ${line}`), ...add.map(line => `+ ${line}`)].join('\n');

// What a check's sums hold, in words: a workspace go.sum holds the rest.
export function heldSums({ sums, releases }) {
  const held = sums.filter(sum => sum.heldIn === undefined).length;
  return `the ${held} go.mod ${held === 1 ? 'checksum' : 'checksums'} its release of ${releases.length} ${releases.length === 1 ? 'module' : 'modules'} requires`;
}

// releasePullRequestVerdict reads checkReleasePullRequest's result, or with
// buildOnly checkReleaseBranchBuild's, as {ok, text}: the release PR is safe
// to merge at its head (or is release-please's build), or why not and what
// to do.
export function releasePullRequestVerdict(result, { remote, branch, releaseBranch, manifestFile = DEFAULT_MANIFEST_FILE, buildOnly = false }) {
  const at = `${releaseBranch} at ${result.head}, merged into ${remote}/${branch} at ${result.target}`;
  if (result.problem !== undefined) {
    return { ok: false, text: `release PR is not release-please's build: ${result.problem} (${at}). Rebuild it: push to ${branch}, or rerun the release-pr workflow` };
  }
  if (buildOnly) return { ok: true, text: `release PR: ${releaseBranch} at ${result.head} is release-please's build on ${result.base}` };
  if (result.stale) {
    return { ok: false, text: `release PR built from ${result.base}, ${branch} is at ${result.target}; wait for release-pr to rebuild it (${at})` };
  }
  if (result.releases.length === 0) {
    return { ok: false, text: `release PR releases nothing: the merge changes no version in ${manifestFile} (${at})` };
  }
  if (result.add.length > 0 || result.remove.length > 0) {
    return { ok: false, text: `release PR's merge does not hold in go.work.sum the go.mod checksums its release requires (${at}). Rebuild the release PR (push to ${branch}, or rerun the release-pr workflow) rather than editing it:\n${sumLines(result)}` };
  }
  return { ok: true, text: `go.work.sum: ${at}, holds ${heldSums(result)}; merge it with --match-head-commit ${result.head}` };
}

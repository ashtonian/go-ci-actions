// Checks the go.mod checksums a release requires in go.work.sum
// (docs/release-please.md, "go.work.sum"): the release PR's merge before it
// happens, from the release PR workflow and release-merge.mjs, and release
// commits' after release-please runs, from the release workflow.
//
//   node check-release-sums.mjs --pull-request [--build-only] [--repo owner/name] [--remote origin] [--branch <default branch>] [--manifest-file <file>]
//     [--release-workflow release-please.yml] [--ci-workflow ci.yml] [--ci-job ci]
//   node check-release-sums.mjs [--pushed <before>..<after> [--release-shas <json>]] [--release-commit <sha>…] [--manifest-file <file>]
import { parseArgs } from 'node:util';
import { CI_OPTIONS, ciVerdict, parseCiOptions } from './ci-verdict.mjs';
import { GITHUB_API_URL, githubApi } from './github-api.mjs';
import { annotation } from './outputs.mjs';
import {
  PushOutsideHistory, checkReleaseBranchBuild, checkReleaseCommit, checkReleasePullRequest, heldSums, parsePushed, parseReleaseShas,
  pushedReleaseCommits, releasePullRequestOptions, releasePullRequestVerdict, releaseTag, standingReleases, sumLines,
} from './release-sums.mjs';
import { DEFAULT_MANIFEST_FILE } from './release-files.mjs';

const USAGE = 'give --pull-request, or the release commits to check: --pushed <before>..<after>, --release-shas <json>, --release-commit <sha>';
const RELEASE_SHAS_USAGE = '--release-shas lists the commits release-please tagged for a push: give it with --pushed <before>..<after>, or check commits with --release-commit';

function parseOptions() {
  const { values } = parseArgs({
    options: {
      'pull-request': { type: 'boolean', default: false },
      'build-only': { type: 'boolean', default: false },
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY },
      'release-commit': { type: 'string', multiple: true, default: [] },
      pushed: { type: 'string' },
      'release-shas': { type: 'string' },
      ...CI_OPTIONS,
      remote: { type: 'string', default: 'origin' },
      // The release PR's target; the repository's default branch unless given.
      branch: { type: 'string' },
      checkout: { type: 'string', default: '.' },
      'manifest-file': { type: 'string', default: DEFAULT_MANIFEST_FILE },
    },
  });
  const releaseCommits = values['release-commit'].length > 0 || values.pushed !== undefined || values['release-shas'] !== undefined;
  if (values['pull-request'] === releaseCommits) throw new Error(USAGE);
  if (values['build-only'] && !values['pull-request']) throw new Error('--build-only checks the release PR: give it with --pull-request');
  if (values['pull-request'] && !/^[^/\s]+\/[^/\s]+$/.test(values.repo ?? '')) throw new Error(`--pull-request reads the release PR's commits from GitHub: give --repo owner/name, or set GITHUB_REPOSITORY (got ${JSON.stringify(values.repo)})`);
  values.ci = parseCiOptions(values);
  if (values.pushed !== undefined) values.pushed = parsePushed(values.pushed);
  const tagged = values['release-shas'];
  values['release-shas'] = parseReleaseShas(tagged);
  // release_shas is a push's release-please output; it comes with the push.
  if (tagged !== undefined && values.pushed === undefined) throw new Error(RELEASE_SHAS_USAGE);
  return values;
}

async function main() {
  const args = parseOptions();
  const fail = (text, title = 'go.work.sum') => {
    console.log(annotation('error', title, text));
    process.exitCode = 1;
  };

  if (args['pull-request']) {
    // Only this check needs release-please itself.
    const api = githubApi({ apiUrl: process.env.GITHUB_API_URL || GITHUB_API_URL, token: process.env.GITHUB_TOKEN });
    const options = await releasePullRequestOptions({ api, repository: args.repo, remote: args.remote, branch: args.branch, manifestFile: args['manifest-file'], env: process.env });
    const check = args['build-only'] ? checkReleaseBranchBuild : checkReleasePullRequest;
    const result = await check(args.checkout, options);
    const verdict = releasePullRequestVerdict(result, { ...options, buildOnly: args['build-only'] });
    if (!verdict.ok) return fail(verdict.text, 'release PR');
    console.log(verdict.text);
    if (!args['build-only']) await reportCi(api, args, options, result);
    return;
  }

  const pushed = args.pushed === undefined ? [] : pushedCommits(args);
  const createdBranch = args.pushed !== undefined && args.pushed.before === undefined;
  if (createdBranch) {
    console.log(`go.work.sum: the push created the branch at ${args.pushed.after}; checking the releases its ${args['manifest-file']} names, each at the commit that made it`);
  }
  // A commit named itself is checked whole, whatever the push's history says.
  const toCheck = new Map(pushed.map(({ commit, paths }) => [commit, paths]));
  for (const commit of [...args['release-shas'], ...args['release-commit']]) toCheck.set(commit, undefined);
  const results = [];
  for (const [commit, paths] of toCheck) {
    const result = await checkReleaseCommit(args.checkout, commit, { manifestFile: args['manifest-file'], paths });
    if (!results.some(seen => seen.commit === result.commit)) results.push(result);
  }
  if (results.length === 0) {
    const brought = createdBranch ? `the history at ${args.pushed.after} has` : `the push ${args.pushed.before}..${args.pushed.after} changed`;
    console.log(`go.work.sum: ${brought} no version in ${args['manifest-file']}, and release-please tagged no commit; nothing to check`);
  }
  for (const result of results) {
    if (result.releases.length === 0) {
      const tags = result.carried.map(releaseTag).join(', ');
      console.log(`go.work.sum: ${result.commit} releases nothing: ${tags === '' ? 'its manifest changes no version' : `the versions its manifest changes are tagged on commits it merges (${tags})`}`);
    } else if (result.add.length > 0 || result.remove.length > 0) {
      fail(`go.work.sum at ${result.commit} does not hold the go.mod checksums its release requires. Commit the change to go.work.sum on ${args.branch ?? 'the branch it released from'}; the tags stand:\n${sumLines(result)}`);
    } else {
      console.log(`go.work.sum at ${result.commit} holds ${heldSums(result)}`);
    }
  }
}

// reportCi says whether CI passed for the release PR the check passed, as
// release-merge.mjs will ask. It fails nothing: CI can still be running when
// the check runs, or run the check itself.
async function reportCi(api, args, options, { head, target }) {
  let text;
  try {
    const verdict = await ciVerdict(api, args.repo, { releasePr: 'the release PR', head, target, branch: options.branch, releaseBranch: options.releaseBranch, ...args.ci });
    if (verdict.passed) return console.log(verdict.text);
    text = verdict.text;
  } catch (err) {
    text = `whether CI passed for the release PR could not be read (${err.message})`;
  }
  console.log(annotation('warning', 'release PR', `${text}. release-merge.mjs merges it only once CI has passed`));
}

// pushedCommits lists the commits to check for a push as { commit, paths },
// paths those whose releases to check there, all when undefined.
function pushedCommits(args) {
  const push = { remote: args.remote, manifestFile: args['manifest-file'], ...args.pushed };
  try {
    if (push.before === undefined) return standingReleases(args.checkout, push);
    return pushedReleaseCommits(args.checkout, push).map(commit => ({ commit }));
  } catch (err) {
    if (err instanceof PushOutsideHistory) throw new Error(`${err.message}; check each release commit with --release-commit`);
    throw err;
  }
}

main().catch(err => {
  console.error(`check-release-sums failed: ${err.message ?? err}`);
  process.exitCode = 2;
});

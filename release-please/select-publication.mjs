// The release of a path a push's run publishes to npm, and those it refuses
// (publication.mjs), as the release workflow's sdk-release job's outputs:
// tag, the release tagged at the push's head or empty, and refusals, one
// line per refused release saying how to publish it with a dispatch of
// --workflow, the release workflow.
//
//   node select-publication.mjs --path <release path> --pushed <before>..<after> --workflow <file> [--release-shas <json>] [--manifest-file <file>]
//
// With --release-shas, the commits the run's release-please job tagged, a
// release among them at a commit before the push is refused unless a run of
// --workflow on that commit publishes it, read from the Actions API at
// GITHUB_API_URL with GITHUB_TOKEN (runs.mjs). So is the release that stands
// in the history a push created its branch with (an all-zero <before>).
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Output } from './outputs.mjs';
import { WORKFLOW_FILE, earlierPublication, earlierRefusal, isPrerelease, publication, refusal, unpublishedEarlier } from './publication.mjs';
import { DEFAULT_MANIFEST_FILE } from './release-files.mjs';
import { PushOutsideHistory, parsePushed, parseReleaseShas } from './release-sums.mjs';
import { actionsRuns } from './runs.mjs';

function parseOptions() {
  const { values } = parseArgs({
    options: {
      path: { type: 'string' },
      pushed: { type: 'string' },
      'release-shas': { type: 'string' },
      workflow: { type: 'string' },
      remote: { type: 'string', default: 'origin' },
      checkout: { type: 'string', default: '.' },
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY },
      'manifest-file': { type: 'string', default: DEFAULT_MANIFEST_FILE },
    },
  });
  if (!values.path || values.pushed === undefined || values.workflow === undefined) {
    throw new Error('give --path <release path>, --pushed <before>..<after> and --workflow <file>, the workflow whose runs publish the releases');
  }
  if (!values.repo) throw new Error('give --repo owner/name, or run under GitHub Actions');
  if (!WORKFLOW_FILE.test(values.workflow)) {
    throw new Error(`--workflow takes a workflow's file name, such as release-please.yml, not ${JSON.stringify(values.workflow)}`);
  }
  return { ...values, pushed: parsePushed(values.pushed), tagged: parseReleaseShas(values['release-shas']) };
}

async function main() {
  const args = parseOptions();
  let selected;
  try {
    selected = publication(args.checkout, { path: args.path, remote: args.remote, tagged: args.tagged, manifestFile: args['manifest-file'], ...args.pushed });
  } catch (err) {
    if (err instanceof PushOutsideHistory) throw new Error(`${err.message}; publish each ${args.path} release the push brought from its tag (docs/release-please/releasing.md, "Publication")`);
    throw err;
  }
  const { head, tag, refused, earlier, later } = selected;
  const createdBranch = args.pushed.before === undefined;
  if (createdBranch) console.log(`${args.path}: the push created the branch at ${head}; of the releases its history holds, only the one ${args['manifest-file']} names there is looked up`);
  console.log(tag === '' ? `${args.path}: no release is tagged at ${head}; nothing to publish` : `${args.path}: ${head} is tagged ${tag}; publish follows the push's ci`);
  for (const { tag: other, commit } of refused) {
    const why = isPrerelease(args.path, other) ? ', is a pre-release, and publication is stable-only' : " before the push's head, has no run of its own";
    console.log(`${args.path}: ${other}, tagged at ${commit}${why}; unpublished fails naming it`);
  }
  for (const { tag: other, commit } of later) console.log(`${args.path}: ${other}, tagged by this run at ${commit} after the push's head, is its own push's run's to publish`);

  const runsOf = actionsRuns({
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    token: process.env.GITHUB_TOKEN,
    repository: args.repo,
    workflow: args.workflow,
  });
  const settled = await earlierPublication(earlier, runsOf);
  const where = release => (createdBranch ? `tagged at ${release.commit} before the push's head` : `tagged by this run at ${release.commit} before the push`);
  for (const release of settled) {
    const publisher = release.runs?.find(run => run.publishes);
    if (publisher) console.log(`${args.path}: ${release.tag}, ${where(release)}, is run ${publisher.id}'s to publish (${publisher.state})`);
  }
  const unpublished = unpublishedEarlier(settled);
  for (const release of unpublished) console.log(`${args.path}: ${release.tag}, ${where(release)}, has no run that publishes it; unpublished fails naming it`);
  const refusals = [
    ...refused.map(release => refusal(release, { path: args.path, repository: args.repo, head, workflow: args.workflow })),
    ...unpublished.map(release => earlierRefusal(release, { repository: args.repo, workflow: args.workflow, createdBranch })),
  ];

  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const output = new Output(text => fs.appendFileSync(file, text));
  output.set('tag', tag);
  output.set('refusals', refusals.join('\n'));
}

try {
  await main();
} catch (err) {
  console.error(`select-publication failed: ${err.message ?? err}`);
  process.exitCode = 2;
}

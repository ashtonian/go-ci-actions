// Whether CI passed for what a release PR releases, read from GitHub's
// Actions API (docs/release-please.md, "Merging the release PR"). The release
// tags the tree of the release PR's head, so a run of the CI workflow there
// tested exactly that; main at the commit the release PR is built on differs
// from it by the version changes alone, and the release workflow runs CI
// there on every push.
import { HttpError } from './github-api.mjs';
import { WORKFLOW_FILE } from './publication.mjs';
import { commitRuns, runJobs } from './runs.mjs';

// The flags that name a repository's CI, at the documented workflows' names.
export const CI_OPTIONS = {
  'ci-workflow': { type: 'string', default: 'ci.yml' },
  'ci-job': { type: 'string', default: 'ci' },
  'release-workflow': { type: 'string', default: 'release-please.yml' },
};

export function parseCiOptions(values) {
  for (const name of ['ci-workflow', 'release-workflow']) {
    if (!WORKFLOW_FILE.test(values[name])) throw new Error(`--${name} takes a workflow's file name, such as ${CI_OPTIONS[name].default}, not ${JSON.stringify(values[name])}`);
  }
  if (values['ci-job'].trim() === '') throw new Error("--ci-job takes the name of the release workflow's job that runs CI, such as ci");
  return { ciWorkflow: values['ci-workflow'], ciJob: values['ci-job'], releaseWorkflow: values['release-workflow'] };
}

const FAILED = ['failure', 'timed_out', 'startup_failure'];
const inWords = state => state.replaceAll('_', ' ');

// ciVerdict returns {passed, text, remedy}: whether CI passed for releasePr
// (the release PR in words) at head, built on target, a commit of branch,
// which run says so, and what to do when none does. The newest run that says anything decides, on
// head first and on target when none on head does: a run that was cancelled or
// skipped says nothing. An answer that can't be read throws.
export async function ciVerdict(api, repository, { releasePr, head, target, branch, releaseBranch, ciWorkflow, ciJob, releaseWorkflow }) {
  const silent = [];
  const places = [
    { commit: head, at: 'its head', where: `its head ${head}` },
    { commit: target, at: 'its base', where: `its base ${target} on ${branch}` },
  ];
  for (const { commit, at, where } of places) {
    const runs = await ciRuns(api, repository, commit, { ciWorkflow, releaseWorkflow });
    for (const run of runs) {
      const { state, detail } = await runState(api, repository, run, { ciJob, releaseWorkflow });
      const what = run.workflow === releaseWorkflow ? `the ${ciJob} job of ${run.workflow} run ${run.id}` : `${run.workflow} run ${run.id}`;
      if (state === 'passed') return { passed: true, text: `CI passed for ${releasePr}: ${what} on ${where} (${run.html_url})` };
      if (state === 'running') {
        return { passed: false, text: `CI is still running for ${releasePr}: ${what} on ${where} ${detail} (${run.html_url})`, remedy: 'Wait for it, then run it again' };
      }
      if (state === 'failed') {
        return { passed: false, text: `CI failed for ${releasePr}: ${what} on ${where} ${detail} (${run.html_url})`, remedy: `Fix what failed on ${branch}, or rerun the run if the code was not at fault, then run it again` };
      }
      silent.push(`${what} on ${at} ${detail} (${run.html_url})`);
    }
  }
  const found = silent.length > 0 ? silent.join('; ') : `${ciWorkflow} ran on neither, nor did the ${ciJob} job of ${releaseWorkflow}`;
  return {
    passed: false,
    text: `no run shows CI passing for ${releasePr}, on its head ${head} or its base ${target} on ${branch}: ${found}`,
    remedy: `Run CI on what it releases with gh workflow run ${ciWorkflow} -R ${repository} --ref ${releaseBranch}, then run it again. If this repository names its CI otherwise, give --ci-workflow and --ci-job`,
  };
}

// The runs that can speak for commit, newest attempt first: the CI workflow's
// own, whatever started them, and the release workflow's.
async function ciRuns(api, repository, commit, { ciWorkflow, releaseWorkflow }) {
  const runs = [];
  for (const workflow of new Set([ciWorkflow, releaseWorkflow])) {
    const listed = await commitRuns(api, repository, workflow, commit).catch(err => {
      // A repository can run CI in its release workflow alone.
      if (workflow !== releaseWorkflow && err instanceof HttpError && err.status === 404) return [];
      throw err;
    });
    runs.push(...listed.map(run => ({ ...run, workflow })));
  }
  return runs.sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at));
}

// What a run says of its commit: {state, detail}, state 'passed', 'failed',
// 'running' or 'silent'. The release workflow's run is read by its CI job
// alone, since a failed publication fails the run without the code being
// wrong.
async function runState(api, repository, run, { ciJob, releaseWorkflow }) {
  if (run.status !== 'completed') return { state: 'running', detail: `is ${inWords(run.status)}` };
  if (run.workflow !== releaseWorkflow) {
    if (run.conclusion === 'success') return { state: 'passed' };
    if (FAILED.includes(run.conclusion)) return { state: 'failed', detail: `concluded ${inWords(run.conclusion)}` };
    return { state: 'silent', detail: `was ${inWords(run.conclusion)}` };
  }
  const jobs = (await runJobs(api, repository, run.id)).filter(job => isCiJob(job.name, ciJob));
  if (jobs.length === 0) return { state: 'silent', detail: 'did not run' };
  const failed = jobs.filter(job => FAILED.includes(job.conclusion));
  if (failed.length > 0) return { state: 'failed', detail: `failed in ${failed.map(job => job.name).join(', ')}` };
  // A job CI's own change scope leaves out is skipped in a run that passed.
  const other = jobs.find(job => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (other !== undefined) return { state: 'silent', detail: `was ${inWords(other.conclusion)}` };
  if (jobs.every(job => job.conclusion === 'skipped')) return { state: 'silent', detail: 'was skipped' };
  return { state: 'passed' };
}

// The jobs API names a called workflow's jobs "<job> / <its job>" and a
// matrix's "<job> (<values>)".
const isCiJob = (name, ciJob) => name === ciJob || name.startsWith(`${ciJob} / `) || name.startsWith(`${ciJob} (`);

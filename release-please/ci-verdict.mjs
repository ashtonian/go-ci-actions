// Whether CI passed on a merge release-merge.mjs staged, read from GitHub's
// API (docs/release-please/releasing.md, "CI on the staged merge"): the CI workflow's
// run on that commit, and every status check a push to the target branch
// must have passed. The staged merge is the commit that lands, so its checks
// are the release's, and a branch that requires them takes its push.
import { HttpError } from './github-api.mjs';
import { WORKFLOW_FILE } from './publication.mjs';
import { commitRuns } from './runs.mjs';

// The flag that names a repository's CI workflow, at the documented name.
export const CI_OPTIONS = {
  'ci-workflow': { type: 'string', default: 'ci.yml' },
};

export function parseCiOptions(values) {
  const name = values['ci-workflow'];
  if (!WORKFLOW_FILE.test(name)) throw new Error(`--ci-workflow takes a workflow's file name, such as ${CI_OPTIONS['ci-workflow'].default}, not ${JSON.stringify(name)}`);
  return { ciWorkflow: name };
}

const FAILED = ['failure', 'timed_out', 'startup_failure'];
// The conclusions GitHub takes for a required check.
const CHECK_PASSED = ['success', 'neutral', 'skipped'];
const inWords = state => state.replaceAll('_', ' ');
const PER_PAGE = 100;

// requiredChecks lists the status checks a push to branch must have passed,
// each {context, appId}, appId the GitHub App it must come from or undefined
// for any: those the branch's rulesets require (GET …/rules/branches/<branch>)
// and those its branch protection requires (GET …/branches/<branch>).
export async function requiredChecks(api, repository, branch) {
  const required = [];
  const add = (context, appId) => {
    if (typeof context !== 'string' || context === '') return;
    const id = Number.isInteger(appId) ? appId : undefined;
    if (!required.some(check => check.context === context && check.appId === id)) required.push({ context, appId: id });
  };
  const endpoint = `repos/${repository}/rules/branches/${branch}`;
  for (let page = 1; ; page++) {
    const query = { per_page: PER_PAGE, page };
    const rules = await api.get(endpoint, query);
    if (!Array.isArray(rules)) throw new Error(`GET ${api.url(endpoint, query)}: the answer is not a list`);
    for (const rule of rules) {
      if (rule?.type !== 'required_status_checks') continue;
      for (const check of rule.parameters?.required_status_checks ?? []) add(check?.context, check?.integration_id);
    }
    if (rules.length < PER_PAGE) break;
  }
  const protection = (await api.get(`repos/${repository}/branches/${branch}`))?.protection?.required_status_checks;
  if (protection !== undefined && protection.enforcement_level !== 'off') {
    // checks names each context with its app; contexts is the older list.
    const checks = Array.isArray(protection.checks) && protection.checks.length > 0
      ? protection.checks
      : (protection.contexts ?? []).map(context => ({ context }));
    for (const check of checks) add(check?.context, check?.app_id);
  }
  return required;
}

// ciVerdict returns {state, text}: whether CI passed on commit, state
// 'passed', 'failed' or 'pending', with what says so. CI passed once the
// newest run of ciWorkflow on commit that says anything passed and every
// check of required (requiredChecks) passed there; it failed once either
// failed; anything else, a run or check yet to start or finish included, is
// pending. An answer that can't be read throws.
export async function ciVerdict(api, repository, { commit, ciWorkflow, required }) {
  const states = [await workflowState(api, repository, commit, ciWorkflow)];
  if (required.length > 0) {
    const statuses = await commitStatuses(api, repository, commit);
    for (const check of required) states.push(await checkState(api, repository, commit, check, statuses));
  }
  const failed = states.filter(state => state.state === 'failed');
  if (failed.length > 0) return { state: 'failed', text: `CI failed on ${commit}: ${failed.map(state => state.text).join('; ')}` };
  const pending = states.filter(state => state.state === 'pending');
  if (pending.length > 0) return { state: 'pending', text: pending.map(state => state.text).join('; ') };
  const [run, ...checks] = states;
  const passedChecks = checks.length === 0 ? '' : `, with the required checks ${checks.map(state => state.text).join(', ')}`;
  return { state: 'passed', text: `CI passed on ${commit}: ${run.text}${passedChecks}` };
}

// What the newest run of workflow on commit that says anything says, newest
// attempt first: a run cancelled or skipped says nothing. A CI workflow
// GitHub does not know has no runs.
async function workflowState(api, repository, commit, workflow) {
  const runs = await commitRuns(api, repository, workflow, commit).catch(err => {
    if (err instanceof HttpError && err.status === 404) return [];
    throw err;
  });
  runs.sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at));
  const silent = [];
  for (const run of runs) {
    const what = `${workflow} run ${run.id} (${run.html_url})`;
    if (run.status !== 'completed') return { state: 'pending', text: `${workflow} run ${run.id} is ${inWords(run.status)} (${run.html_url})` };
    if (run.conclusion === 'success') return { state: 'passed', text: what };
    if (FAILED.includes(run.conclusion)) return { state: 'failed', text: `${workflow} run ${run.id} concluded ${inWords(run.conclusion)} (${run.html_url})` };
    silent.push(`run ${run.id} was ${inWords(run.conclusion)}`);
  }
  const said = silent.length > 0 ? `: ${silent.join(', ')}` : '';
  return { state: 'pending', text: `no run of ${workflow} on ${commit} says anything yet${said}` };
}

// The commit statuses on commit, the latest of each context.
async function commitStatuses(api, repository, commit) {
  const endpoint = `repos/${repository}/commits/${commit}/status`;
  const query = { per_page: PER_PAGE };
  const combined = await api.get(endpoint, query);
  if (!Array.isArray(combined?.statuses)) throw new Error(`GET ${api.url(endpoint, query)}: no statuses list`);
  return combined.statuses;
}

// What GitHub shows for required check {context, appId} on commit: its
// newest check run of that name, from that app when appId is given, else its
// commit status of that context, which no app id ties to an app.
async function checkState(api, repository, commit, { context, appId }, statuses) {
  const named = `'${context}'`;
  const endpoint = `repos/${repository}/commits/${commit}/check-runs`;
  const query = { check_name: context, filter: 'latest', per_page: PER_PAGE };
  const listed = await api.get(endpoint, query);
  if (!Array.isArray(listed?.check_runs)) throw new Error(`GET ${api.url(endpoint, query)}: no check_runs list`);
  const runs = listed.check_runs
    .filter(run => run?.name === context && (appId === undefined || run.app?.id === appId))
    .sort((a, b) => Date.parse(b.started_at ?? 0) - Date.parse(a.started_at ?? 0));
  const [run] = runs;
  if (run !== undefined) {
    if (run.status !== 'completed') return { state: 'pending', text: `${named} is ${inWords(run.status)} (${run.html_url})` };
    if (CHECK_PASSED.includes(run.conclusion)) return { state: 'passed', text: `${named} (${run.html_url})` };
    return { state: 'failed', text: `${named} concluded ${inWords(run.conclusion ?? 'without a conclusion')} (${run.html_url})` };
  }
  const status = appId === undefined ? statuses.find(item => item?.context === context) : undefined;
  if (status?.state === 'success') return { state: 'passed', text: `${named} (${status.target_url ?? 'a commit status'})` };
  if (status?.state === 'failure' || status?.state === 'error') return { state: 'failed', text: `${named} is ${status.state} (${status.target_url ?? 'a commit status'})` };
  if (status?.state === 'pending') return { state: 'pending', text: `${named} is pending (${status.target_url ?? 'a commit status'})` };
  const from = appId === undefined ? '' : ` from app ${appId}`;
  return { state: 'pending', text: `${named}${from} has not reported on ${commit}` };
}

'use strict';
const {setTimeout: pause} = require('node:timers/promises');
const API_TIMEOUT_MS = 10000;
const API_ATTEMPTS = 3;
// The wait before the second and the third attempt.
const RETRY_WAITS_MS = [1000, 2000];
// A server that asks for a longer wait is not waited for.
const MAX_RETRY_WAIT_MS = 10000;
// The answers GitHub gives when it, not the request, is at fault.
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_LOOKBACK = 50;
const JOBS_PER_PAGE = 100;
const MAX_JOB_PAGES = 10;
// The workflow file of the running workflow, from GITHUB_WORKFLOW_REF
// ("owner/repo/.github/workflows/nightly.yml@refs/heads/main").
function workflowFile(env) {
  const prefix = env.GITHUB_REPOSITORY + '/';
  const ref = env.GITHUB_WORKFLOW_REF || '';
  const file = ref.startsWith(prefix) ? ref.slice(prefix.length).split('@')[0] : '';
  if (!/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/.test(file)) {
    throw new Error('GITHUB_WORKFLOW_REF does not name a workflow of this repository');
  }
  return file.slice('.github/workflows/'.length);
}
function lookback(raw) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > MAX_LOOKBACK) {
    throw new Error('lookback must be a whole number from 1 through ' + MAX_LOOKBACK);
  }
  return value;
}
// A job named exactly, one of its matrix variants ("name (variant)"), or,
// for a job that calls a reusable workflow, any job it calls ("name / job").
function matches(job, names) {
  return names.some(name => job.name === name || job.name.startsWith(name + ' (') || job.name.startsWith(name + ' / '));
}
// Earlier completed runs, newest first, decide each name on its own: the
// first run on another commit ends the search, because the jobs then have
// something new to check; a run that skipped a name's jobs says nothing about
// it; otherwise the newest run that ran a name's jobs passed it only if each
// of them succeeded. A run that ran some of the names vouches for those only.
async function alreadyPassed({runs, sha, names, jobsOf}) {
  const results = {};
  const undecided = () => names.filter(name => !(name in results));
  let ended = 'no earlier run on ' + sha + ' within the lookback ran it';
  for (const run of runs) {
    if (run.head_sha !== sha) {
      ended = 'the commit changed since ' + run.html_url;
      break;
    }
    const jobs = await jobsOf(run);
    for (const name of undecided()) {
      const ran = jobs.filter(job => matches(job, [name]) && job.conclusion !== 'skipped');
      if (!ran.length) continue;
      results[name] = ran.every(job => job.conclusion === 'success')
        ? {passed: true, reason: 'passed on ' + sha + ' in ' + run.html_url}
        : {passed: false, reason: 'did not pass on ' + sha + ' in ' + run.html_url};
    }
    if (!undecided().length) break;
  }
  for (const name of undecided()) results[name] = {passed: false, reason: ended};
  const passed = names.every(name => results[name].passed);
  const reason = names.map(name => name + ': ' + results[name].reason).join('; ');
  return {passed, reason, passedJobs: names.filter(name => results[name].passed)};
}
// A run's jobs, each in its latest attempt, so a rerun that passed counts
// as passed.
async function latestJobs(get, run) {
  const jobs = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const data = await get('actions/runs/' + run.id + '/jobs',
      {filter: 'latest', per_page: String(JOBS_PER_PAGE), page: String(page)});
    const batch = data.jobs || [];
    jobs.push(...batch);
    if (batch.length < JOBS_PER_PAGE || jobs.length >= Number(data.total_count || 0)) return jobs;
  }
  throw new Error('run ' + run.id + ' has more than ' + MAX_JOB_PAGES * JOBS_PER_PAGE + ' jobs');
}
// Whether each job ID the run's jobs show passed, as lib/acceptance.py's
// job_results decides it: every job shown for the ID succeeded or was
// skipped, and at least one succeeded, so a skipped job, or a caller whose
// called jobs were all skipped, did not pass. patterns maps each job ID to
// the names GitHub shows for it (lib/scope.cjs workflowJobNames). A name two
// IDs could both show is evidence for neither: those IDs are absent.
function passedJobs(jobs, patterns) {
  const shown = new Map();
  const ambiguous = new Set();
  for (const job of jobs) {
    const owners = [...patterns].filter(([, pattern]) => showsAs(pattern, job.name || '')).map(([id]) => id);
    if (owners.length > 1) owners.forEach(id => ambiguous.add(id));
    if (owners.length === 1) shown.set(owners[0], [...(shown.get(owners[0]) || []), job.conclusion]);
  }
  const passed = new Map();
  for (const [id, conclusions] of shown) {
    if (ambiguous.has(id)) continue;
    passed.set(id, conclusions.every(c => c === 'success' || c === 'skipped') && conclusions.includes('success'));
  }
  return passed;
}
// A literal name shows as itself, a matrix variant or a called job
// (matches); a name holding an expression only by its literal prefix. A job
// of a workflow that is not read whole shows as nothing this can tell.
function showsAs(pattern, name) {
  if (pattern.literal !== undefined) return matches({name}, [pattern.literal]);
  if (pattern.prefix !== undefined) return name.startsWith(pattern.prefix);
  return false;
}
// One GET. A failure another attempt may cure carries retryAfter: the wait the
// server asked for in milliseconds, 0 when it named none.
async function request(url, path, token) {
  let response;
  try {
    response = await fetch(url, {
      headers: {Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: 'Bearer ' + token},
      // A redirect is answered as it is, an HTTP 3xx: it is not followed, and not a failure to retry.
      redirect: 'manual', signal: AbortSignal.timeout(API_TIMEOUT_MS)
    });
    if (response.ok) return await response.json();
  } catch (error) {
    // fetch calls every transport failure "fetch failed"; its cause says which.
    const cause = error.cause || {};
    throw Object.assign(new Error('GET ' + path + ': ' + (cause.code || cause.message || error.message)), {retryAfter: 0});
  }
  const failure = new Error('GET ' + path + ': HTTP ' + response.status);
  if (RETRY_STATUS.has(response.status)) {
    const seconds = response.headers.get('retry-after') || '';
    failure.retryAfter = /^\d+$/.test(seconds) ? Number(seconds) * 1000 : 0;
  }
  try {
    await response.body?.cancel();
  } catch {
    // The status is the answer; a body that cannot be discarded changes nothing.
  }
  throw failure;
}
// GET of a path of the repository's API. A request that fails in transit,
// times out or meets a 429 or 5xx is made API_ATTEMPTS times before the
// caller hears of it, since all the caller can then do is run everything.
function github(env, token, {sleep = pause, log = console.log} = {}) {
  const base = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '') + '/repos/' + env.GITHUB_REPOSITORY + '/';
  return async (path, query) => {
    const url = base + path + '?' + new URLSearchParams(query);
    for (let attempt = 1; ; attempt++) {
      try {
        return await request(url, path, token);
      } catch (error) {
        if (error.retryAfter === undefined || attempt === API_ATTEMPTS) throw error;
        const wait = Math.max(RETRY_WAITS_MS[attempt - 1], error.retryAfter);
        if (wait > MAX_RETRY_WAIT_MS) throw error;
        log(error.message + '; attempt ' + attempt + ' of ' + API_ATTEMPTS + ', retrying in ' + wait / 1000 + ' s');
        await sleep(wait);
      }
    }
  };
}
module.exports = {alreadyPassed, github, latestJobs, lookback, matches, passedJobs, showsAs, workflowFile};

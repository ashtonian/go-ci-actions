'use strict';
const SHA = /^[0-9a-f]{40}$/;
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
// Events whose successful runs on a branch make its head a base: a push ran
// the scope measured from an earlier base, a schedule ran everything. A
// workflow_dispatch can narrow its work through inputs the scope never sees
// (a fast-runner dispatch), so a green one proves nothing about the jobs it
// left out.
const TRUNK_EVENTS = new Set(['push', 'schedule']);


// A repository path glob as a RegExp. `**` as a whole segment spans any
// number of directories, `*` and `?` stay within one segment, and everything
// else is literal. Dot files match like any other file.
function globRegExp(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.startsWith('/') || pattern.endsWith('/') ||
      pattern.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('invalid path glob: ' + JSON.stringify(pattern));
  }
  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
      source += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    if (segment.includes('**')) throw new Error('** must be a whole path segment: ' + pattern);
    source += segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    if (!last) source += '/';
  });
  return new RegExp('^' + source + '$');
}
// A file matches a glob list when it matches one of its globs and none of
// its "!" globs, wherever they appear in the list, as dorny/paths-filter's
// some-with-excludes does. A list of only "!" globs is an error: it would
// match nothing.
function matcher(patterns, name = 'path globs') {
  const includes = [], excludes = [];
  for (const pattern of patterns) {
    if (typeof pattern === 'string' && pattern.startsWith('!')) excludes.push(globRegExp(pattern.slice(1)));
    else includes.push(globRegExp(pattern));
  }
  if (excludes.length && !includes.length) throw new Error(name + ' has "!" excludes but nothing to include');
  return file => includes.some(expression => expression.test(file)) && !excludes.some(expression => expression.test(file));
}
function lines(raw) {
  return (raw || '').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}
// A Go package pattern relative to the Go root, matched against package
// directories ("." or "./a/b"): "./..." is every package, "./a/..." is a and
// everything under it, and "." or "./a" names one package.
function goPattern(pattern) {
  const recursive = typeof pattern === 'string' && pattern.endsWith('/...');
  const dir = recursive ? pattern.slice(0, -'/...'.length) : pattern;
  if (typeof dir !== 'string' || !(dir === '.' || /^\.(\/[^/\s]+)+$/.test(dir)) ||
      dir.split('/').slice(1).some(segment => segment === '.' || segment === '..' || segment === '...')) {
    throw new Error('invalid Go package pattern: ' + JSON.stringify(pattern) + ' (use ./..., ./dir/..., ./dir or .)');
  }
  if (dir === '.') return recursive ? () => true : candidate => candidate === '.';
  return recursive ? candidate => candidate === dir || candidate.startsWith(dir + '/') : candidate => candidate === dir;
}
// The scope configuration: each job's inputs as path globs, Go package
// patterns or both ({"lint": {"go": ["./..."]}, "image": {"paths":
// ["Dockerfile"], "go": ["./cmd/app"]}}; an array is shorthand for paths),
// and the shared inputs whose change selects every job.
function parseConfig(rawJobs, rawShared) {
  let jobs;
  try { jobs = JSON.parse(rawJobs); }
  catch (error) { throw new Error('jobs must be a JSON object of job ID to inputs: ' + error.message); }
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) || !Object.keys(jobs).length) {
    throw new Error('jobs must be a JSON object naming at least one job');
  }
  const config = {jobs: [], shared: matcher(lines(rawShared), 'shared')};
  for (const [id, raw] of Object.entries(jobs)) {
    if (!JOB_ID.test(id)) throw new Error('invalid job ID: ' + JSON.stringify(id));
    const spec = Array.isArray(raw) ? {paths: raw} : raw;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) ||
        Object.keys(spec).some(key => !['paths', 'go', 'go-binaries'].includes(key))) {
      throw new Error('job ' + id + ' must be an array of path globs or an object with paths, go and go-binaries');
    }
    const paths = spec.paths || [], go = spec.go || [], binaries = spec['go-binaries'] || [];
    if (![paths, go, binaries].every(Array.isArray) || !paths.length && !go.length && !binaries.length) {
      throw new Error('job ' + id + ' needs at least one path glob, Go package pattern or Go binary');
    }
    // A job that tests built binaries checks them whole; one narrowed to
    // packages records which. A job doing both could not say what it ran.
    if (go.length && binaries.length) throw new Error('job ' + id + ' names both go and go-binaries');
    binaries.forEach(goPattern);
    config.jobs.push({id, paths: matcher(paths, 'job ' + id), go: go.map(goPattern), binaries,
      usesGo: go.length > 0 || binaries.length > 0});
  }
  return config;
}
// The revision this run's changes are measured from, or why it runs
// unscoped. A pull request is measured from the base its merge commit
// merges into; a push from the head of the last green run of the workflow
// on its branch, so a cancelled or failed push never drops changes.
// A scheduled run checks everything unless the last green scheduled run on
// the branch already did so on this commit. Those are runs of the workflow
// the schedule triggers (scheduledRuns), which calls this one when it is a
// reusable workflow; a push is measured from runs of this one (greenRuns).
//
// A run is green by green(run) (scheduledGreen for the scheduled runs), its
// conclusion by default; the caller judges it by named jobs instead
// (history-jobs). Each is asked newest first, only of the runs the other
// conditions keep, until one is green.
async function decideBase({eventName, payload, env, head, greenRuns, scheduledRuns = greenRuns, green = succeeded,
  scheduledGreen = green, fullLabel, forceFull}) {
  if (forceFull) return {full: true, reason: 'a full run was requested'};
  if (eventName === 'workflow_dispatch') return {full: true, reason: 'a workflow_dispatch run checks everything'};
  if (eventName === 'schedule') {
    const branch = (env.GITHUB_REF || '').replace(/^refs\/heads\//, '');
    const scheduled = run => String(run.id) !== env.GITHUB_RUN_ID && run.event === 'schedule' &&
      run.head_branch === branch && (run.head_repository || {}).full_name === env.GITHUB_REPOSITORY;
    const last = await newest(await scheduledRuns(branch), scheduled, scheduledGreen);
    if (last && last.head_sha === head.sha) {
      return {full: false, base: head.sha, reason: 'the last green scheduled run already checked ' + head.sha.slice(0, 12) + ', ' + last.html_url};
    }
    return {full: true, reason: 'a schedule run checks everything' + (last ? ' that changed since ' + last.html_url : '')};
  }
  if (eventName === 'pull_request') {
    const pull = payload.pull_request || {};
    if (fullLabel && (pull.labels || []).some(label => label && label.name === fullLabel)) {
      return {full: true, reason: 'the pull request is labelled ' + fullLabel};
    }
    const merges = head.parents.length === 2 && head.parents[1] === (pull.head || {}).sha;
    const base = merges ? head.parents[0] : (pull.base || {}).sha;
    if (!SHA.test(base || '')) return {full: true, reason: 'the pull request event names no base commit'};
    return {full: false, base, reason: 'changes the pull request merges into ' + base.slice(0, 12)};
  }
  if (eventName === 'merge_group') {
    const base = (payload.merge_group || {}).base_sha;
    if (!SHA.test(base || '')) return {full: true, reason: 'the merge group names no base commit'};
    return {full: false, base, reason: 'changes the merge group adds to ' + base.slice(0, 12)};
  }
  if (eventName !== 'push') return {full: true, reason: 'a ' + eventName + ' event has no base to compare with'};
  const ref = env.GITHUB_REF || '';
  if (!ref.startsWith('refs/heads/')) return {full: true, reason: 'a push of ' + ref + ' checks everything'};
  const branch = ref.slice('refs/heads/'.length);
  const trunk = run => String(run.id) !== env.GITHUB_RUN_ID && run.head_branch === branch &&
    TRUNK_EVENTS.has(run.event) && SHA.test(run.head_sha || '') &&
    (run.head_repository || {}).full_name === env.GITHUB_REPOSITORY;
  const last = await newest(await greenRuns(branch), trunk, green);
  if (!last) return {full: true, reason: 'no green run of this workflow on ' + branch + ' to compare with'};
  return {full: false, base: last.head_sha, reason: 'changes since the last green run on ' + branch + ', ' + last.html_url};
}
async function succeeded(run) {
  return run.conclusion === 'success';
}
async function newest(runs, keep, green) {
  for (const run of runs) {
    if (!keep(run)) continue;
    if (await green(run)) return run;
  }
  return undefined;
}
// The job IDs a workflow file defines: the keys indented one level under the
// top-level jobs mapping. A scope entry naming no job would leave that job
// never selected, so the caller refuses it.
function workflowJobs(text) {
  return new Set(workflowJobNames(text).keys());
}
// Each job ID a workflow file defines, with the names GitHub shows for its
// runs, as lib/workflow_outline.py's job_name_patterns reads them: the job
// ID, or its own name: key, as {literal}; a name holding an expression only
// by its literal prefix, and one the reader cannot read as any name at all,
// as {prefix}.
function workflowJobNames(text) {
  const jobs = new Map();
  let inJobs = false, indent = '', job = null, childIndent = null;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) { inJobs = /^jobs:\s*(#.*)?$/.test(line); indent = ''; job = null; continue; }
    if (!inJobs || !line.trim() || /^\s*#/.test(line)) continue;
    const match = /^(\s+)([A-Za-z_][A-Za-z0-9_-]*):\s*(#.*)?$/.exec(line);
    if (!indent && match) indent = match[1];
    if (match && match[1] === indent) {
      job = match[2];
      childIndent = null;
      jobs.set(job, {literal: job});
      continue;
    }
    const lead = /^ */.exec(line)[0];
    if (job === null || lead.length <= indent.length) continue;
    if (childIndent === null) childIndent = lead;
    if (lead !== childIndent) continue;
    const name = /^ +name:(?:\s+(.*))?$/.exec(line);
    if (name) jobs.set(job, namePattern(withoutComment(name[1] || '')));
  }
  return jobs;
}
function namePattern(raw) {
  const value = yamlScalar(raw);
  if (value === undefined) return {prefix: ''};
  const expression = value.indexOf('${{');
  if (expression >= 0) return {prefix: value.slice(0, expression)};
  return {literal: value};
}
// A line's text without its comment: a # after a space, outside quotes.
function withoutComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}
// A one-line scalar's value as YAML reads it, or undefined for a block
// scalar, flow collection, alias or tag, which this reader does not read.
function yamlScalar(raw) {
  if (!raw || /^[|>][-+0-9]*$/.test(raw) || '[{*&!|>'.includes(raw[0])) return undefined;
  if (raw[0] === '"') {
    try {
      const value = JSON.parse(raw);
      return typeof value === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  }
  if (raw[0] === "'") {
    if (raw.length < 2 || raw[raw.length - 1] !== "'") return undefined;
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  return raw;
}
// history-jobs: the history workflow's job IDs, one per line, whose jobs
// decide whether a run of it is green.
function historyJobs(raw) {
  const ids = lines(raw);
  const invalid = ids.filter(id => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id));
  if (invalid.length) throw new Error('history-jobs must name job IDs, one per line: ' + invalid.join(', '));
  return [...new Set(ids)];
}
// go-owners: a JSON object of path glob to the Go package directories
// (relative to the Go root, "." or "./a") that read matching files at run
// time. The result maps a repository path to those directories.
function parseOwners(raw) {
  if (!raw || !raw.trim()) return () => [];
  let owners;
  try { owners = JSON.parse(raw); }
  catch (error) { throw new Error('go-owners must be a JSON object of path glob to package directories: ' + error.message); }
  if (!owners || typeof owners !== 'object' || Array.isArray(owners)) {
    throw new Error('go-owners must be a JSON object of path glob to package directories');
  }
  const rules = Object.entries(owners).map(([glob, dirs]) => {
    if (!Array.isArray(dirs) || !dirs.length || dirs.some(dir => typeof dir !== 'string' || dir.endsWith('/...'))) {
      throw new Error('go-owners ' + glob + ' must name package directories such as "." or "./a"');
    }
    dirs.forEach(goPattern);
    return {test: globRegExp(glob), dirs};
  });
  return file => [...new Set(rules.filter(rule => rule.test.test(file)).flatMap(rule => rule.dirs))];
}
// The build configurations whose package graphs are loaded and unioned, so
// a package that builds only for one GOOS or tag set is still owned and its
// dependents found: every go-builds line with every go-tags line.
// go-builds lines are KEY=VALUE pairs from a fixed set of go environment
// keys, plus tags=a,b added to each tag set; none is the runner's own
// platform. go-tags lines are tag sets, "-" the empty one; none is no tags.
const BUILD_KEYS = new Set(['GOOS', 'GOARCH', 'GOARM', 'GOAMD64', 'GOARM64', 'CGO_ENABLED', 'GOEXPERIMENT', 'tags']);
function parseBuilds(rawBuilds, rawTags) {
  const tagList = value => value.split(/[\s,]+/).filter(Boolean);
  const platforms = lines(rawBuilds).map(line => {
    const platform = {env: {}, tags: []};
    for (const pair of line.split(/\s+/)) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_.,-]*)$/.exec(pair);
      if (!match || !BUILD_KEYS.has(match[1])) {
        throw new Error('go-builds: ' + JSON.stringify(pair) + ' is not one of ' + [...BUILD_KEYS].join(', ') + ' as KEY=VALUE');
      }
      if (match[1] === 'tags') platform.tags.push(...tagList(match[2]));
      else platform.env[match[1]] = match[2];
    }
    return platform;
  });
  const tagSets = lines(rawTags).map(line => {
    if (line === '-') return [];
    if (!/^[A-Za-z0-9_.,\s-]+$/.test(line)) throw new Error('go-tags: ' + JSON.stringify(line) + ' is not a tag set');
    return tagList(line);
  });
  const builds = [];
  for (const platform of platforms.length ? platforms : [{env: {}, tags: []}]) {
    for (const tags of tagSets.length ? tagSets : [[]]) {
      builds.push({env: platform.env, tags: [...new Set([...platform.tags, ...tags])]});
    }
  }
  return builds;
}
function describeBuild(build) {
  return [...Object.entries(build.env).map(([key, value]) => key + '=' + value),
    ...(build.tags.length ? ['tags=' + build.tags.join(',')] : [])].join(' ') || 'the runner platform';
}
// The jobs a change selects. A shared input selects every job, as does a
// full run; otherwise a job runs when one of its paths changed or one of
// its Go packages is affected (go is null when no job names packages).
// wide lists the selected jobs that check every package rather than the
// affected ones: a full run, a shared change, or one of the job's own paths
// (its configuration or scripts) changed.
function selectJobs(config, {full, files, go}) {
  const all = config.jobs.map(job => job.id);
  if (full) return {jobs: all, wide: all, why: {}};
  const shared = files.find(config.shared);
  if (shared) return {jobs: all, wide: all, why: {}, shared};
  const why = {}, wide = [];
  for (const job of config.jobs) {
    const file = files.find(job.paths);
    if (file) { why[job.id] = file; wide.push(job.id); continue; }
    if (!job.usesGo || !go) continue;
    if (go.full) { why[job.id] = 'every Go package (' + go.reason + ')'; continue; }
    if (job.binaries.length) {
      if ((go.binaries || {})[job.id]) why[job.id] = (go.binaries || {})[job.id];
      continue;
    }
    const dir = go.dirs.find(candidate => job.go.some(test => test(candidate)));
    if (dir) why[job.id] = 'Go package ' + dir;
  }
  return {jobs: all.filter(id => why[id]), wide, why};
}
// What each selected job checks, for acceptance to compare a push with the
// pull request it would reuse: the affected Go packages the job's patterns
// match, as import paths, or "all" for a job that checks everything (a full
// run, a shared change, its own paths, every Go package, a job testing
// built binaries, or a job without Go patterns, which the scope does not
// narrow). A job that narrows its
// work some other way supplies its own selection.
function jobSelections(config, selection, go) {
  const selections = {};
  for (const job of config.jobs) {
    if (!selection.jobs.includes(job.id)) continue;
    if (selection.wide.includes(job.id) || !job.go.length || !go || go.full) {
      selections[job.id] = 'all';
      continue;
    }
    selections[job.id] = go.packages.filter(pkg => job.go.some(test => test(pkg.dir))).map(pkg => pkg.importPath).sort();
  }
  return selections;
}
module.exports = {SHA, decideBase, describeBuild, globRegExp, goPattern, historyJobs, jobSelections, lines, matcher, parseBuilds,
  parseConfig, parseOwners, selectJobs, workflowJobNames, workflowJobs};

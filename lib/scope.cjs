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
// A workflow file's outline, read as lib/workflow_outline.py's parse reads it,
// line for line: the two decide the same question for scope and for
// acceptance, and test/fixtures/job-names.json holds them to one answer.
//
// A mapping entry's key, quoted or plain, and the text after its colon. A
// plain key starts with no YAML indicator, so a flow collection or an alias
// on a line of its own is not an entry. It ends at the first colon before a
// blank or the line's end, and holds a # only where none starts a comment
// (`c#`).
const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^ \t#"'{}[\],*&!|>@%`](?:[^: \t]|:(?![ \t]|$)|[ \t]+(?![ \t#]|:(?:[ \t]|$)))*)[ \t]*:(?:[ \t]+(.*))?$/s;
// A plain scalar that YAML 1.1 or 1.2 may read as something other than a
// string: a null, a boolean, a number, a timestamp or a merge key. It takes
// more than those forms (`1.2.3`): what it leaves is a string to both.
const NOT_STRING = /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|<<|=|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|[-+]?(?:[0-9]|\.[0-9])[0-9a-fA-FxXoO_.:eE+\-TtZz \t]*)$/;
const BLOCK_SCALAR = /^[|>][-+0-9]*$/;
// A node's anchor and tag, which come before its value or its key.
const PROPERTIES = /^(?:[&!][^ \t]*(?:[ \t]+|$))*/;
// A document marker alone or before a blank, or a directive.
const DOCUMENT = /^(?:(?:---|\.\.\.)(?:[ \t]|$)|%)/;
// The line breaks of every YAML version.
const LINE_BREAK = /\r\n|\r|\n/;
// What some parsers read as a line break and others as text, so that they lay
// a file that holds one out differently: a carriage return no line feed
// follows, and the line breaks of YAML 1.1 alone.
const BREAK_OR_TEXT = /\r(?!\n)|[\u0085\u2028\u2029]/;
const BYTE_ORDER_MARK = '\ufeff';
// YAML's white space: a space or a tab, and nothing else Unicode calls one.
const BLANK = ' \t';
// What a quoted scalar or a flow collection starts with.
const QUOTING = '"\'[{';
const FLOW_INDICATOR = ',[]{}';
// Where a flow collection's reading stands: a scalar may start, a plain one
// is being read, or one has ended.
const START = 'start';
const PLAIN = 'plain';
const AFTER = 'after';
function isBlank(ch) {
  return ch === ' ' || ch === '\t';
}
function unquote(value) {
  const quoted = value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'");
  return quoted ? value.slice(1, -1) : value;
}
function trimBlankEnd(text) {
  let end = text.length;
  while (end > 0 && isBlank(text[end - 1])) end--;
  return text.slice(0, end);
}
function trimBlank(text) {
  let start = 0;
  while (start < text.length && isBlank(text[start])) start++;
  return trimBlankEnd(text.slice(start));
}
function withoutProperties(text) {
  return text.slice(PROPERTIES.exec(text)[0].length);
}
// Reads one line of a quoted scalar or flow collection. quote is the quote
// the line starts inside, null for none; depth how many flow collections are
// open around it; mode where the reading stands. The result holds the three
// as the line leaves them, and where its comment starts: a # at its start or
// after a blank, outside quotes. A quote opens a scalar only where one may
// start: in a plain scalar it is text (`[don't, stop]`, `{at: 5 o'clock}`).
function scan(text, quote = null, depth = 0, mode = START) {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const following = i + 1 < text.length ? text[i + 1] : '';
    if (quote === "'") {
      if (ch === "'" && following === "'") i++;
      else if (ch === "'") [quote, mode] = [null, AFTER];
    } else if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') [quote, mode] = [null, AFTER];
    } else if (isBlank(ch)) {
      continue;
    } else if (ch === '#' && (i === 0 || isBlank(text[i - 1]))) {
      return {quote, depth, mode, end: i};
    } else if (ch === '[' || ch === '{') {
      [depth, mode] = [depth + 1, START];
    } else if (ch === ']' || ch === '}') {
      [depth, mode] = [Math.max(depth - 1, 0), AFTER];
    } else if (ch === ',') {
      mode = START;
    } else if (ch === ':' && (mode !== PLAIN || following === '' || isBlank(following) || FLOW_INDICATOR.includes(following))) {
      mode = START;
    } else if (mode === START && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (mode === START && (ch === '&' || ch === '!' || ch === '*')) {
      // An anchor or a tag comes before its value; an alias is one.
      while (i + 1 < text.length && !isBlank(text[i + 1]) && !FLOW_INDICATOR.includes(text[i + 1])) i++;
      mode = ch === '*' ? AFTER : START;
    } else if (mode === START && ch === '?' && (following === '' || isBlank(following))) {
      continue;
    } else {
      mode = PLAIN;
    }
  }
  return {quote, depth, mode, end: text.length};
}
// Where a plain value's comment starts: a # at its start or after a blank.
function comment(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '#' && (i === 0 || isBlank(text[i - 1]))) return i;
  }
  return text.length;
}
// A value as written after its key or dash. raw is it without its comment.
// state is how the line leaves a quoted scalar or flow collection, and null
// for any other value: only those two hold a # or run on by their own syntax.
function readValue(text) {
  const properties = PROPERTIES.exec(text)[0].length;
  const content = text.slice(properties);
  if (content !== '' && QUOTING.includes(content[0])) {
    const {quote, depth, mode, end} = scan(content);
    return {raw: trimBlankEnd(text.slice(0, properties + end)), state: {quote, depth, mode}};
  }
  return {raw: trimBlankEnd(text.slice(0, properties + comment(content))), state: null};
}
// Whether text starts with one of the indicators, before a blank or alone.
function isIndicator(text, indicators) {
  return text !== '' && indicators.includes(text[0]) && (text.length === 1 || isBlank(text[1]));
}
// KEY's match of a mapping entry's line. The key may carry an anchor or a tag.
// Null where a sequence's dash or an explicit entry's ? or : stands for the
// key: what follows is no plain key.
function readEntry(text) {
  const key = text[0] === '&' || text[0] === '!' ? withoutProperties(text) : text;
  if (isIndicator(key, '-?:')) return null;
  return KEY.exec(key);
}
function newNode(indent, key, raw, quoted = false) {
  return {indent, key, raw, quoted, content: withoutProperties(raw), children: [], opaque: false};
}
// Each mapping entry (key set) and sequence item (key null) as a node under
// the entry it is indented below. raw is its value as written, without its
// comment, and content is raw without its anchor and tag; quoted is whether
// the key is written in quotes. opaque is whether the outline shows less than
// the node holds: a value that runs past its line or starts below it, or a
// line under it that is no entry or item of its own. On the root it says the
// file is not one block mapping this reads whole.
//
// A node with a value has no block children, so the lines indented under it
// are the rest of that value, whatever they look like, and none is read as an
// entry. The file is left opaque at its root where a parser may lay it out
// another way than this does: a quoted scalar or flow collection still open
// where a line is indented no deeper, which some read as the rest of the
// value and some refuse; an explicit entry (`? key`); a value that starts
// with an indicator or holds an entry (`a: - b`, `a: b: c`); a line that is
// no entry, item or value this places; a value that starts below its key or
// dash after a comment in the first column, which the npm yaml parser reads
// as taking the lines after it, whatever their indent; a line break not every
// parser reads as one. Its lines are still read as entries, so that none of
// its keys is lost.
function outline(text) {
  const root = newNode(-1, null, '');
  const stack = [root];
  // The node whose value the lines under it continue, and how its quoted
  // scalar or flow collection stands (null for any other value).
  let holder = null;
  let state = null;
  let started = false;
  let ended = false;
  // Whether a comment started a line in the first column since the last entry or item.
  let flush = false;
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(1);
  const attach = node => {
    flush = false;
    for (;;) {
      const top = stack[stack.length - 1];
      if (top.indent < node.indent) break;
      // A sequence may sit at its key's own indent (`steps:` then `- run: x`).
      if (top.indent === node.indent && node.key === null && top.key !== null && !top.content) break;
      stack.pop();
    }
    stack[stack.length - 1].children.push(node);
    stack.push(node);
    return node;
  };
  // The value as written after its key or dash, or on the line below its key.
  const held = written => {
    const read = readValue(written);
    state = read.state;
    const content = withoutProperties(read.raw);
    // No value starts with an indicator or holds an entry: a parser that
    // takes one reads a collection here.
    if (isIndicator(content, '-?:') || readEntry(content)) root.opaque = true;
    return read.raw;
  };
  // Whether the line is the rest of the held value, not an entry.
  const continues = (body, indent) => {
    // A document marker ends a scalar that is the whole document.
    if (holder === root && indent === 0 && (body.startsWith('---') || body.startsWith('...')) && DOCUMENT.test(body)) return false;
    if (!body) return true;
    const {quote, depth} = state || {quote: null, depth: 0};
    if (quote === null && body.startsWith('#')) return true;
    const opened = quote !== null || depth > 0;
    // Every parser takes a collection's closing bracket at its key's indent.
    const closing = quote === null && depth === 1 && indent === holder.indent && (body[0] === ']' || body[0] === '}');
    if (indent > holder.indent || closing) {
      holder.opaque = true;
      if (opened) {
        const read = scan(body, state.quote, state.depth, state.mode);
        state = {quote: read.quote, depth: read.depth, mode: read.mode};
      }
      return true;
    }
    if (opened) root.opaque = true;
    return false;
  };
  if (BREAK_OR_TEXT.test(text)) root.opaque = true;
  for (const line of text.split(LINE_BREAK)) {
    let body = trimBlank(line);
    let indent = /^ */.exec(line)[0].length;
    if (holder !== null) {
      if (continues(body, indent)) continue;
      holder = null;
    }
    if (!body || body.startsWith('#')) {
      flush = flush || line.startsWith('#');
      continue;
    }
    if (indent === 0 && DOCUMENT.test(body)) {
      // One document is read. A `---` may start it and a `...` end it; any
      // other marker or directive means the file holds more.
      const alone = !readValue(body.slice(3)).raw;
      if (body.startsWith('---') && alone && !started && !root.children.length) started = true;
      else if (body.startsWith('...') && alone && !ended) ended = true;
      else root.opaque = true;
      continue;
    }
    if (ended) root.opaque = true;
    // A line may start several items (`- - a`): each but the last holds the next.
    while (isIndicator(body, '-')) {
      const content = trimBlank(body.slice(1));
      if (content && !isIndicator(content, '-?:') && !readEntry(content)) break;
      attach(newNode(indent, null, ''));
      indent += body.length - content.length;
      body = content;
    }
    if (!body) continue;
    if (isIndicator(body, '-')) {
      const node = attach(newNode(indent, null, held(trimBlank(body.slice(1)))));
      holder = node.content ? node : null;
      continue;
    }
    const explicit = isIndicator(body, '?:');
    const match = explicit ? null : readEntry(body);
    if (!match) {
      const owner = stack.findLast(node => node.indent < indent);
      // A value on a line below its key: the first line under a key that holds nothing yet.
      const first = !owner.children.length && !owner.content && !owner.opaque;
      owner.opaque = true;
      const content = withoutProperties(body);
      if (first && !explicit && content) {
        held(body);
        if (flush) root.opaque = true;
        holder = owner;
        continue;
      }
      // An anchor or a tag alone is its node's, whatever follows it. Any other
      // line this does not place may start what takes the lines after it.
      if (content) root.opaque = true;
      continue;
    }
    const key = yamlScalar(match[1]);
    const raw = held(match[2] || '');
    const node = attach(newNode(indent, key === undefined ? unquote(match[1]) : key, raw, match[1][0] === '"' || match[1][0] === "'"));
    // A key this does not read (a YAML escape JSON lacks) could be any key of its parent.
    if (key === undefined) stack[stack.length - 2].opaque = true;
    holder = node.content ? node : null;
  }
  return root;
}
// Whether the outline holds every job the file defines. It may not where it
// is opaque at its root, or a line among the jobs' keys is not read or is a
// merge key, which YAML 1.1 reads as the entries of another mapping: such a
// file may hold jobs the outline does not list. Nor does it where `jobs` or a
// job's ID is written twice: a parser takes the first, takes the last or
// refuses the file.
function readWhole(root) {
  const written = root.children.filter(node => node.key === 'jobs');
  if (root.opaque || !written.length) return !root.opaque;
  const jobs = written[0];
  const ids = jobs.children.filter(job => job.key !== null).map(job => job.key);
  return written.length === 1 && !jobs.opaque && !jobs.children.some(isMergeKey) && new Set(ids).size === ids.length;
}
function workflowReadWhole(text) {
  return readWhole(outline(text));
}
// Each job ID a workflow file defines, with the names GitHub shows for its
// runs: the job ID, or its own name: key, as {literal}; a name holding an
// expression only by its literal prefix, and one the reader cannot read as
// any name at all, as {prefix}. A job that is not a block mapping of its own
// lines (a flow mapping or an alias, on its key's line or under it) is one
// whose name is not read, and so is a name that runs past its line or is
// written twice; an anchor on the job's line leaves it a block. Where the
// outline does not hold every job (readWhole), the file may hold jobs this
// does not list, and every job it does list is {unknown}: no shown name is
// evidence for it.
function workflowJobNames(text) {
  const root = outline(text);
  const jobs = root.children.find(node => node.key === 'jobs');
  const names = new Map();
  const whole = readWhole(root);
  for (const job of jobs ? jobs.children : []) {
    if (job.key === null) continue;
    if (!whole) names.set(job.key, {unknown: true});
    else names.set(job.key, jobName(job));
  }
  return names;
}
// The key YAML 1.1 reads as the entries of another mapping, and YAML 1.2 as a
// key like any other.
const isMergeKey = node => node.key === '<<';
function jobName(job) {
  const names = job.children.filter(node => node.key === 'name');
  if (job.opaque || job.content || names.length > 1) return {prefix: ''};
  if (names.length) return names[0].opaque ? {prefix: ''} : namePattern(names[0].raw);
  // An ID is shown as written unless YAML may read it as something else, or
  // a merge key may give the job a name.
  const unread = !job.key || !job.quoted && NOT_STRING.test(job.key) || job.children.some(isMergeKey);
  return unread ? {prefix: ''} : {literal: job.key};
}
// What GitHub shows for a name that is empty, or that YAML may read as a
// null, a boolean, a number or a timestamp, is not known.
function namePattern(raw) {
  const value = yamlScalar(raw);
  const plain = raw[0] !== '"' && raw[0] !== "'";
  if (!value || plain && NOT_STRING.test(value)) return {prefix: ''};
  const expression = value.indexOf('${{');
  if (expression >= 0) return {prefix: value.slice(0, expression)};
  return {literal: value};
}
// A one-line scalar's value as YAML reads it, or undefined for a block
// scalar, flow collection, alias or tag, which this reader does not read.
function yamlScalar(raw) {
  if (!raw || BLOCK_SCALAR.test(raw) || '[{*&!|>'.includes(raw[0])) return undefined;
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
  parseConfig, parseOwners, selectJobs, workflowJobNames, workflowJobs, workflowReadWhole};

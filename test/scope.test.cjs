'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {decideBase, describeBuild, globRegExp, goPattern, historyJobs, jobSelections, matcher, parseBuilds, parseConfig, parseOwners,
  selectJobs, workflowJobNames, workflowJobs} = require('../lib/scope.cjs');
const {passedJobs, showsAs} = require('../lib/history.cjs');

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), H = 'd'.repeat(40);

test('globs: ** spans directories, * and ? stay in one segment, dots match', () => {
  const cases = [
    ['**/*.go', ['a.go', 'x/y/a.go', '.hidden/a.go'], ['a.go.txt', 'a.mod']],
    ['docs/**', ['docs/a.md', 'docs/x/y.png'], ['docs', 'README.md', 'x/docs/a.md']],
    ['a/**/b', ['a/b', 'a/x/b', 'a/x/y/b'], ['a/xb', 'b']],
    ['go.work*', ['go.work', 'go.work.sum'], ['x/go.work']],
    ['.github/workflows/ci.yml', ['.github/workflows/ci.yml'], ['.github/workflows/ci.yaml']],
    ['cmd/?/main.go', ['cmd/a/main.go'], ['cmd/ab/main.go']],
    ['**', ['a', 'a/b/c'], []],
    ['a+b(c)[d].txt', ['a+b(c)[d].txt'], ['aab(c)d.txt']],
  ];
  for (const [pattern, yes, no] of cases) {
    const re = globRegExp(pattern);
    for (const file of yes) assert.ok(re.test(file), pattern + ' should match ' + file);
    for (const file of no) assert.ok(!re.test(file), pattern + ' should not match ' + file);
  }
  for (const bad of ['', '/abs', 'dir/', './a', 'a/../b', 'a//b', 'a**', 'x/**y', 7]) {
    assert.throws(() => globRegExp(bad), /glob|segment/, String(bad));
  }
});

test('a "!" glob excludes what the other globs include, wherever it appears', () => {
  // An app's scopes: app/** without its web app, docs, tests and testdata.
  const app = matcher(['app/**', '!app/web/**', '!**/*.md', '!**/*_test.go', '!**/testdata/**']);
  for (const file of ['app/main.go', 'app/pkg/x/y.go']) assert.ok(app(file), file);
  for (const file of ['app/web/app.ts', 'app/README.md', 'app/pkg/x_test.go', 'app/pkg/testdata/a.json', 'other/main.go']) {
    assert.ok(!app(file), file);
  }
  assert.ok(matcher(['!docs/**', '**'])('src/a.go'), 'order does not matter');
  assert.ok(!matcher(['!docs/**', '**'])('docs/a.md'));
  assert.throws(() => matcher(['!**/*.md'], 'job docs'), /job docs has "!" excludes but nothing to include/);
  assert.throws(() => matcher(['!/abs', 'a']), /glob/);
  const config = parseConfig(JSON.stringify({go: {paths: ['app/**', '!app/web/**'], go: ['./...']}}), '.github/**\n!.github/ISSUE_TEMPLATE/**\n');
  assert.ok(config.jobs[0].paths('app/a.go') && !config.jobs[0].paths('app/web/a.ts'));
  assert.ok(config.shared('.github/workflows/ci.yml') && !config.shared('.github/ISSUE_TEMPLATE/bug.md'));
  assert.throws(() => parseConfig(JSON.stringify({go: {paths: ['!app/web/**'], go: ['./...']}}), ''), /job go has "!" excludes/);
});

test('each selected job records what it checks', () => {
  const config = parseConfig(JSON.stringify({
    docs: ['docs/**'], test: {go: ['./...']}, image: {paths: ['Dockerfile'], go: ['./cmd/app']}, conformance: {go: ['./conformance/...']},
  }), '.github/**');
  const go = {full: false, reason: 'x', dirs: ['./a', './cmd/app'],
    packages: [{importPath: 'example.com/m/a', dir: './a'}, {importPath: 'example.com/m/cmd/app', dir: './cmd/app'}]};
  const files = ['docs/x.md', 'a/a.go'];
  assert.deepEqual(jobSelections(config, selectJobs(config, {full: false, files, go}), go),
    {docs: 'all', test: ['example.com/m/a', 'example.com/m/cmd/app'], image: ['example.com/m/cmd/app']});
  const own = selectJobs(config, {full: false, files: ['Dockerfile'], go: {...go, dirs: [], packages: []}});
  assert.deepEqual(jobSelections(config, own, {...go, dirs: [], packages: []}), {image: 'all'}, 'its own paths widen it');
  const everything = {full: true, reason: 'manifest', dirs: [], packages: []};
  assert.deepEqual(jobSelections(config, selectJobs(config, {full: false, files: ['a/a.go'], go: everything}), everything),
    {test: 'all', image: 'all', conformance: 'all'});
  assert.deepEqual(jobSelections(config, selectJobs(config, {full: true, files: [], go: null}), null),
    {docs: 'all', test: 'all', image: 'all', conformance: 'all'});
});

test('Go package patterns match package directories', () => {
  const all = goPattern('./...'), cmd = goPattern('./cmd/...'), one = goPattern('./cmd/app'), root = goPattern('.');
  assert.ok(all('.') && all('./x/y'));
  assert.ok(cmd('./cmd') && cmd('./cmd/app') && !cmd('./cmdx') && !cmd('.'));
  assert.ok(one('./cmd/app') && !one('./cmd/app/sub'));
  assert.ok(root('.') && !root('./a'));
  for (const bad of ['...', 'cmd/app', './', './a/../b', '/abs', './a b', '']) assert.throws(() => goPattern(bad), /Go package pattern/, bad);
});

test('the configuration is validated', () => {
  const config = parseConfig('{"lint": ["**/*.go"], "image": {"paths": ["Dockerfile"], "go": ["./cmd/app"]}, "test": {"go": ["./..."]}}',
    '# shared\n.github/workflows/ci.yml\n\nscripts/**\n');
  assert.deepEqual(config.jobs.map(job => [job.id, job.usesGo]), [['lint', false], ['image', true], ['test', true]]);
  assert.ok(config.shared('scripts/x.sh') && !config.shared('README.md'));
  assert.deepEqual(parseConfig('{"soak": {"paths": ["harness/**"], "go-binaries": ["./cmd/app"]}}', '').jobs[0].binaries, ['./cmd/app']);
  for (const raw of ['{"a": {"go": ["./..."], "go-binaries": ["./cmd/app"]}}', '{"a": {"go-binaries": ["cmd/app"]}}']) {
    assert.throws(() => parseConfig(raw, ''), Error, raw);
  }
  for (const raw of ['', '[]', '{}', 'nope', '{"bad id": ["a"]}', '{"a": []}', '{"a": {"paths": []}}',
    '{"a": {"other": ["x"]}}', '{"a": "x"}', '{"a": ["/abs"]}', '{"a": {"go": ["cmd"]}}']) {
    assert.throws(() => parseConfig(raw, ''), Error, raw);
  }
});

test('the job IDs of a workflow file are its top-level jobs keys', () => {
  const text = ['name: ci', 'on:', '  push:', 'env:', '  lint: x', 'jobs:', '  # a comment', '  scope:', '    runs-on: x',
    '    steps:', '      - id: lint', '  test: # tests', '    needs: scope', '  build-and-scan:', 'other:', '  late:'].join('\n');
  assert.deepEqual([...workflowJobs(text)], ['scope', 'test', 'build-and-scan']);
  assert.deepEqual([...workflowJobs('jobs:\n    a:\n      b:\n    c:\n')], ['a', 'c']);
});

// test/fixtures/job-names.json states the job-name rules once, for this
// reader and for lib/workflow_outline.py and lib/acceptance.py.
const jobNames = require('./fixtures/job-names.json');

test('each job shows as its ID or its own name, an expression only by its literal prefix', () => {
  for (const {name, workflow, patterns} of jobNames.workflows) {
    for (const [ending, called] of [['\n', 'LF'], ['\r\n', 'CRLF']]) {
      const text = workflow.join(ending) + ending;
      assert.deepEqual(Object.fromEntries(workflowJobNames(text)), patterns, name + ', with ' + called + ' line ends');
      assert.deepEqual([...workflowJobs(text)], Object.keys(patterns), name + ', with ' + called + ' line ends');
    }
  }
  assert.deepEqual(historyJobs('ci\n\n# a comment\nci\nsdk-release\n'), ['ci', 'sdk-release']);
  assert.deepEqual(historyJobs(''), []);
  assert.throws(() => historyJobs('ci, publish'), /history-jobs must name job IDs, one per line: ci, publish/);
});

test('a name shows a job as itself, a matrix variant or a called job, a prefix as whatever starts with it', () => {
  for (const {pattern, shown, other} of jobNames.shows) {
    for (const name of shown) assert.ok(showsAs(pattern, name), JSON.stringify(pattern) + ' shows ' + name);
    for (const name of other) assert.ok(!showsAs(pattern, name), JSON.stringify(pattern) + ' does not show ' + name);
  }
});

test('a job ID passed when every job shown for it succeeded or was skipped and one succeeded', () => {
  for (const {name, patterns, jobs, passed} of jobNames.results) {
    assert.deepEqual(Object.fromEntries(passedJobs(jobs, new Map(Object.entries(patterns)))), passed, name);
  }
});

test('the build configurations are every go-builds line with every go-tags tag set', () => {
  assert.deepEqual(parseBuilds('', 'conformance e2e smoke'), [{env: {}, tags: ['conformance', 'e2e', 'smoke']}],
    'one go-tags line is one tag set');
  assert.deepEqual(parseBuilds('', ''), [{env: {}, tags: []}]);
  const builds = parseBuilds('# platforms\nGOOS=linux GOARCH=amd64\nGOOS=windows tags=slow\n', '-\nunit\nunit,integration\n');
  assert.deepEqual(builds, [
    {env: {GOOS: 'linux', GOARCH: 'amd64'}, tags: []},
    {env: {GOOS: 'linux', GOARCH: 'amd64'}, tags: ['unit']},
    {env: {GOOS: 'linux', GOARCH: 'amd64'}, tags: ['unit', 'integration']},
    {env: {GOOS: 'windows'}, tags: ['slow']},
    {env: {GOOS: 'windows'}, tags: ['slow', 'unit']},
    {env: {GOOS: 'windows'}, tags: ['slow', 'unit', 'integration']},
  ]);
  assert.equal(describeBuild(builds[5]), 'GOOS=windows tags=slow,unit,integration');
  assert.equal(describeBuild({env: {}, tags: []}), 'the runner platform');
  for (const bad of ['GOFLAGS=-mod=mod', 'GOOS', 'goos=linux', 'GOOS=linux;rm', 'PATH=/tmp']) {
    assert.throws(() => parseBuilds(bad, ''), /go-builds/, bad);
  }
  assert.throws(() => parseBuilds('', 'unit;rm'), /go-tags/);
});

test('go-owners maps globs to the packages that read them', () => {
  const owners = parseOwners('{"docs/*.md": [".", "./examples/readme"], "README.md": ["./examples/readme"]}');
  assert.deepEqual(owners('docs/guide.md'), ['.', './examples/readme']);
  assert.deepEqual(owners('README.md'), ['./examples/readme']);
  assert.deepEqual(owners('docs/x/y.md'), []);
  assert.deepEqual(parseOwners('')('a'), []);
  for (const raw of ['[]', 'x', '{"a": []}', '{"a": ["./..."]}', '{"a": ["dir"]}', '{"/a": ["."]}', '{"a": "."}']) {
    assert.throws(() => parseOwners(raw), Error, raw);
  }
});

const env = {GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_REF: 'refs/heads/main'};
const greenRun = (id, fields = {}) => ({id, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: A,
  head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/' + id, ...fields});
function base(eventName, payload = {}, fields = {}) {
  return decideBase({eventName, payload, env: {...env, ...fields.env}, head: fields.head || {sha: H, parents: [B]},
    greenRuns: fields.greenRuns || (async () => { throw new Error('history must not be read'); }),
    fullLabel: 'full-ci', forceFull: fields.forceFull || false});
}

test('a pull request is measured from the base its merge commit merges into', async () => {
  const pull = {pull_request: {head: {sha: C}, base: {sha: A}, labels: [{name: 'docs'}]}};
  assert.deepEqual(await base('pull_request', pull, {head: {sha: H, parents: [B, C]}}),
    {full: false, base: B, reason: 'changes the pull request merges into ' + B.slice(0, 12)});
  // A checkout of the head instead of the merge falls back to the event's base:
  // a superset of the change, never less.
  assert.equal((await base('pull_request', pull, {head: {sha: C, parents: [A]}})).base, A);
  const labelled = {pull_request: {...pull.pull_request, labels: [{name: 'full-ci'}]}};
  assert.equal((await base('pull_request', labelled, {head: {sha: H, parents: [B, C]}})).full, true);
  assert.equal((await base('pull_request', {pull_request: {head: {sha: C}}}, {head: {sha: C, parents: [A]}})).full, true);
});

test('a push is measured from the newest green run on its branch', async () => {
  const runs = [
    greenRun(9, {head_sha: C}),
    greenRun(8, {head_branch: 'other'}),
    greenRun(7, {event: 'pull_request'}),
    greenRun(6, {head_repository: {full_name: 'fork/r'}}),
    greenRun(5, {conclusion: 'failure'}),
    greenRun(51, {event: 'workflow_dispatch'}),
    greenRun(52, {event: 'merge_group'}),
    greenRun(4, {head_sha: B, event: 'schedule'}),
    greenRun(3),
  ];
  let asked;
  const result = await base('push', {}, {greenRuns: async branch => { asked = branch; return runs; }});
  assert.equal(asked, 'main');
  assert.equal(result.full, false);
  assert.equal(result.base, B, 'the current run, other branches, pull requests, forks, failures and dispatched runs are passed over');
  assert.match(result.reason, /runs\/4$/);
  assert.equal((await base('push', {}, {greenRuns: async () => []})).full, true);
  assert.equal((await base('push', {}, {env: {GITHUB_REF: 'refs/tags/v1'}})).full, true);
});

test('a push is measured from the newest run its green judge passes, asking only of the runs that qualify', async () => {
  const runs = [
    greenRun(9, {head_sha: C}),
    greenRun(8, {head_branch: 'other', conclusion: 'failure'}),
    greenRun(7, {conclusion: 'failure'}),
    greenRun(6, {conclusion: 'cancelled', head_sha: B}),
    greenRun(5),
  ];
  const asked = [];
  const result = await decideBase({eventName: 'push', payload: {}, env, head: {sha: H, parents: [B]}, fullLabel: '',
    greenRuns: async () => runs, green: async run => { asked.push(run.id); return run.id === 6; }});
  assert.deepEqual([result.full, result.base], [false, B], 'the judge, not the conclusion, decides');
  assert.deepEqual(asked, [7, 6], 'the current run and other branches are never judged; the search stops at the first green run');
  // A schedule calling this workflow is judged by scheduledGreen.
  const called = await decideBase({eventName: 'schedule', payload: {}, env, head: {sha: H, parents: [B]}, fullLabel: '',
    greenRuns: async () => [], green: async () => false,
    scheduledRuns: async () => [greenRun(5, {event: 'schedule', head_sha: H, conclusion: 'failure'})],
    scheduledGreen: async () => true});
  assert.deepEqual([called.full, called.base], [false, H]);
});

test('scheduled, dispatched and requested runs check everything', async () => {
  for (const name of ['workflow_dispatch', 'release']) assert.equal((await base(name)).full, true, name);
  assert.equal((await base('schedule', {}, {greenRuns: async () => []})).full, true);
  assert.equal((await base('push', {}, {forceFull: true})).full, true);
  assert.deepEqual(await base('merge_group', {merge_group: {base_sha: A}}),
    {full: false, base: A, reason: 'changes the merge group adds to ' + A.slice(0, 12)});
});

test('a scheduled run skips a commit the last green scheduled run checked', async () => {
  const runs = [greenRun(9, {event: 'schedule', head_sha: H}), greenRun(8, {head_sha: H}),
    greenRun(7, {event: 'schedule', head_sha: H, head_repository: {full_name: 'fork/r'}}), greenRun(6, {event: 'schedule'})];
  const moved = await base('schedule', {}, {greenRuns: async () => runs});
  assert.equal(moved.full, true, 'the current run, pushes and forks are passed over');
  assert.match(moved.reason, /changed since .*runs\/6$/);
  const same = await base('schedule', {}, {greenRuns: async () => [greenRun(5, {event: 'schedule', head_sha: H})]});
  assert.deepEqual([same.full, same.base], [false, H]);
  assert.equal((await base('schedule', {}, {forceFull: true})).full, true);
  // A schedule that calls this workflow is judged by the caller's runs.
  const called = await decideBase({eventName: 'schedule', payload: {}, env, head: {sha: H, parents: [B]}, fullLabel: '',
    greenRuns: async () => [], scheduledRuns: async () => [greenRun(5, {event: 'schedule', head_sha: H})]});
  assert.deepEqual([called.full, called.base], [false, H]);
});

test('jobs run when their paths change or their Go packages are affected', () => {
  const config = parseConfig(JSON.stringify({
    docs: ['docs/**'], lint: {go: ['./...']}, image: {paths: ['Dockerfile'], go: ['./cmd/app']}, conformance: {go: ['./conformance/...']},
  }), '.github/workflows/**');
  const go = dirs => ({full: false, reason: 'x', dirs});
  const pick = (files, goResult) => selectJobs(config, {full: false, files, go: goResult}).jobs;
  assert.deepEqual(pick(['docs/a.md'], go([])), ['docs']);
  assert.deepEqual(pick(['internal/x.go'], go(['./internal'])), ['lint']);
  assert.deepEqual(pick(['internal/x.go'], go(['./internal', './cmd/app'])), ['lint', 'image']);
  assert.deepEqual(pick(['Dockerfile'], go([])), ['image']);
  assert.deepEqual(pick(['conformance/a.go'], go(['./conformance/suite'])), ['lint', 'conformance']);
  assert.deepEqual(pick(['go.mod'], {full: true, reason: 'manifest', dirs: []}), ['lint', 'image', 'conformance']);
  assert.deepEqual(pick([], go([])), []);
  const shared = selectJobs(config, {full: false, files: ['.github/workflows/ci.yml'], go: go([])});
  assert.deepEqual([shared.jobs, shared.shared], [['docs', 'lint', 'image', 'conformance'], '.github/workflows/ci.yml']);
  assert.deepEqual(shared.wide, shared.jobs);
  const full = selectJobs(config, {full: true, files: [], go: null});
  assert.deepEqual([full.jobs, full.wide], [['docs', 'lint', 'image', 'conformance'], ['docs', 'lint', 'image', 'conformance']]);
  // A job's own paths are its configuration: they widen it to every package.
  const own = selectJobs(config, {full: false, files: ['Dockerfile', 'internal/x.go'], go: go(['./internal'])});
  assert.deepEqual([own.jobs, own.wide], [['lint', 'image'], ['image']]);
});

// The packaged action over a real repository, with a stub GitHub API serving
// the run history, as a child process so the stub keeps serving.
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const {execFile, execFileSync} = require('node:child_process');
function git(cwd, ...args) {
  // A throwaway fixture repository: no signing, a fixed identity.
  return execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false',
    '-c', 'init.defaultBranch=main', ...args], {cwd, encoding: 'utf8'}).trim();
}
function readCommandFile(file) {
  const values = {};
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^([^<]+)<<(.+)$/.exec(lines[i]);
    if (!match) continue;
    const body = [];
    while (lines[++i] !== match[2]) body.push(lines[i]);
    values[match[1]] = body.join('\n');
  }
  return values;
}
// Writes each file; null content removes it.
function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) {
      fs.rmSync(path.join(root, name));
      continue;
    }
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), content);
  }
}
// origin holds main (base, optionally a later commit, then the merge) and a
// feature branch off base; the checkout is a depth-1 clone of the merge, as
// actions/checkout leaves it, so the action must fetch the base itself.
function repository(t, files = {'README.md': 'base\n', 'docs/guide.md': 'guide\n', 'Dockerfile': 'FROM scratch\n'},
  change = {'docs/guide.md': 'changed\n'}, mainChange = null) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'go-ci-scope-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  write(origin, {'.github/workflows/ci.yml': 'on: push\njobs:\n  docs:\n  image:\n  test:\n', ...files});
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'base');
  const base = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', '-b', 'feature');
  write(origin, change);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'change');
  const head = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', 'main');
  if (mainChange) {
    write(origin, mainChange);
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'main moved');
  }
  const parent = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
  const merge = git(origin, 'rev-parse', 'HEAD');
  const workspace = path.join(root, 'workspace');
  git(root, 'clone', '-q', '--depth=1', 'file://' + origin, workspace);
  return {root, workspace, base, parent, head, merge};
}
async function runScope(t, repo, {event, payload, inputs = {}, routes = {}}) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://stub');
    requests.push({path: url.pathname, query: Object.fromEntries(url.searchParams)});
    // A route answers by path, or by a function of the query where one path
    // serves several lookups.
    const route = routes[url.pathname];
    const body = typeof route === 'function' ? route(Object.fromEntries(url.searchParams)) : route;
    response.statusCode = body ? 200 : 404;
    response.end(body ? JSON.stringify(body) : '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const eventPath = path.join(repo.root, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify(payload));
  const outputFile = path.join(repo.root, 'output-' + requests.length + '-' + Date.now());
  const childEnv = {PATH: process.env.PATH, HOME: process.env.HOME, GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local',
    GOCACHE: process.env.GOCACHE || path.join(repo.root, 'gocache'), GOPATH: process.env.GOPATH || path.join(repo.root, 'gopath'), GITHUB_API_URL: 'http://127.0.0.1:' + server.address().port,
    GITHUB_REPOSITORY: 'o/r', GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/heads/main', GITHUB_RUN_ID: '9',
    GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_REF: 'refs/heads/main', GITHUB_WORKSPACE: repo.workspace,
    GITHUB_OUTPUT: outputFile, RUNNER_TEMP: repo.root,
    INPUT_JOBS: JSON.stringify({docs: ['docs/**'], image: ['Dockerfile']}), INPUT_SHARED: '.github/**', INPUT_FULL: 'false',
    'INPUT_FULL-LABEL': 'full-ci', INPUT_LOOKBACK: '20', 'INPUT_GO-DIRECTORY': '.', INPUT_TOKEN: 'tok', ...inputs};
  const stdout = await new Promise((resolve, reject) => execFile(process.execPath, [path.join(__dirname, '../scope/index.cjs')],
    {cwd: repo.workspace, env: childEnv, encoding: 'utf8'},
    (error, out, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(out))));
  const outputs = readCommandFile(outputFile);
  // Whatever the run decided, outputs-file holds every other output as the step wrote it.
  const {'outputs-file': outputsFile, ...others} = outputs;
  assert.deepEqual(JSON.parse(fs.readFileSync(outputsFile, 'utf8')), others);
  assert.ok(others.jobs.startsWith('['), 'the outputs include jobs');
  return {stdout, requests, outputs};
}

test('packaged action scopes a pull request merge, fetching its base', async t => {
  const repo = repository(t);
  const {outputs, requests} = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}}});
  assert.deepEqual(requests, [], 'a pull request reads no run history');
  assert.equal(outputs.full, 'false');
  assert.equal(outputs.base, repo.base);
  assert.deepEqual(JSON.parse(outputs.jobs), ['docs']);
  assert.equal(fs.readFileSync(outputs.files, 'utf8'), 'docs/guide.md\n');
  assert.equal(outputs['go-packages'], '{}');
});

test('packaged action scopes a push against the last green run', async t => {
  const repo = repository(t);
  const {outputs, requests} = await runScope(t, repo, {event: 'push', payload: {},
    routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: [
      {id: 8, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: repo.base,
        head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/8'}]}}});
  assert.deepEqual(requests[0].query, {branch: 'main', status: 'success', exclude_pull_requests: 'true', per_page: '20'});
  assert.equal(outputs.base, repo.base);
  assert.deepEqual(JSON.parse(outputs.jobs), ['docs']);
});

test('packaged action measures a push merge from its first parent too', async t => {
  // main moved (Dockerfile) after the feature branched; the last green run is
  // on base, before that, so the push needs image and docs while the pull
  // request, measured from the merge's first parent, selected docs only.
  const repo = repository(t, undefined, undefined, {'Dockerfile': 'FROM scratch\nUSER 1000\n'});
  const green = {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: [
    {id: 8, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: repo.base,
      head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/8'}]}};
  const {outputs} = await runScope(t, repo, {event: 'push', payload: {}, routes: green});
  assert.equal(outputs.base, repo.base);
  assert.deepEqual(JSON.parse(outputs.selections), {docs: 'all', image: 'all'});
  assert.deepEqual(JSON.parse(outputs['parent-selections']), {docs: 'all'});
  assert.equal(fs.readFileSync(outputs['parent-files'], 'utf8'), 'docs/guide.md\n');
  // A full push (no run history) still measures the parent.
  const full = await runScope(t, repo, {event: 'push', payload: {}});
  assert.equal(full.outputs.full, 'true');
  assert.deepEqual(JSON.parse(full.outputs['parent-selections']), {docs: 'all'});
  // Measured from the parent itself, the two are the same.
  const parent = await runScope(t, repo, {event: 'push', payload: {}, routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {
    workflow_runs: [{...green['/repos/o/r/actions/workflows/ci.yml/runs'].workflow_runs[0], head_sha: repo.parent}]}}});
  assert.equal(parent.outputs['parent-selections'], parent.outputs.selections);
  assert.equal(parent.outputs['parent-files'], parent.outputs.files);
  // A pull request has no parent selections.
  const pull = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.parent}, labels: []}}});
  assert.deepEqual([pull.outputs['parent-selections'], pull.outputs['parent-files']], ['', '']);
});

test('packaged action rebuilds the merge a pull request run checked before main moved', async t => {
  // The run (41) started after base and before the commit that moved main
  // (Dockerfile), so it checked the head merged into base. Between that tree
  // and the push's only the Dockerfile differs, which image reads.
  const repo = repository(t, undefined, undefined, {'Dockerfile': 'FROM scratch\nUSER 1000\n'});
  const origin = path.join(repo.root, 'origin');
  const ours = {repository: {full_name: 'o/r'}, head_repository: {full_name: 'o/r'}};
  const pullRun = {id: 41, event: 'pull_request', head_sha: repo.head, created_at: '2030-01-01T00:05:00Z',
    updated_at: '2030-01-01T00:20:00Z', ...ours};
  const routes = created => ({
    '/repos/o/r/actions/workflows/ci.yml/runs': query => ({workflow_runs: query.head_sha === repo.head
      ? [{...pullRun, created_at: created}, {...pullRun, id: 40, updated_at: '2030-01-01T00:06:00Z'}]
      : [{id: 8, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: repo.base, ...ours,
        html_url: 'https://github.com/o/r/actions/runs/8'}]}),
    ['/repos/o/r/git/commits/' + repo.parent]: {sha: repo.parent, parents: [{sha: repo.base}],
      committer: {date: '2030-01-01T00:10:00Z'}},
    ['/repos/o/r/git/commits/' + repo.base]: {sha: repo.base, parents: [], committer: {date: '2030-01-01T00:00:00Z'}},
    ['/repos/o/r/compare/' + repo.base + '...' + repo.head]: {merge_base_commit: {sha: repo.base}}});
  const {outputs, stdout} = await runScope(t, repo, {event: 'push', payload: {}, routes: routes(pullRun.created_at)});
  assert.deepEqual(JSON.parse(outputs.tested), {run: 41, base: repo.base, tree: git(origin, 'rev-parse', repo.head + '^{tree}')});
  assert.deepEqual(JSON.parse(outputs['tested-selections']), {image: 'all'});
  assert.equal(fs.readFileSync(outputs['tested-files'], 'utf8'), 'Dockerfile\n');
  assert.deepEqual(JSON.parse(outputs['tested-parent-selections']), {docs: 'all', image: 'all'});
  assert.equal(fs.readFileSync(outputs['tested-parent-files'], 'utf8'), 'Dockerfile\ndocs/guide.md\n');
  assert.match(stdout, /Tested merge: run 41 checked the head merged into [0-9a-f]{40} .*reaching image/);
  // A run created after main moved checked the merge into the push's parent:
  // the parent's selections already describe it.
  const current = await runScope(t, repo, {event: 'push', payload: {}, routes: routes('2030-01-01T00:15:00Z')});
  assert.deepEqual([current.outputs.tested, current.outputs['tested-selections']], ['', '']);
  assert.match(current.stdout, /Tested merge: run 41 merged the head into this push's parent/);
  // Without the lookups, nothing is rebuilt and the scope still answers.
  const unavailable = await runScope(t, repo, {event: 'push', payload: {}, routes: {
    '/repos/o/r/actions/workflows/ci.yml/runs': routes(pullRun.created_at)['/repos/o/r/actions/workflows/ci.yml/runs']}});
  assert.equal(unavailable.outputs.tested, '');
  assert.match(unavailable.stdout, /::notice::No tested merge: the merge the pull request checked is unavailable/);
  assert.deepEqual(JSON.parse(unavailable.outputs.jobs), ['docs', 'image']);
});

test('packaged action runs everything when it cannot decide', async t => {
  const repo = repository(t);
  const unavailable = await runScope(t, repo, {event: 'push', payload: {}});
  assert.equal(unavailable.outputs.full, 'true');
  assert.deepEqual(JSON.parse(unavailable.outputs.jobs), ['docs', 'image']);
  assert.match(unavailable.stdout, /::warning::run history unavailable/);
  const missing = await runScope(t, repo, {event: 'push', payload: {},
    routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: [
      {id: 8, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: 'e'.repeat(40),
        head_repository: {full_name: 'o/r'}, html_url: 'u'}]}}});
  assert.equal(missing.outputs.full, 'true', 'a base that cannot be fetched');
  assert.match(missing.outputs.reason, /diff against e+ is unavailable/);
  const scheduled = await runScope(t, repo, {event: 'schedule', payload: {},
    routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: []}}});
  assert.equal(scheduled.outputs.full, 'true');
  assert.equal(scheduled.outputs.files, '');
  const unchanged = await runScope(t, repo, {event: 'schedule', payload: {},
    routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: [
      {id: 8, conclusion: 'success', head_branch: 'main', event: 'schedule', head_sha: repo.merge,
        head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/8'}]}}});
  assert.deepEqual([unchanged.outputs.full, unchanged.outputs.jobs], ['false', '[]']);
  assert.match(unchanged.outputs.reason, /last green scheduled run already checked/);
});

test('packaged action narrows Go jobs to the affected packages', async t => {
  let go = true;
  try { execFileSync('go', ['version'], {stdio: 'ignore'}); } catch { go = false; }
  if (!go && !process.env.GITHUB_ACTIONS) return t.skip('go is not on PATH');
  const repo = repository(t, {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'a/a.go': 'package a\n',
    'b/b.go': 'package b\n\nimport _ "example.com/m/a"\n',
    'cmd/app/main.go': 'package main\n\nfunc main() {}\n',
    'docs/guide.md': 'guide\n',
  }, {'a/a.go': 'package a\n\nconst X = 1\n', 'docs/guide.md': 'changed\n'});
  const jobs = {test: {go: ['./...']}, image: {paths: ['Dockerfile'], go: ['./cmd/app']}, docs: ['docs/**']};
  const {outputs} = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}},
    inputs: {INPUT_JOBS: JSON.stringify(jobs), 'INPUT_GO-IGNORE': 'docs/**\n'}});
  assert.deepEqual(JSON.parse(outputs.jobs), ['test', 'docs']);
  assert.deepEqual(JSON.parse(outputs['wide-jobs']), ['docs']);
  assert.deepEqual(JSON.parse(outputs.selections), {test: ['example.com/m/a', 'example.com/m/b'], docs: 'all'});
  assert.deepEqual(JSON.parse(outputs['go-packages']), {'.': ['./a', './b']});
  assert.equal(outputs['go-args'], 'example.com/m/a example.com/m/b');
  const unignored = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}},
    inputs: {INPUT_JOBS: JSON.stringify(jobs)}});
  assert.deepEqual(JSON.parse(unignored.outputs.jobs), ['test', 'image', 'docs'], 'an unowned file affects every package');
  assert.deepEqual(JSON.parse(unignored.outputs['go-packages']), {'.': ['./...']});
  assert.equal(unignored.outputs['go-args'], 'example.com/m/...');
  assert.match(unignored.outputs['go-reason'], /no package owns docs\/guide\.md/);
});

test('packaged action refuses a job the workflow does not define', async t => {
  const repo = repository(t);
  await assert.rejects(runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}},
    inputs: {INPUT_JOBS: JSON.stringify({docs: ['docs/**'], lnit: ['**']})}}), /ci\.yml does not define: lnit/);
});

test('packaged action refuses no job of a workflow it does not read whole', async t => {
  // A job behind an explicit key is one the reader does not list.
  const repo = repository(t, {'README.md': 'base\n', 'docs/guide.md': 'guide\n',
    '.github/workflows/ci.yml': 'on: push\njobs:\n  docs:\n  ? hidden\n  : runs-on: ubuntu-latest\n'});
  const {outputs} = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}},
    inputs: {INPUT_JOBS: JSON.stringify({docs: ['docs/**'], hidden: ['docs/**'], other: ['Dockerfile']})}});
  assert.deepEqual(JSON.parse(outputs.jobs), ['docs', 'hidden']);
});

test('packaged action loads each go-builds configuration', async t => {
  let go = true;
  try { execFileSync('go', ['version'], {stdio: 'ignore'}); } catch { go = false; }
  if (!go && !process.env.GITHUB_ACTIONS) return t.skip('go is not on PATH');
  if (process.platform === 'win32') return t.skip('the host is the Windows configuration');
  const repo = repository(t, {'go.mod': 'module example.com/m\n\ngo 1.22\n', 'a/a.go': 'package a\n', 'w/w_windows.go': 'package w\n'},
    {'w/w_windows.go': 'package w\n\nconst X = 1\n'});
  const pull = {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}};
  const jobs = JSON.stringify({test: {go: ['./...']}});
  const host = await runScope(t, repo, {event: 'pull_request', payload: pull, inputs: {INPUT_JOBS: jobs}});
  assert.match(host.outputs['go-reason'], /no package owns w\/w_windows\.go/);
  const both = await runScope(t, repo, {event: 'pull_request', payload: pull,
    inputs: {INPUT_JOBS: jobs, 'INPUT_GO-BUILDS': '\nGOOS=windows GOARCH=amd64\n'}});
  assert.deepEqual(JSON.parse(both.outputs['go-packages']), {'.': ['./w']});
  assert.match(both.stdout, /Go package graph: GOOS=windows GOARCH=amd64/);
});

test('packaged action reads job IDs from jobs-workflow, history from workflow', async t => {
  const repo = repository(t, {'README.md': 'base\n', 'docs/guide.md': 'guide\n',
    '.github/workflows/_validation.yml': 'on: workflow_call\njobs:\n  lint:\n  test:\n'}, {'docs/guide.md': 'changed\n'});
  const pull = {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}};
  const jobs = JSON.stringify({lint: ['docs/**'], test: ['src/**']});
  // The caller (the running workflow, ci.yml here) does not define lint.
  await assert.rejects(runScope(t, repo, {event: 'pull_request', payload: pull, inputs: {INPUT_JOBS: jobs}}),
    /ci\.yml does not define: lint\n/);
  const {outputs} = await runScope(t, repo, {event: 'pull_request', payload: pull,
    inputs: {INPUT_JOBS: jobs, 'INPUT_JOBS-WORKFLOW': '_validation.yml'}});
  assert.deepEqual(JSON.parse(outputs.jobs), ['lint']);
  // A push still reads the caller's green runs.
  const push = await runScope(t, repo, {event: 'push', payload: {},
    inputs: {INPUT_JOBS: jobs, 'INPUT_JOBS-WORKFLOW': '_validation.yml'},
    routes: {'/repos/o/r/actions/workflows/ci.yml/runs': {workflow_runs: [
      {id: 8, conclusion: 'success', head_branch: 'main', event: 'push', head_sha: repo.base,
        head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/8'}]}}});
  assert.equal(push.outputs.base, repo.base);
  await assert.rejects(runScope(t, repo, {event: 'pull_request', payload: pull,
    inputs: {INPUT_JOBS: jobs, 'INPUT_JOBS-WORKFLOW': '../x.yml'}}), /jobs-workflow must be a file name/);
});

// release.yml is a pipeline on every push: it tags, calls ci.yml as ci, and
// publishes. With history-jobs: ci, its runs are green by ci's jobs alone.
const PIPELINE = ['on: push', 'jobs:', '  release:', '    runs-on: x', '  ci:', '    uses: ./.github/workflows/ci.yml',
  '  publish:', '    runs-on: x', ''].join('\n');
const pipelineRun = (fields = {}) => ({id: 8, status: 'completed', conclusion: 'failure', head_branch: 'main', event: 'push',
  head_repository: {full_name: 'o/r'}, html_url: 'https://github.com/o/r/actions/runs/8', ...fields});
const pipelineJobs = [
  {
    name: 'a run failed or cancelled by a job outside the named IDs while they passed',
    run: {conclusion: 'cancelled'},
    jobs: [['release', 'success'], ['ci / lint', 'success'], ['ci / test (go 1.26)', 'success'], ['ci / test (go 1.25)', 'success'],
      ['ci / image', 'skipped'], ['publish', 'failure']],
    green: true,
  },
  {
    name: 'a named job that failed',
    jobs: [['release', 'success'], ['ci / lint', 'success'], ['ci / test (go 1.25)', 'failure'], ['publish', 'skipped']],
    green: false,
  },
  {
    name: 'a named job that was cancelled',
    jobs: [['ci / lint', 'success'], ['ci / test (go 1.25)', 'cancelled']],
    green: false,
  },
  {
    name: 'a named caller job that was skipped, so none of its called jobs ran',
    run: {conclusion: 'success'},
    jobs: [['release', 'success'], ['ci', 'skipped'], ['publish', 'success']],
    green: false,
  },
  {
    name: 'a rerun attempt that passed, the run still failed by its publish',
    run: {run_attempt: 2},
    jobs: [['ci / lint', 'success'], ['ci / test (go 1.25)', 'success'], ['publish', 'failure']],
    green: true,
  },
  {
    name: 'a run still in progress',
    run: {status: 'in_progress', conclusion: null},
    jobs: [['ci / lint', 'success']],
    green: false,
  },
];
test('packaged action judges history runs by history-jobs', async t => {
  const repo = repository(t, {'README.md': 'base\n', 'docs/guide.md': 'guide\n', 'Dockerfile': 'FROM scratch\n',
    '.github/workflows/release.yml': PIPELINE});
  const inputs = {INPUT_WORKFLOW: 'release.yml', 'INPUT_JOBS-WORKFLOW': 'ci.yml', 'INPUT_HISTORY-JOBS': 'ci\n'};
  for (const {name, run, jobs, green} of pipelineJobs) {
    const {outputs, requests} = await runScope(t, repo, {event: 'push', payload: {}, inputs, routes: {
      '/repos/o/r/actions/workflows/release.yml/runs': {workflow_runs: [pipelineRun({head_sha: repo.base, ...run})]},
      '/repos/o/r/actions/runs/8/jobs': {total_count: jobs.length,
        jobs: jobs.map(([job, conclusion]) => ({name: job, conclusion}))},
    }});
    assert.equal(outputs.full, String(!green), name);
    assert.equal(outputs.base, green ? repo.base : '', name);
    assert.deepEqual(requests[0].query, {branch: 'main', status: 'completed', exclude_pull_requests: 'true', per_page: '20'}, name);
    const listed = requests.slice(1).map(request => [request.path, request.query]);
    const judged = run && run.status === 'in_progress' ? []
      : [['/repos/o/r/actions/runs/8/jobs', {filter: 'latest', per_page: '100', page: '1'}]];
    // The pull request runs that hold the receipts are jobs-workflow's, not the history's.
    const pullRuns = [['/repos/o/r/actions/workflows/ci.yml/runs', {head_sha: repo.head, per_page: '100'}]];
    assert.deepEqual(listed, [...judged, ...pullRuns], name);
  }
});

test('packaged action refuses a history job the history workflow does not define, and runs everything without its jobs', async t => {
  const repo = repository(t, {'README.md': 'base\n', 'docs/guide.md': 'guide\n', '.github/workflows/release.yml': PIPELINE});
  const inputs = {INPUT_WORKFLOW: 'release.yml', 'INPUT_JOBS-WORKFLOW': 'ci.yml'};
  await assert.rejects(runScope(t, repo, {event: 'push', payload: {}, inputs: {...inputs, 'INPUT_HISTORY-JOBS': 'ci\ntest\n'}}),
    /history-jobs names IDs release\.yml does not define: test\n/);
  // GitHub does not answer the jobs listing: as without any history.
  const {outputs, stdout} = await runScope(t, repo, {event: 'push', payload: {}, inputs: {...inputs, 'INPUT_HISTORY-JOBS': 'ci'},
    routes: {'/repos/o/r/actions/workflows/release.yml/runs': {workflow_runs: [pipelineRun({head_sha: repo.base})]}}});
  assert.equal(outputs.full, 'true');
  assert.match(stdout, /::warning::run history unavailable \(GET actions\/runs\/8\/jobs: HTTP 404\); every job runs/);
});

test('packaged action takes no run of a history workflow it does not read whole as green, and says so', async t => {
  // A job behind an explicit key is one the reader does not list.
  const repo = repository(t, {'README.md': 'base\n', 'docs/guide.md': 'guide\n',
    '.github/workflows/release.yml': PIPELINE + '  ? hidden\n  : runs-on: ubuntu-latest\n'});
  const inputs = {INPUT_WORKFLOW: 'release.yml', 'INPUT_JOBS-WORKFLOW': 'ci.yml', 'INPUT_HISTORY-JOBS': 'ci\n'};
  const {outputs, stdout} = await runScope(t, repo, {event: 'push', payload: {}, inputs, routes: {
    '/repos/o/r/actions/workflows/release.yml/runs': {workflow_runs: [pipelineRun({head_sha: repo.base})]},
    '/repos/o/r/actions/runs/8/jobs': {total_count: 1, jobs: [{name: 'ci / lint', conclusion: 'success'}]},
  }});
  assert.equal(outputs.full, 'true');
  assert.equal(outputs.base, '');
  assert.match(stdout, /::warning::release\.yml is not read whole \(see Job names in docs\/acceptance\.md\), so history-jobs takes no run of it as green\n/);
  // An ID the reader does not list may be the hidden job's: it is not refused.
  const unlisted = await runScope(t, repo, {event: 'push', payload: {}, inputs: {...inputs, 'INPUT_HISTORY-JOBS': 'ci\nhidden\n'}, routes: {
    '/repos/o/r/actions/workflows/release.yml/runs': {workflow_runs: [pipelineRun({head_sha: repo.base})]},
    '/repos/o/r/actions/runs/8/jobs': {total_count: 1, jobs: [{name: 'ci / lint', conclusion: 'success'}]},
  }});
  assert.equal(unlisted.outputs.full, 'true');
  assert.match(unlisted.stdout, /::warning::release\.yml is not read whole /);
});

test('packaged action works on a checkout in a subdirectory beside a replaced sibling', async t => {
  let go = true;
  try { execFileSync('go', ['version'], {stdio: 'ignore'}); } catch { go = false; }
  if (!go && !process.env.GITHUB_ACTIONS) return t.skip('go is not on PATH');
  // The repository at app/, and lib/ beside it, which its go.mod replaces.
  const checkout = repository(t, {
    'go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire example.com/lib v0.0.0\n\nreplace example.com/lib => ../lib\n',
    'a/a.go': 'package a\n\nimport _ "example.com/lib"\n',
    'b/b.go': 'package b\n\nimport _ "example.com/app/a"\n',
    'docs/guide.md': 'guide\n',
  }, {'a/a.go': 'package a\n\nimport _ "example.com/lib"\n\nconst X = 1\n'});
  const workspace = path.join(checkout.root, 'ws');
  fs.mkdirSync(workspace);
  fs.renameSync(checkout.workspace, path.join(workspace, 'app'));
  write(path.join(workspace, 'lib'), {'go.mod': 'module example.com/lib\n\ngo 1.22\n', 'lib.go': 'package lib\n'});
  const repo = {...checkout, workspace};
  const jobs = JSON.stringify({test: {go: ['./...']}, docs: ['docs/**']});
  const {outputs} = await runScope(t, repo, {event: 'pull_request',
    payload: {pull_request: {head: {sha: checkout.head}, base: {sha: checkout.base}, labels: []}},
    inputs: {INPUT_JOBS: jobs, INPUT_PATH: 'app', 'INPUT_GO-IGNORE': 'docs/**'}});
  assert.equal(outputs.base, checkout.base);
  assert.deepEqual(JSON.parse(outputs.jobs), ['test']);
  assert.deepEqual(JSON.parse(outputs['go-packages']), {'.': ['./a', './b']});
  assert.equal(fs.readFileSync(outputs.files, 'utf8'), 'a/a.go\n', 'paths relative to the checkout');
  await assert.rejects(runScope(t, repo, {event: 'pull_request', payload: {pull_request: {head: {sha: checkout.head}}},
    inputs: {INPUT_JOBS: jobs, INPUT_PATH: '../elsewhere'}}), /path must stay inside the workspace/);
});

test('packaged action selects a binary job only when the binary\'s build closure changed', async t => {
  let go = true;
  try { execFileSync('go', ['version'], {stdio: 'ignore'}); } catch { go = false; }
  if (!go && !process.env.GITHUB_ACTIONS) return t.skip('go is not on PATH');
  const files = {
    'go.mod': 'module example.com/m\n\ngo 1.22\n',
    'cmd/app/main.go': 'package main\n\nimport _ "example.com/m/pkg/foo"\n\nfunc main() {}\n',
    'pkg/foo/foo.go': 'package foo\n\nimport "embed"\n\n//go:embed assets\nvar Assets embed.FS\n',
    'pkg/foo/extra.go': 'package foo\n',
    'pkg/foo/assets/a.txt': 'a\n',
    'pkg/foo/assets/b.txt': 'b\n',
    'pkg/foo/foo_test.go': 'package foo\n\nimport "testing"\n\nfunc TestFoo(t *testing.T) {}\n',
    'pkg/foo/extra_test.go': 'package foo\n',
    'pkg/foo/testdata/case.txt': 'case\n',
    'pkg/bar/bar.go': 'package bar\n',
    'harness/run.sh': '#!/bin/sh\n',
    '.github/workflows/ci.yml': 'on: push\njobs:\n  test:\n  compliance:\n',
  };
  const jobs = JSON.stringify({test: {go: ['./...']}, compliance: {paths: ['harness/**'], 'go-binaries': ['./cmd/app']}});
  const cases = [
    [{'pkg/foo/foo_test.go': 'package foo\n\nimport "testing"\n\nfunc TestFoo(t *testing.T) { t.Log(1) }\n'}, ['test'], 'a test file'],
    [{'pkg/foo/testdata/case.txt': 'changed\n'}, ['test'], 'testdata'],
    [{'pkg/bar/bar.go': 'package bar\n\nconst X = 1\n'}, ['test'], 'a package the binary does not import'],
    [{'pkg/foo/extra.go': 'package foo\n\nconst X = 1\n'}, ['test', 'compliance'], 'a package the binary builds'],
    [{'pkg/foo/assets/a.txt': 'changed\n'}, ['test', 'compliance'], 'a file the binary embeds'],
    [{'harness/run.sh': '#!/bin/sh\nexit 0\n'}, ['compliance'], 'its own harness'],
    // A removed file is in none of go list's lists.
    [{'pkg/foo/extra.go': null}, ['test', 'compliance'], 'a removed source file of a package the binary builds'],
    [{'pkg/foo/assets/b.txt': null}, ['test', 'compliance'], 'a removed file the binary embedded'],
    [{'pkg/foo/extra_test.go': null}, ['test'], 'a removed test file'],
    // So is a file a build constraint excludes, which the build read until the change added the constraint.
    [{'pkg/foo/extra.go': '//go:build never\n\npackage foo\n'}, ['test', 'compliance'], 'a source file the change excludes from the build'],
    [{'cmd/app/default.pgo': 'profile\n'}, ['test', 'compliance'], 'the profile the binary builds with'],
  ];
  for (const [change, expected, name] of cases) {
    const repo = repository(t, files, change);
    const {outputs} = await runScope(t, repo, {event: 'pull_request',
      payload: {pull_request: {head: {sha: repo.head}, base: {sha: repo.base}, labels: []}},
      inputs: {INPUT_JOBS: jobs, 'INPUT_GO-IGNORE': 'harness/**'}});
    assert.deepEqual(JSON.parse(outputs.jobs), expected, name);
    if (expected.includes('compliance')) assert.equal(JSON.parse(outputs.selections).compliance, 'all', name);
  }
});

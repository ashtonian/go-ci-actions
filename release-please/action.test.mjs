import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMANDS, childEnv, inputsOf, installEnv, main, parseOutputs, plan } from './step.mjs';

const ACTION = fileURLToPath(new URL('action.mjs', import.meta.url));
const ACTION_YML = fileURLToPath(new URL('action.yml', import.meta.url));

// The inputs as action.yml's defaults give them, with overrides.
const DEFAULTS = {
  path: '.', 'config-file': 'release-please-config.json', 'manifest-file': '.release-please-manifest.json',
  token: 'run-token', 'check-token': 'run-token', 'merged-wait': '120', 'npm-registry': 'auto',
};
const inputs = overrides => inputsOf(Object.fromEntries(Object.entries({ ...DEFAULTS, ...overrides })
  .map(([name, value]) => [`INPUT_${name.replaceAll('-', '_').toUpperCase()}`, value])));
const BEFORE = 'b'.repeat(40);
const SHA = 'c'.repeat(40);
const PUSH = { GITHUB_EVENT_NAME: 'push', GITHUB_SHA: SHA, GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/release.yml@refs/heads/main' };
const pushEvent = () => ({ before: BEFORE });
const files = ['--config-file', 'release-please-config.json', '--manifest-file', '.release-please-manifest.json'];

test("action.yml passes every input the step reads, and declares every output a command gives", () => {
  const yml = fs.readFileSync(ACTION_YML, 'utf8');
  const section = (from, to) => yml.slice(yml.indexOf(`\n${from}:\n`), yml.indexOf(`\n${to}:\n`));
  const names = text => [...text.matchAll(/^ {2}([a-z-]+):$/gm)].map(match => match[1]).sort();
  const passed = [...yml.matchAll(/^ {8}INPUT_([A-Z_]+): \$\{\{ inputs\.([a-z-]+) \}\}$/gm)];
  for (const [, env, name] of passed) assert.equal(env, name.replaceAll('-', '_').toUpperCase());
  const read = Object.keys(inputs({ command: 'release' }));
  assert.deepEqual(passed.map(([, , name]) => name).sort(), [...read].sort());
  assert.deepEqual(names(section('inputs', 'outputs')), [...read, 'node-version'].sort());
  const given = [...new Set(Object.values(COMMANDS).flatMap(command => Object.values(command.outputs)))].sort();
  assert.deepEqual(names(section('outputs', 'runs')), given);
  for (const name of given) {
    assert.match(yml, new RegExp(`^ {4}value: \\$\\{\\{ steps\\.run\\.outputs\\.${name} \\}\\}$`, 'm'), name);
  }
});

test('each command runs its tools with the inputs it reads and the one token it needs', () => {
  const pullRequest = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' };
  const prEvent = () => ({ pull_request: { head: { sha: SHA }, body: 'BEGIN_COMMIT_OVERRIDE\nfix: x\nEND_COMMIT_OVERRIDE' } });
  const cases = [
    ['release', {}, PUSH, pushEvent, true, [
      { script: 'run.mjs', args: ['--skip-github-pull-request', '--checkout', '.', ...files, '--merged-wait', '120'], env: { GITHUB_TOKEN: 'run-token' } },
    ]],
    ['release-pr', { token: 'release-token', 'release-please-author': 'release-bot' }, {}, undefined, true, [
      { script: 'run.mjs', args: ['--skip-github-release', '--checkout', '.', ...files], env: { GITHUB_TOKEN: 'release-token' } },
      { script: 'check-release-sums.mjs', args: ['--pull-request', '--build-only', '--checkout', '.', '--manifest-file', '.release-please-manifest.json'], env: { GITHUB_TOKEN: 'run-token', RELEASE_PLEASE_AUTHOR: 'release-bot' } },
    ]],
    ['check-commits', {}, pullRequest, prEvent, true, [
      { script: 'check-commits.mjs', args: ['--base', 'origin/main', '--head', SHA, '--checkout', '.'], body: 'BEGIN_COMMIT_OVERRIDE\nfix: x\nEND_COMMIT_OVERRIDE' },
    ]],
    ['check-commits', { base: 'upstream/main', head: 'HEAD', body: 'notes\n' }, {}, undefined, true, [
      { script: 'check-commits.mjs', args: ['--base', 'upstream/main', '--head', 'HEAD', '--checkout', '.'], body: 'notes\n' },
    ]],
    ['check-config', { path: 'src', 'config-file': 'release.json' }, {}, undefined, true, [
      { script: 'check-config.mjs', args: ['--checkout', 'src', '--config-file', 'release.json', '--manifest-file', '.release-please-manifest.json'], env: {} },
    ]],
    ['check-release-sums', { 'release-shas': `["${SHA}"]` }, PUSH, pushEvent, false, [
      { script: 'check-release-sums.mjs', args: ['--pushed', `${BEFORE}..${SHA}`, '--release-shas', `["${SHA}"]`, '--checkout', '.', '--manifest-file', '.release-please-manifest.json'], env: {} },
    ]],
    ['select-publication', { 'release-path': 'core', pushed: 'a..b' }, PUSH, undefined, false, [
      { script: 'select-publication.mjs', args: ['--path', 'core', '--pushed', 'a..b', '--release-shas', '', '--workflow', 'release.yml', '--checkout', '.', '--manifest-file', '.release-please-manifest.json'], env: { GITHUB_TOKEN: 'run-token' } },
    ]],
    ['check-published', { 'release-path': 'core', package: '@scope/core', 'publish-result': 'skipped', workflow: 'publish.yml', registry: 'http://registry.example/' }, PUSH, undefined, false, [
      { script: 'check-published.mjs', args: ['--path', 'core', '--package', '@scope/core', '--commit', SHA, '--publish-result', 'skipped', '--workflow', 'publish.yml', '--registry', 'http://registry.example/', '--checkout', '.'], env: {} },
    ]],
    ['check-published', { 'release-path': 'core', package: '@scope/core', 'publish-result': 'success', commit: BEFORE }, PUSH, undefined, false, [
      { script: 'check-published.mjs', args: ['--path', 'core', '--package', '@scope/core', '--commit', BEFORE, '--publish-result', 'success', '--workflow', 'release.yml', '--registry', 'https://registry.npmjs.org/', '--checkout', '.'], env: {} },
    ]],
  ];
  for (const [command, overrides, env, event, install, steps] of cases) {
    const planned = plan(inputs({ command, ...overrides }), env, event ?? (() => assert.fail(`${command} read the event`)));
    assert.equal(planned.install, install, command);
    assert.deepEqual(planned.steps.map(({ when, ...step }) => step), steps, command);
  }
  const [, check] = plan(inputs({ command: 'release-pr' }), {}, undefined).steps;
  assert.equal(check.when({ prs_created: 'true' }), true);
  assert.equal(check.when({ prs_created: 'false' }), false);
});

test('a command refuses inputs it does not read, and runs without those it needs', () => {
  const cases = [
    [{ command: 'publish' }, {}, /^command takes release, release-pr, check-commits, check-config, check-release-sums, select-publication, check-published, not "publish"$/],
    [{ command: 'release', package: '@scope/core' }, PUSH, /^release reads no package; remove it$/],
    [{ command: 'check-config', pushed: 'a..b', workflow: 'x.yml' }, {}, /^check-config reads no pushed, workflow; remove them$/],
    [{ command: 'release', token: '' }, PUSH, /^release needs token$/],
    [{ command: 'check-commits' }, { GITHUB_EVENT_NAME: 'push' }, /^check-commits needs base$/],
    [{ command: 'check-release-sums' }, { GITHUB_EVENT_NAME: 'workflow_dispatch' }, /^check-release-sums needs pushed, <before>\.\.<after>, outside a push$/],
    [{ command: 'select-publication', pushed: 'a..b' }, PUSH, /^select-publication needs release-path$/],
    [{ command: 'select-publication', 'release-path': 'core', pushed: 'a..b' }, { GITHUB_EVENT_NAME: 'push' }, /^select-publication needs workflow$/],
    [{ command: 'check-published', 'release-path': 'core', package: 'p' }, PUSH, /^check-published needs publish-result$/],
  ];
  for (const [given, env, message] of cases) {
    assert.throws(() => plan(inputs(given), env, pushEvent), { message }, JSON.stringify(given));
  }
});

test("a tool sees what the tools read of the run's description and its network settings, and none of the job's secrets but the token its command gives it", () => {
  const env = {
    PATH: '/bin', HOME: '/home/runner', LC_ALL: 'C.UTF-8', TZ: 'UTC', https_proxy: 'http://proxy:3128', NODE_EXTRA_CA_CERTS: '/ca.pem', GIT_SSL_CAINFO: '/ca.pem',
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: 'https://api.github.com', GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql', GITHUB_SERVER_URL: 'https://github.com', GITHUB_SHA: 'a'.repeat(40),
    INPUT_TOKEN: 'secret', GITHUB_TOKEN: 'ambient', GH_TOKEN: 'ambient', NPM_TOKEN: 'npm', NODE_AUTH_TOKEN: 'npm', ARTIFACT_ENDPOINT: 'https://key@store',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc', ACTIONS_RUNTIME_TOKEN: 'runtime', ACTIONS_RESULTS_URL: 'https://results',
    GITHUB_ENV: '/tmp/env', GITHUB_PATH: '/tmp/path', GITHUB_STATE: '/tmp/state', GITHUB_OUTPUT: '/tmp/output', GITHUB_STEP_SUMMARY: '/tmp/summary',
    // Credentials a job can set under the names the runner and git use.
    GITHUB_PAT: 'pat', GITHUB_APP_PRIVATE_KEY: 'key', RUNNER_TOKEN: 'runner', GIT_TOKEN: 'git', GIT_ASKPASS: '/bin/askpass', GIT_SSH_COMMAND: 'ssh -i key',
    GIT_CONFIG_PARAMETERS: "'http.extraheader=AUTHORIZATION: basic secret'", GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic secret',
    // The run's description the step reads itself.
    GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/release.yml@refs/heads/main', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: '/tmp/event.json', GITHUB_BASE_REF: 'main', RUNNER_TEMP: '/tmp/runner',
    npm_config_registry: 'https://registry.example.com/',
  };
  const passed = {
    PATH: '/bin', HOME: '/home/runner', LC_ALL: 'C.UTF-8', TZ: 'UTC', https_proxy: 'http://proxy:3128', NODE_EXTRA_CA_CERTS: '/ca.pem', GIT_SSL_CAINFO: '/ca.pem',
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: 'https://api.github.com', GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql', GITHUB_SERVER_URL: 'https://github.com', GITHUB_SHA: 'a'.repeat(40),
  };
  assert.deepEqual(childEnv(env), passed);
  assert.deepEqual(childEnv(env, { GITHUB_TOKEN: 'given' }), { ...passed, GITHUB_TOKEN: 'given' });
  // npm ci alone reads npm's configuration; the runner's cache, when it answers, overrides it.
  assert.deepEqual(installEnv(env, {}), { ...passed, npm_config_registry: 'https://registry.example.com/' });
  assert.deepEqual(installEnv(env, { npm_config_registry: 'http://cache:4873/' }), { ...passed, npm_config_registry: 'http://cache:4873/' });
});

test('the step refuses a Windows runner before it reads an input', async () => {
  await assert.rejects(main({}, 'win32'), { message: 'this action runs on Linux and macOS runners, not on Windows; run the job on one of them' });
  await assert.rejects(main({}, 'linux'), { message: /^command takes release, / });
});

test('step outputs read back as the tools write them', () => {
  const text = 'tag<<ghadelimiter_1\ncore/v0.2.0\nghadelimiter_1\nrefusals<<ghadelimiter_2\none\ntwo\nghadelimiter_2\nplain=a=b\n\n';
  assert.deepEqual(parseOutputs(text), { tag: 'core/v0.2.0', refusals: 'one\ntwo', plain: 'a=b' });
  assert.deepEqual(parseOutputs(''), {});
  assert.throws(() => parseOutputs('tag<<end\nvalue\n'), /tag's delimiter never closes/);
  assert.throws(() => parseOutputs('nothing\n'), /line 1 is neither name=value nor name<<delimiter/);
});

// released returns a scratch repository whose head is the release commit of
// core v0.2.0, tagged, its parent as base, and run: the step as a workflow
// runs it there for a push of head, with inputs and the action's own
// action.mjs unless script names another path to it.
function released(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'release-please-action-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.release-please-manifest.json'), '{"core": "0.1.0"}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: start');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, '.release-please-manifest.json'), '{"core": "0.2.0"}\n');
  git('commit', '-q', '-am', 'chore: release main (#1)');
  const head = git('rev-parse', 'HEAD');
  git('tag', 'core/v0.2.0', head);

  const output = path.join(repo, '..', `${path.basename(repo)}.output`);
  t.after(() => fs.rmSync(output, { force: true }));
  const run = (overrides, script = ACTION) => {
    fs.writeFileSync(output, '');
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'owner/repo', GITHUB_OUTPUT: output, RUNNER_TEMP: os.tmpdir(),
      GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head, GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/release.yml@refs/heads/main',
      ...Object.fromEntries(Object.entries({ ...DEFAULTS, path: repo, ...overrides }).map(([name, value]) => [`INPUT_${name.replaceAll('-', '_').toUpperCase()}`, value])),
    };
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
    return { ...result, outputs: parseOutputs(fs.readFileSync(output, 'utf8')) };
  };
  return { repo, git, base, head, output, run };
}

// A token left in the clone would reach release-please's dependencies, so the
// commands that install it refuse the clone before they install anything. The
// others load none of it, and read a private repository's tags with it.
test('a command that installs release-please refuses a checkout that keeps its credentials', t => {
  const { repo, git, base, head, run } = released(t);
  git('config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0');
  const refusal = `::error title=release-please::the checkout at ${repo} keeps the credentials actions/checkout persists, which release-please's dependencies could read; set persist-credentials: false on it\n`;
  const given = { release: {}, 'release-pr': {}, 'check-commits': { base, head, body: 'A change.' }, 'check-config': {} };
  const installing = Object.keys(COMMANDS).filter(command => COMMANDS[command].install);
  assert.deepEqual(Object.keys(given), installing);
  for (const command of installing) {
    const result = run({ command, ...given[command] });
    assert.deepEqual([result.status, result.stdout], [2, refusal], command);
  }
  const result = run({ command: 'select-publication', 'release-path': 'core', pushed: `${base}..${head}` });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// The step as a workflow runs it: select-publication needs nothing installed,
// so it runs from the tools as they are.
test('the step runs the command and writes its outputs as the action\'s', t => {
  const { base, head, output, run } = released(t);

  let result = run({ command: 'select-publication', 'release-path': 'core', pushed: `${base}..${head}` });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `core: ${head} is tagged core/v0.2.0; publish follows the push's ci\n`);
  assert.deepEqual(result.outputs, { tag: 'core/v0.2.0', refusals: '' });

  // A tool's failure is the step's, with its outputs.
  result = run({ command: 'select-publication', 'release-path': 'core', pushed: `${'1'.repeat(40)}..${head}` });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /the push's before commit 1{40} is not in the history/);
  assert.deepEqual(result.outputs, { tag: '', refusals: '' });

  // A push that creates the branch has no before, and publishes all the same.
  const created = `${'0'.repeat(40)}..${head}`;
  result = run({ command: 'select-publication', 'release-path': 'core', pushed: created });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { tag: 'core/v0.2.0', refusals: '' });
  result = run({ command: 'check-release-sums', pushed: created });
  assert.equal(result.status, 0, result.stdout + result.stderr);

  // Inputs no command can run with fail before anything runs.
  result = run({ command: 'select-publication', 'release-path': 'core', package: 'x' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '::error title=release-please::select-publication reads no package; remove it\n');
  assert.equal(fs.readFileSync(output, 'utf8'), '');

  // The action's directory reached through a symbolic link, as a runner's
  // work directory on another disk can be, runs the command all the same.
  const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'release-please-link-'));
  t.after(() => fs.rmSync(linked, { recursive: true, force: true }));
  fs.symlinkSync(path.dirname(ACTION), path.join(linked, 'release-please'));
  result = run({ command: 'select-publication', 'release-path': 'core', pushed: `${base}..${head}` }, path.join(linked, 'release-please', 'action.mjs'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.outputs, { tag: 'core/v0.2.0', refusals: '' });
});

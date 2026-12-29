'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {promisify} = require('node:util');
const {appended, tokenEntries} = require('../lib/gitconfig.cjs');
const {access, matchesPrefixPatterns, plan, repositoryNames} = require('../lib/privatemodules.cjs');

const run = promisify(execFile);
const basic = token => 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64');

test('the repositories input is names apart by commas, spaces or line breaks', () => {
  assert.deepEqual(repositoryNames('pkg'), ['pkg']);
  assert.deepEqual(repositoryNames(' pkg, core\n\tgo.tools ,x_y\r\n'), ['pkg', 'core', 'go.tools', 'x_y']);
  const refused = [
    ['', /^Error: repositories names no repository$/],
    [' ,\n', /names no repository/],
    ['pkg core pkg', /^Error: repositories names pkg twice$/],
    ['acme/pkg', /repository "acme\/pkg" is not a name/],
    ['pkg;core', /is not a name/],
    ['..', /is not a name/],
    ['pkg.git', /ends in \.git/],
  ];
  for (const [listed, message] of refused) assert.throws(() => repositoryNames(listed), message, listed);
});

// Each row was put to golang.org/x/mod/module.MatchPrefixPatterns (v0.44.0).
test('GOPRIVATE covers a module as the go command reads it', () => {
  const cases = [
    ['github.com/acme/*', 'github.com/acme/pkg', true],
    ['github.com/acme/*', 'github.com/acme/pkg/v2/sub', true],
    ['github.com/acme/*', 'github.com/acme', false],
    ['github.com/acme', 'github.com/acme/pkg', true],
    ['github.com/acme', 'github.com/acmeco/pkg', false],
    ['github.com/acme/pkg', 'github.com/acme/pkg-other', false],
    ['github.com/acme/pkg*', 'github.com/acme/pkg-other', true],
    ['github.com/acme/pkg/v2', 'github.com/acme/pkg', false],
    ['*.example.com', 'git.example.com/acme/pkg', true],
    ['*.example.com', 'example.com/acme/pkg', false],
    ['github.com/*/pkg', 'github.com/acme/pkg', true],
    ['github.com/*/pkg', 'github.com/acme/core', false],
    ['gitlab.com/x,,github.com/acme/*', 'github.com/acme/pkg', true],
    ['github.com/acme/*,', 'github.com/other/pkg', false],
    ['github.com/[a-c]cme/*', 'github.com/acme/pkg', true],
    ['github.com/[acme/*', 'github.com/[acme/pkg', false],
    ['github.com/acme/', 'github.com/acme/pkg', true],
    ['github.com/acme//', 'github.com/acme/pkg', false],
    ['github.com/acme/*/', 'github.com/acme/pkg', true],
    ['/', 'github.com/acme/pkg', false],
    ['github.com/acme/pkg', 'github.com/acme/pkg', true],
    ['github.com/acme/?kg', 'github.com/acme/pkg', true],
    ['github.com/acme/\\*', 'github.com/acme/pkg', false],
    ['github.com/ACME/*', 'github.com/acme/pkg', false],
    ['*', 'github.com/acme/pkg', true],
    ['', 'github.com/acme/pkg', false],
    [',', 'github.com/acme/pkg', false],
  ];
  for (const [globs, target, want] of cases) assert.equal(matchesPrefixPatterns(globs, target), want, `${globs} over ${target}`);
});

test('a step is planned from its inputs and the job\'s GOPRIVATE', () => {
  const inputs = {owner: 'acme', repositories: 'pkg, core', appClientId: 'Iv1.abc', hasKey: true, hasToken: false};
  const env = {GOPRIVATE: 'github.com/acme/*'};

  assert.deepEqual(plan(inputs, env), {owner: 'acme', repositories: ['pkg', 'core'], source: 'app'});
  assert.equal(plan({...inputs, hasToken: true}, env).source, 'app', 'the App is used when its key is there');
  assert.equal(plan({...inputs, appClientId: '', hasKey: false, hasToken: true}, env).source, 'token');
  assert.equal(plan({...inputs, hasKey: false, hasToken: true}, env).source, 'token', 'a run without the key, as Dependabot starts');
  assert.equal(plan(inputs, {GOPRIVATE: '*.example.com', GITHUB_SERVER_URL: 'https://git.example.com'}).source, 'app');

  const refused = [
    [{...inputs, owner: ''}, env, /^Error: owner "" is not a name/],
    [{...inputs, owner: 'acme/pkg'}, env, /owner "acme\/pkg" is not a name/],
    [{...inputs, repositories: ''}, env, /names no repository/],
    [{...inputs, appClientId: ''}, env, /^Error: app-private-key is set and app-client-id is empty$/],
    [{...inputs, hasKey: false}, env, /give app-client-id and app-private-key, or token/],
    [inputs, {}, /^Error: GOPRIVATE \(unset\) does not cover github\.com\/acme\/pkg, github\.com\/acme\/core, so the go command would ask the public module proxy/],
    [inputs, {GOPRIVATE: 'github.com/acme/pkg'}, /^Error: GOPRIVATE \(github\.com\/acme\/pkg\) does not cover github\.com\/acme\/core,/],
    [inputs, {GOPRIVATE: 'github.com/acme/*', GITHUB_SERVER_URL: 'https://git.example.com'}, /does not cover git\.example\.com\/acme\/pkg/],
    [inputs, {GOPRIVATE: 'github.com/acme/*', GITHUB_SERVER_URL: 'http://github.com'}, /not an https URL/],
  ];
  for (const [given, environment, message] of refused) assert.throws(() => plan(given, environment), message);
});

test('access is git configuration in the job\'s environment, after what it holds', () => {
  const granted = access({owner: 'acme', repositories: ['pkg', 'core'], token: 'ghs_token'}, {GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c'});

  assert.deepEqual(granted.variables, {
    GIT_CONFIG_COUNT: '8',
    GIT_CONFIG_KEY_2: 'http.https://github.com/acme/pkg.extraheader', GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'http.https://github.com/acme/pkg.extraheader', GIT_CONFIG_VALUE_3: basic('ghs_token'),
    GIT_CONFIG_KEY_4: 'http.https://github.com/acme/core.extraheader', GIT_CONFIG_VALUE_4: '',
    GIT_CONFIG_KEY_5: 'http.https://github.com/acme/core.extraheader', GIT_CONFIG_VALUE_5: basic('ghs_token'),
    GIT_CONFIG_KEY_6: 'maintenance.auto', GIT_CONFIG_VALUE_6: 'false',
    GIT_CONFIG_KEY_7: 'gc.auto', GIT_CONFIG_VALUE_7: '0',
    GIT_TERMINAL_PROMPT: '0',
  });
  assert.deepEqual(granted.secrets, ['ghs_token', basic('ghs_token').split(' ').pop()], 'the token and the form git sends it in');
  assert.equal(access({owner: 'acme', repositories: ['pkg'], token: 't'}, {}).variables.GIT_CONFIG_COUNT, '4');
  assert.equal(access({owner: 'acme', repositories: ['pkg'], token: 't'}, {GITHUB_SERVER_URL: 'https://git.example.com/'}).variables.GIT_CONFIG_KEY_0,
    'http.https://git.example.com/acme/pkg.extraheader');

  assert.throws(() => access({owner: 'acme', repositories: ['pkg'], token: ''}, {}), /^Error: no token was minted or given$/);
  assert.throws(() => access({owner: 'acme', repositories: ['pkg'], token: 'a\nb'}, {}), /line break/);
  assert.throws(() => access({owner: 'acme', repositories: ['pkg'], token: 't'}, {GIT_CONFIG_COUNT: 'two'}), /^Error: GIT_CONFIG_COUNT is "two", not a count$/);
});

// git's own reading of the entries: a server records the Authorization
// headers of each request git makes for a repository URL.
test('git sends the token to the repository it is for, alone, and to no other', async t => {
  const seen = new Map();
  const server = http.createServer((request, response) => {
    const sent = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      if (request.rawHeaders[i].toLowerCase() === 'authorization') sent.push(request.rawHeaders[i + 1]);
    }
    seen.set(new URL(request.url, 'http://recorder').pathname, sent);
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'private-modules-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  // What a checkout that persists its credentials configures for the whole server.
  const persisted = path.join(scratch, 'gitconfig');
  fs.writeFileSync(persisted, `[http "${origin}/"]\n\textraheader = AUTHORIZATION: basic persisted\n`);

  const entries = [...tokenEntries(origin + '/acme/pkg', 'ghs_token'), ...tokenEntries(origin + '/acme/core', 'ghs_token')];
  const base = {PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
  async function headers(repository, global) {
    seen.clear();
    const env = {...base, GIT_CONFIG_GLOBAL: global, ...appended(base, entries)};
    await assert.rejects(run('git', ['ls-remote', origin + '/' + repository], {env, timeout: 30000}), /not found|404/);
    const requested = '/' + repository + '/info/refs';
    assert.deepEqual([...seen.keys()], [requested]);
    return seen.get(requested);
  }
  const ours = [basic('ghs_token').slice('AUTHORIZATION: '.length)];

  for (const global of [os.devNull, persisted]) {
    assert.deepEqual(await headers('acme/pkg', global), ours);
    assert.deepEqual(await headers('acme/core', global), ours);
  }
  for (const other of ['acme/pkg-other', 'acme/pk', 'acme/other', 'other/pkg', 'acme']) {
    assert.deepEqual(await headers(other, os.devNull), [], other);
    assert.deepEqual(await headers(other, persisted), ['basic persisted'], other + ', beside a persisted credential');
  }
});

// What a step's script left in a runner command file: {name: value}.
function commandFile(file) {
  const values = {};
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length - 1; i += 3) values[lines[i].split('<<')[0]] = lines[i + 1];
  return values;
}

// The internal action's script as the runner starts it: inputs in INPUT_*,
// outputs and exported variables in the runner's command files.
async function step(scratch, inputs, environment = {}) {
  const env = {PATH: process.env.PATH, GITHUB_OUTPUT: path.join(scratch, 'output'), GITHUB_ENV: path.join(scratch, 'env'), ...environment};
  for (const file of [env.GITHUB_OUTPUT, env.GITHUB_ENV]) fs.writeFileSync(file, '');
  for (const [name, value] of Object.entries(inputs)) env['INPUT_' + name.toUpperCase()] = value;
  const script = path.join(__dirname, '../_private-modules/index.cjs');
  const ran = await new Promise(resolve => {
    execFile(process.execPath, [script], {env, encoding: 'utf8'}, (error, stdout) => resolve({status: error ? error.code : 0, stdout}));
  });
  return {...ran, outputs: commandFile(env.GITHUB_OUTPUT), exported: commandFile(env.GITHUB_ENV)};
}

test('the packaged step plans from its inputs, then exports the access and masks the token', async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'private-modules-'));
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));
  const covered = {GOPRIVATE: 'github.com/acme/*'};

  const planned = await step(scratch, {command: 'plan', owner: 'acme', repositories: 'pkg, core', 'app-client-id': 'Iv1', 'has-key': 'true', 'has-token': 'false'}, covered);
  assert.deepEqual([planned.status, planned.outputs], [0, {repositories: 'pkg,core', source: 'app'}]);
  const byToken = await step(scratch, {command: 'plan', owner: 'acme', repositories: 'pkg', 'has-key': 'false', 'has-token': 'true'}, covered);
  assert.equal(byToken.outputs.source, 'token');

  const exposed = await step(scratch, {command: 'plan', owner: 'acme', repositories: 'pkg', 'has-key': 'false', 'has-token': 'true'});
  assert.equal(exposed.status, 1);
  assert.match(exposed.stdout, /^::error title=private-modules::GOPRIVATE \(unset\) does not cover github\.com\/acme\/pkg, /);
  assert.deepEqual([exposed.outputs, exposed.exported], [{}, {}]);

  const configured = await step(scratch, {command: 'configure', owner: 'acme', repositories: 'pkg,core', token: 'ghs_token'}, covered);
  assert.equal(configured.status, 0);
  assert.deepEqual(configured.exported, access({owner: 'acme', repositories: ['pkg', 'core'], token: 'ghs_token'}, {}).variables);
  assert.deepEqual(configured.stdout.trimEnd().split('\n'), [
    '::add-mask::ghs_token',
    '::add-mask::' + basic('ghs_token').split(' ').pop(),
    'git reads acme/pkg, acme/core with the token for the rest of the job',
  ]);

  const unnamed = await step(scratch, {command: 'publish', owner: 'acme', repositories: 'pkg'}, covered);
  assert.deepEqual([unnamed.status, unnamed.stdout], [1, '::error title=private-modules::command is "publish", not plan or configure\n']);
});

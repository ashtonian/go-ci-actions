import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keepsCredentials, withToken } from './git-auth.mjs';
import { privateRemote } from './private-remote.mjs';

const ENV = { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const FIRST_PARENT = new URL('./first-parent.mjs', import.meta.url).href;

function scratch(t) {
  // The path git resolves: a temporary directory can be a symbolic link.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-auth-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: ENV }).trim();
  return { dir, git };
}

// What actions/checkout v7.0.1 writes for a clone at workspace:
// the token in a file under RUNNER_TEMP, and the entries that include it there
// and in a container's view of the clone.
function persistToken(clone, { workspace = clone, temp }) {
  const file = path.join(temp, 'git-credentials-0a1b2c3d-0000-4000-8000-000000000000.config');
  const git = (...args) => execFileSync('git', ['-C', clone, 'config', ...args], { env: ENV });
  git('--file', file, 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0');
  git('--local', `includeIf.gitdir:${workspace}/.git.path`, file);
  git('--local', `includeIf.gitdir:${workspace}/.git/worktrees/*.path`, file);
  git('--local', 'includeIf.gitdir:/github/workspace/.git.path', `/github/runner_temp/${path.basename(file)}`);
}

test('a checkout that keeps credentials is found by each way actions/checkout persists them', t => {
  const { dir, git } = scratch(t);
  const clone = name => {
    git('init', '-q', name);
    return path.join(dir, name);
  };
  const own = clone('own');
  // Configuration of the clone's own that carries no credentials.
  git('-C', own, 'remote', 'add', 'origin', 'https://github.com/owner/repo');
  git('-C', own, 'config', 'includeIf.gitdir:/elsewhere/.path', '/elsewhere/config');
  git('-C', own, 'config', 'http.https://github.com/.sslVerify', 'true');
  assert.equal(keepsCredentials(own, ENV), false);

  const token = clone('token');
  persistToken(token, { temp: dir });
  assert.equal(keepsCredentials(token, ENV), true);
  fs.mkdirSync(path.join(token, 'module'));
  assert.equal(keepsCredentials(path.join(token, 'module'), ENV), true);

  // A workspace reached by a symbolic link: git knows the clone by its own
  // path, so it does not include the file, which is there to read.
  const linked = clone('linked');
  persistToken(linked, { workspace: '/mnt/work/linked', temp: dir });
  assert.equal(execFileSync('git', ['-C', linked, 'config', '--list'], { encoding: 'utf8', env: ENV }).includes('extraheader'), false);
  assert.equal(keepsCredentials(linked, ENV), true);

  // checkout v4 and v5 write the header into the clone's configuration.
  const header = clone('header');
  git('-C', header, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0');
  assert.equal(keepsCredentials(header, ENV), true);

  const ssh = clone('ssh');
  git('-C', ssh, 'config', 'core.sshCommand', '"/usr/bin/ssh" -i "$RUNNER_TEMP/key"');
  assert.equal(keepsCredentials(ssh, ENV), true);

  assert.throws(() => keepsCredentials(path.join(dir, 'missing'), ENV), /^Error: reading the git configuration of the checkout at .*\/missing: /);
});

test("git gets the token for GitHub's origin alone, after what env already configures", () => {
  assert.deepEqual(withToken({ PATH: '/bin' }), { PATH: '/bin' });
  const basic = `AUTHORIZATION: basic ${Buffer.from('x-access-token:t').toString('base64')}`;
  assert.deepEqual(withToken({ GITHUB_TOKEN: 't' }), {
    GITHUB_TOKEN: 't', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: basic,
  });
  const given = { GITHUB_TOKEN: 't', GITHUB_SERVER_URL: 'https://ghe.example.com/', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Test' };
  assert.deepEqual(withToken(given), {
    ...given, GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_1: 'http.https://ghe.example.com/.extraheader', GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'http.https://ghe.example.com/.extraheader', GIT_CONFIG_VALUE_2: basic,
  });
});

// The release PR's history, fetched from a private repository into a clone
// that keeps no credentials. The fetch runs in a process of its own: it blocks,
// and this one serves the remote.
test('a fetch reads a private repository with the token, whatever header the clone sets', async t => {
  const { dir, git } = scratch(t);
  git('init', '-q', '-b', 'main', 'work');
  git('-C', 'work', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'chore: start');
  const head = git('-C', 'work', 'rev-parse', 'HEAD');
  git('clone', '-q', '--bare', 'work', 'remote.git');
  const { origin, url } = await privateRemote(t, path.join(dir, 'remote.git'), 'token');
  git('init', '-q', 'clone');
  git('-C', 'clone', 'remote', 'add', 'origin', url);
  const fetchHead = async token => {
    const script = `import { fetchBranchHead } from ${JSON.stringify(FIRST_PARENT)};\nconsole.log(fetchBranchHead(process.argv[1], 'origin', 'main'));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, path.join(dir, 'clone')], { env: { ...ENV, GITHUB_SERVER_URL: origin, ...(token && { GITHUB_TOKEN: token }) } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const status = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
    return { status, stdout: stdout.trim(), stderr };
  };

  const anonymous = await fetchHead();
  assert.notEqual(anonymous.status, 0);
  assert.match(anonymous.stderr, /could not read Username/);
  assert.deepEqual(await fetchHead('token'), { status: 0, stdout: head, stderr: '' });

  git('-C', 'clone', 'config', `http.${origin}/.extraheader`, 'AUTHORIZATION: basic b3RoZXI=');
  assert.deepEqual(await fetchHead('token'), { status: 0, stdout: head, stderr: '' });
  assert.equal(fs.readFileSync(path.join(dir, 'clone', '.git', 'config'), 'utf8').includes('x-access-token'), false);
});

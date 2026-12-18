// The credentials of the git commands that read GitHub: the tools' own token,
// given to one git process, and the ones actions/checkout leaves in a clone,
// which the action step refuses to run release-please beside.
import { spawnSync } from 'node:child_process';

const GITHUB_SERVER_URL = 'https://github.com';

// withToken returns env for a git process that reads GitHub with env's
// GITHUB_TOKEN, as actions/checkout authenticates: a basic authorization
// header for GitHub's origin (GITHUB_SERVER_URL) alone, which no other remote
// is sent. It travels in git's environment, not its arguments, which any
// process can list, and nothing writes it to the clone. Without a token env is
// returned as it is, and git uses whatever credentials it finds.
export function withToken(env) {
  const token = env.GITHUB_TOKEN;
  if (!token) return env;
  const { origin } = new URL(env.GITHUB_SERVER_URL || GITHUB_SERVER_URL);
  const key = `http.${origin}/.extraheader`;
  const credentials = Buffer.from(`x-access-token:${token}`).toString('base64');
  // The empty value first drops a header the clone's own configuration sets:
  // git would send both, and GitHub refuses a request with two.
  const entries = [[key, ''], [key, `AUTHORIZATION: basic ${credentials}`]];
  const first = Number(env.GIT_CONFIG_COUNT || 0);
  const config = { GIT_CONFIG_COUNT: String(first + entries.length) };
  entries.forEach(([name, value], i) => {
    config[`GIT_CONFIG_KEY_${first + i}`] = name;
    config[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return { ...env, ...config };
}

// What actions/checkout v7.0.1 persists in a clone's own configuration
// (src/git-auth-helper.ts): an includeIf.gitdir entry naming a
// git-credentials-<uuid>.config under RUNNER_TEMP, which holds the token as an
// http.<server>/.extraheader; earlier majors wrote that header into the clone's
// configuration itself, and an ssh-key sets core.sshCommand to a key file. The
// includeIf entry is looked for by name as well as followed: git follows it
// only where it knows the clone by the path checkout did.
const PERSISTED = '^(http\\..*\\.extraheader|core\\.sshcommand|includeif\\.gitdir:.*\\.path)$';
const CREDENTIALS_FILE = /git-credentials-[0-9a-f-]+\.config$/i;

// keepsCredentials reports whether checkout, a clone, holds the credentials
// actions/checkout persists unless persist-credentials is false. env is the
// git process's environment.
export function keepsCredentials(checkout, env = process.env) {
  const run = spawnSync('git', ['-C', checkout, 'config', '--local', '--includes', '--null', '--get-regexp', PERSISTED], { encoding: 'utf8', env });
  // git config exits 1 when nothing matches.
  if (run.status === 1) return false;
  if (run.status !== 0) {
    const detail = `${run.stderr ?? ''}${run.error?.message ?? ''}`.trim();
    throw new Error(`reading the git configuration of the checkout at ${checkout}: ${detail}`);
  }
  // --null separates a key from its value by a newline, and entries by NUL.
  const entries = run.stdout.split('\0').filter(entry => entry !== '');
  return entries.some(entry => {
    const at = entry.indexOf('\n');
    const key = entry.slice(0, at);
    const value = entry.slice(at + 1);
    return !key.startsWith('includeif.') || CREDENTIALS_FILE.test(value);
  });
}

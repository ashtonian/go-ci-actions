// The release-please action's step, which action.mjs runs: runs the command
// its inputs name from this directory's tools, with the inputs as arguments
// and never through a shell, and writes the command's outputs as the
// action's. The commands that load release-please install it first from this
// directory's own lockfile.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepsCredentials } from './git-auth.mjs';
import { Output } from './outputs.mjs';
import { PUBLIC_REGISTRY } from './registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The inputs a command may leave empty and the action fills from the run, or
// that only some commands read: each command refuses one it does not read.
const OPTIONAL = ['release-please-author', 'base', 'head', 'body', 'pushed', 'release-shas', 'release-path', 'package', 'commit', 'publish-result', 'workflow', 'registry'];

// Each command: whether it loads release-please, which of OPTIONAL it
// reads, and the outputs it gives, by the tool's name for each.
export const COMMANDS = {
  release: { install: true, reads: [], outputs: { releases_created: 'releases-created', paths_released: 'paths-released', release_shas: 'release-shas' } },
  'release-pr': { install: true, reads: ['release-please-author'], outputs: { prs_created: 'prs-created', pr: 'pr', prs: 'prs' } },
  'check-commits': { install: true, reads: ['base', 'head', 'body'], outputs: {} },
  'check-config': { install: true, reads: [], outputs: {} },
  'check-release-sums': { install: false, reads: ['pushed', 'release-shas'], outputs: {} },
  'select-publication': { install: false, reads: ['release-path', 'pushed', 'release-shas', 'workflow'], outputs: { tag: 'tag', refusals: 'refusals' } },
  'check-published': { install: false, reads: ['release-path', 'package', 'commit', 'publish-result', 'workflow', 'registry'], outputs: {} },
};

// The environment the step's processes see, by exact name: what node, npm
// and git need to run (PATH; HOME, USER and LOGNAME for their configuration
// and caches, XDG_CONFIG_HOME and XDG_CACHE_HOME where those live elsewhere;
// the locale and TZ, which dates a release's notes; the temporary directory),
// whether to color their output, the runner's proxy and the certificates it
// is reached through (git's own GIT_SSL_CAINFO and GIT_SSL_CAPATH among
// them), and of the run's description only what the tools read: GITHUB_ACTIONS
// (annotations), GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_GRAPHQL_URL,
// GITHUB_SERVER_URL and GITHUB_SHA. Everything else in the job's environment stays with the step:
// its secrets, the action's inputs, the run's token and the files that change
// later steps, the run's OIDC and Actions service credentials, and whatever
// else a job sets under GITHUB_, RUNNER_ or GIT_ (a GITHUB_PAT, RUNNER_TOKEN,
// GIT_CONFIG_PARAMETERS); each command is given the one token it needs and an
// output file of its own. The step reads the rest of the run's description
// itself. Names match case-insensitively: proxies are often set lowercase.
const PASSED = new RegExp('^(' + [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'LANG', 'LANGUAGE', 'LC_\\w+', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  '(HTTPS?|NO|ALL)_PROXY', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_(FILE|DIR)', 'GIT_SSL_CA(INFO|PATH)',
  'GITHUB_(ACTIONS|REPOSITORY|API_URL|GRAPHQL_URL|SERVER_URL|SHA)',
].join('|') + ')$', 'i');

// npm's own configuration, which only the install reads.
const NPM_CONFIG = /^NPM_CONFIG_\w+$/i;

// childEnv returns the environment of a process the step starts: env's
// variables that PASSED names, and extra.
export function childEnv(env, extra = {}) {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => PASSED.test(name)));
  return { ...kept, ...extra };
}

// installEnv is childEnv with npm's configuration, and the registry the
// runner's cache gives when it answers.
export function installEnv(env, registryEnv) {
  const npm = Object.fromEntries(Object.entries(env).filter(([name]) => NPM_CONFIG.test(name)));
  return childEnv(env, { ...npm, ...registryEnv });
}

// inputsOf reads the action's inputs from env, as the composite step passes
// them: INPUT_<NAME> with dashes as underscores. Each but the pull request's
// description is trimmed, as a YAML block leaves a newline after a value.
export function inputsOf(env) {
  const names = ['command', 'path', 'config-file', 'manifest-file', 'token', 'check-token', 'merged-wait', 'npm-registry', ...OPTIONAL];
  return Object.fromEntries(names.map(name => {
    const value = env[`INPUT_${name.replaceAll('-', '_').toUpperCase()}`] ?? '';
    return [name, name === 'body' ? value : value.trim()];
  }));
}

// The workflow file a run's GITHUB_WORKFLOW_REF names,
// owner/repo/.github/workflows/<file>@<ref>.
function runningWorkflow(env) {
  const ref = env.GITHUB_WORKFLOW_REF ?? '';
  const file = ref.split('@')[0].split('/').pop();
  return file ?? '';
}

// plan returns the steps that run command for inputs in a run's env, whose
// event payload event() reads: each {script, args, env}, the tool's
// environment additions; and whether release-please is installed first. It
// throws for inputs the command cannot run with.
export function plan(inputs, env, event) {
  const command = COMMANDS[inputs.command];
  if (command === undefined) throw new Error(`command takes ${Object.keys(COMMANDS).join(', ')}, not ${JSON.stringify(inputs.command)}`);
  const unread = OPTIONAL.filter(name => inputs[name] !== '' && !command.reads.includes(name));
  if (unread.length > 0) throw new Error(`${inputs.command} reads no ${unread.join(', ')}; remove ${unread.length === 1 ? 'it' : 'them'}`);
  const checkout = ['--checkout', inputs.path];
  const files = ['--config-file', inputs['config-file'], '--manifest-file', inputs['manifest-file']];
  const required = (name, value) => {
    if (value === '') throw new Error(`${inputs.command} needs ${name}`);
    return value;
  };
  // A push's range, as a push event gives it, unless pushed names one.
  const pushed = () => {
    if (inputs.pushed !== '') return inputs.pushed;
    if (env.GITHUB_EVENT_NAME !== 'push') throw new Error(`${inputs.command} needs pushed, <before>..<after>, outside a push`);
    return `${event().before}..${env.GITHUB_SHA}`;
  };
  const workflow = () => required('workflow', inputs.workflow || runningWorkflow(env));
  const steps = [];
  switch (inputs.command) {
    case 'release':
      steps.push({ script: 'run.mjs', args: ['--skip-github-pull-request', ...checkout, ...files, '--merged-wait', inputs['merged-wait']], env: { GITHUB_TOKEN: required('token', inputs.token) } });
      break;
    case 'release-pr':
      steps.push({ script: 'run.mjs', args: ['--skip-github-release', ...checkout, ...files], env: { GITHUB_TOKEN: required('token', inputs.token) } });
      // The release PR this run built must be release-please's build, as
      // the merge check requires: it fails here rather than at the merge.
      steps.push({
        script: 'check-release-sums.mjs',
        args: ['--pull-request', '--build-only', ...checkout, '--manifest-file', inputs['manifest-file']],
        env: { GITHUB_TOKEN: required('check-token', inputs['check-token']), RELEASE_PLEASE_AUTHOR: inputs['release-please-author'] },
        when: outputs => outputs.prs_created === 'true',
      });
      break;
    case 'check-commits': {
      const pullRequest = () => event().pull_request ?? {};
      const base = inputs.base || (env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : '');
      const head = inputs.head || pullRequest().head?.sha || '';
      const body = inputs.body || pullRequest().body || '';
      steps.push({ script: 'check-commits.mjs', args: ['--base', required('base', base), '--head', required('head', head), ...checkout], body });
      break;
    }
    case 'check-config':
      steps.push({ script: 'check-config.mjs', args: [...checkout, ...files], env: {} });
      break;
    case 'check-release-sums':
      steps.push({ script: 'check-release-sums.mjs', args: ['--pushed', pushed(), '--release-shas', inputs['release-shas'], ...checkout, '--manifest-file', inputs['manifest-file']], env: {} });
      break;
    case 'select-publication':
      steps.push({
        script: 'select-publication.mjs',
        args: ['--path', required('release-path', inputs['release-path']), '--pushed', pushed(), '--release-shas', inputs['release-shas'], '--workflow', workflow(), ...checkout, '--manifest-file', inputs['manifest-file']],
        env: { GITHUB_TOKEN: required('token', inputs.token) },
      });
      break;
    case 'check-published':
      steps.push({
        script: 'check-published.mjs',
        args: [
          '--path', required('release-path', inputs['release-path']), '--package', required('package', inputs.package),
          '--commit', required('commit', inputs.commit || env.GITHUB_SHA || ''), '--publish-result', required('publish-result', inputs['publish-result']),
          '--workflow', workflow(), '--registry', inputs.registry || PUBLIC_REGISTRY, ...checkout,
        ],
        env: {},
      });
      break;
  }
  return { install: command.install, steps, outputs: command.outputs };
}

// parseOutputs reads a GITHUB_OUTPUT file: name=value lines, and
// name<<delimiter blocks.
export function parseOutputs(text) {
  const outputs = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') continue;
    const block = /^([^=<]+)<<(.+)$/.exec(line);
    if (block === null) {
      const at = line.indexOf('=');
      if (at <= 0) throw new Error(`GITHUB_OUTPUT line ${i + 1} is neither name=value nor name<<delimiter`);
      outputs[line.slice(0, at)] = line.slice(at + 1);
      continue;
    }
    const end = lines.indexOf(block[2], i + 1);
    if (end < 0) throw new Error(`GITHUB_OUTPUT: ${block[1]}'s delimiter never closes`);
    outputs[block[1]] = lines.slice(i + 1, end).join('\n');
    i = end;
  }
  return outputs;
}

// The lockfile this directory installs release-please from, and the mark an
// install leaves of it, so a second step of the job installs nothing.
const LOCKFILE = path.join(HERE, 'package-lock.json');
const INSTALLED = path.join(HERE, 'node_modules', '.installed-lockfile');

const lockfileHash = () => createHash('sha256').update(fs.readFileSync(LOCKFILE)).digest('hex');

// install runs npm ci here, from this directory's lockfile: the exact
// versions and integrity hashes it records, no lifecycle scripts, and the
// runner's npm registry cache when it answers (lib/policy.cjs).
async function install(inputs, env) {
  const hash = lockfileHash();
  if (fs.existsSync(INSTALLED) && fs.readFileSync(INSTALLED, 'utf8') === hash) return;
  const require = createRequire(import.meta.url);
  const { npmRegistry } = require('../lib/policy.cjs');
  const registry = await npmRegistry(inputs['npm-registry'], env);
  for (const notice of registry.notices) console.log(`::notice::${notice}`);
  if (registry.url) console.log(`release-please: installing from the runner's npm registry cache ${registry.url}`);
  const run = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: HERE, stdio: 'inherit', env: installEnv(env, registry.env) });
  if (run.error) throw new Error(`running npm ci in ${HERE}: ${run.error.message}`);
  if (run.status !== 0) throw new Error(`npm ci in ${HERE} exited ${run.status ?? run.signal}`);
  fs.writeFileSync(INSTALLED, hash);
}

// runStep runs one tool with node, its outputs written to a file of its own,
// and returns its exit status and those outputs.
function runStep(step, { env, scratch }) {
  const outputFile = path.join(scratch, `${path.basename(step.script, '.mjs')}.output`);
  fs.writeFileSync(outputFile, '');
  const args = [...step.args];
  if (step.body !== undefined) {
    const bodyFile = path.join(scratch, 'body.md');
    fs.writeFileSync(bodyFile, step.body);
    args.push('--body-file', bodyFile);
  }
  const run = spawnSync(process.execPath, [path.join(HERE, step.script), ...args], {
    stdio: 'inherit',
    env: childEnv(env, { ...step.env, GITHUB_OUTPUT: outputFile }),
  });
  if (run.error) throw new Error(`running ${step.script}: ${run.error.message}`);
  const outputs = parseOutputs(fs.readFileSync(outputFile, 'utf8'));
  return { status: run.status ?? 1, outputs };
}

// main runs the command env's inputs name on platform, and returns its exit
// status. It refuses Windows, where npm is a script only a shell runs and no
// test here covers the tools.
export async function main(env = process.env, platform = process.platform) {
  if (platform === 'win32') throw new Error('this action runs on Linux and macOS runners, not on Windows; run the job on one of them');
  const inputs = inputsOf(env);
  let payload;
  const event = () => {
    payload ??= JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    return payload;
  };
  const planned = plan(inputs, env, event);
  if (planned.install) {
    // What withholding the job's secrets from release-please's dependency
    // tree (childEnv) keeps from it, a token in the clone would hand it.
    if (keepsCredentials(inputs.path, childEnv(env))) {
      throw new Error(`the checkout at ${inputs.path} keeps the credentials actions/checkout persists, which release-please's dependencies could read; set persist-credentials: false on it`);
    }
    await install(inputs, env);
  }
  const scratch = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'release-please-'));
  const gathered = {};
  let status = 0;
  try {
    for (const step of planned.steps) {
      if (step.when !== undefined && !step.when(gathered)) continue;
      const result = runStep(step, { env, scratch });
      Object.assign(gathered, result.outputs);
      status = result.status;
      if (status !== 0) break;
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    // Every output is written, a failed command's too, empty where the tool
    // wrote none, so a later job reads a defined value.
    if (env.GITHUB_OUTPUT) {
      const output = new Output(text => fs.appendFileSync(env.GITHUB_OUTPUT, text));
      for (const [tool, name] of Object.entries(planned.outputs)) output.set(name, gathered[tool] ?? '');
    }
  }
  return status;
}

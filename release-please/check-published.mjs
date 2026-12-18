// A push's last word on its release of a path (publication.mjs,
// checkPublished): the release tagged at the push's commit, as the remote's
// tags are now, is published by this run or on the registry already, or
// the command fails naming the dispatch of --workflow that publishes it. The
// release workflow's published job runs it after everything else, whatever
// ran.
//
//   node check-published.mjs --path <release path> --package <npm package> --commit <sha> --publish-result <result> --workflow <file>
import { parseArgs } from 'node:util';
import { annotation } from './outputs.mjs';
import { WORKFLOW_FILE, checkPublished, remoteReleaseTags } from './publication.mjs';
import { PUBLIC_REGISTRY, registryHasVersion } from './registry.mjs';

const RESULTS = ['success', 'failure', 'cancelled', 'skipped', ''];

function parseOptions() {
  const { values } = parseArgs({
    options: {
      path: { type: 'string' },
      package: { type: 'string' },
      commit: { type: 'string' },
      'publish-result': { type: 'string' },
      workflow: { type: 'string' },
      remote: { type: 'string', default: 'origin' },
      checkout: { type: 'string', default: '.' },
      registry: { type: 'string', default: PUBLIC_REGISTRY },
      repo: { type: 'string', default: process.env.GITHUB_REPOSITORY },
    },
  });
  if (!values.path || !values.package || !values.commit || values['publish-result'] === undefined || !values.workflow) {
    throw new Error('give --path <release path>, --package <npm package>, --commit <sha>, --publish-result <the publish job\'s result> and --workflow <the workflow file a dispatch publishes from>');
  }
  if (!WORKFLOW_FILE.test(values.workflow)) throw new Error(`--workflow takes a workflow's file name, such as release-please.yml, not ${JSON.stringify(values.workflow)}`);
  if (!/^[0-9a-f]{40}$/.test(values.commit)) throw new Error(`--commit takes a full commit SHA, not ${JSON.stringify(values.commit)}`);
  if (!RESULTS.includes(values['publish-result'])) {
    throw new Error(`--publish-result takes ${RESULTS.filter(Boolean).join(', ')} or empty, not ${JSON.stringify(values['publish-result'])}`);
  }
  if (!values.repo) throw new Error('give --repo owner/name, or run under GitHub Actions');
  return values;
}

async function main() {
  const args = parseOptions();
  const { ok, message } = await checkPublished({
    path: args.path,
    commit: args.commit,
    tags: remoteReleaseTags(args.checkout, { path: args.path, remote: args.remote }),
    publishResult: args['publish-result'],
    hasVersion: version => registryHasVersion({ name: args.package, version }, { registry: args.registry }),
    repository: args.repo,
    workflow: args.workflow,
  });
  if (ok) {
    console.log(message);
    return;
  }
  console.log(annotation('error', `${args.package} release not published`, message));
  process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(`check-published failed: ${err.message ?? err}`);
  process.exitCode = 2;
}

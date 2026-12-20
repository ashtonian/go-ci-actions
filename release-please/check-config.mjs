// Checks the release-please configuration of a checkout against what the
// release-please action needs of it (config-check.mjs), and fails naming
// each finding.
//
//   node check-config.mjs [--checkout .] [--config-file release-please-config.json] [--manifest-file .release-please-manifest.json]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setLogger } from 'release-please';
import { checkConfig } from './config-check.mjs';
import { annotation } from './outputs.mjs';
import { DEFAULT_CONFIG_FILE, DEFAULT_MANIFEST_FILE } from './release-files.mjs';

function parseOptions() {
  const { values } = parseArgs({
    options: {
      checkout: { type: 'string', default: '.' },
      'config-file': { type: 'string', default: DEFAULT_CONFIG_FILE },
      'manifest-file': { type: 'string', default: DEFAULT_MANIFEST_FILE },
    },
  });
  return values;
}

// trackedReader reads the checkout's tracked files by repository path, as
// GitHub serves them to release-please: a symbolic link reads as the path it
// holds, never its target's content. Any other path, and a tracked file
// whose directory now resolves outside the checkout, reads as undefined.
function trackedReader(root, tracked) {
  const paths = new Set(tracked);
  const realRoot = fs.realpathSync(root);
  return file => {
    if (!paths.has(file)) return undefined;
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    const directory = fs.realpathSync(path.dirname(full));
    if (directory !== realRoot && !directory.startsWith(`${realRoot}${path.sep}`)) return undefined;
    if (stat.isSymbolicLink()) return fs.readlinkSync(full);
    if (!stat.isFile()) return undefined;
    return fs.readFileSync(full, 'utf8');
  };
}

async function main() {
  const args = parseOptions();
  const root = execFileSync('git', ['-C', args.checkout, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const listed = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const tracked = listed.split('\0').filter(Boolean);
  setLogger({ debug() {}, info() {}, warn() {}, error() {}, trace() {} });
  const { findings, counts } = await checkConfig(trackedReader(root, tracked), { configFile: args['config-file'], manifestFile: args['manifest-file'], tracked });
  for (const finding of findings) console.log(annotation('error', 'release-please config', finding));
  if (findings.length > 0) {
    console.log(`${args['config-file']}: ${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}; fix ${findings.length === 1 ? 'it' : 'them'} before the next release`);
    process.exitCode = 1;
    return;
  }
  console.log(`${args['config-file']}: ${counts.packages} packages, ${counts.extraFiles} extra files, ${counts.groups} linked groups and ${counts.goMods} go.mod files hold; a feature in every package builds one release PR`);
}

main().catch(err => {
  console.error(`check-config failed: ${err.message ?? err}`);
  process.exitCode = 2;
});

// A file's history along a list of commits, read without release-please.
import { execFileSync } from 'node:child_process';

// fileVersions returns the versions file has along commits (oldest first) as
// { sha, text }, sha the first commit to hold each; a commit without the file
// has none. Two cat-file processes read every commit's blob and then each
// distinct one once, however long the history.
export function fileVersions(repoDir, commits, file) {
  if (commits.length === 0) return [];
  const catFile = (args, input) => execFileSync('git', ['-C', repoDir, 'cat-file', ...args], { input, maxBuffer: 256 << 20 });
  const isObject = line => /^[0-9a-f]+$/.test(line);
  const blobs = catFile(['--batch-check=%(objectname)'], commits.map(sha => `${sha}:${file}\n`).join(''))
    .toString('utf8').split('\n').slice(0, commits.length);
  const oids = [...new Set(blobs.filter(isObject))];
  const out = catFile(['--batch'], oids.map(oid => `${oid}\n`).join(''));
  const textOf = new Map();
  let at = 0;
  for (const oid of oids) {
    // Each object is "<oid> <type> <size>\n<content>\n".
    const eol = out.indexOf(0x0a, at);
    const size = Number(out.toString('utf8', at, eol).split(' ')[2]);
    textOf.set(oid, out.toString('utf8', eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  const versions = [];
  let previous;
  for (const [position, oid] of blobs.entries()) {
    if (!isObject(oid) || oid === previous) continue;
    previous = oid;
    versions.push({ sha: commits[position], text: textOf.get(oid) });
  }
  return versions;
}

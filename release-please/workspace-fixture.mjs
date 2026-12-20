// A Go workspace's release files, for the tests that check a release of a
// whole repository: the public ashtonian/pkg's at ccead9df, whose largest
// module family releases in one linked-versions group and pins each other's
// versions in go.mod, Go constants and go.work.
// testdata/workspace-ccead9df holds each file as <path>.txt, so no tool
// reads the go.mod files as modules.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('testdata/workspace-ccead9df/', import.meta.url));

// workspaceFile reads a file of the workspace by repository path; a file it
// lacks reads as undefined.
export function workspaceFile(path) {
  const file = `${root}${path}.txt`;
  if (!fs.existsSync(file)) return undefined;
  return fs.readFileSync(file, 'utf8');
}

// The workspace's files, as git ls-files lists them.
export const WORKSPACE_FILES = fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/').slice(0, -'.txt'.length))
  .sort();

// The workspace's go.mod files.
export const WORKSPACE_GO_MODS = WORKSPACE_FILES.filter(file => file === 'go.mod' || file.endsWith('/go.mod'));

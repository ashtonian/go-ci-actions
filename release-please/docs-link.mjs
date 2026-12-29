// Links to this action's documentation, for the failures that point there.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const REPOSITORY = 'ashtonian/go-ci-actions';

// docsUrl returns the URL of anchor on a page of docs/release-please/ (its
// file name without the extension) as the version running from dir has it,
// which the rules a tool applies are written for. A runner downloads an
// action to _actions/<owner>/<repo>/<ref>, and install.cjs places the
// repository in a directory named by its commit, so either directory names
// the version. A checkout of the repository has no such name, and links main.
export function docsUrl(page, anchor, dir = HERE) {
  const downloaded = /\/_actions\/([^/]+\/[^/]+)\/(.+)\/release-please$/.exec(dir);
  const installed = /\/([0-9a-f]{40})\/release-please$/.exec(dir);
  let repository = REPOSITORY;
  let ref = 'main';
  if (downloaded) [, repository, ref] = downloaded;
  else if (installed) [, ref] = installed;
  const encodedRef = ref.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${encodedRef}/docs/release-please/${page}.md#${anchor}`;
}

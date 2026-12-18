// Links to this action's documentation, for the failures that point there.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// docsUrl returns the URL of anchor in docs/release-please.md as the version
// running from dir has it. A runner downloads an action to
// _actions/<owner>/<repo>/<ref>, so the directory names the ref the workflow
// pins, which the rules a tool applies are written for. A checkout of the
// repository has no such name, and links main.
export function docsUrl(anchor, dir = HERE) {
  const downloaded = /\/_actions\/([^/]+\/[^/]+)\/(.+)\/release-please$/.exec(dir);
  const [, repository, ref] = downloaded ?? ['', 'ashtonian/go-ci-actions', 'main'];
  const encodedRef = ref.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${encodedRef}/docs/release-please.md#${anchor}`;
}

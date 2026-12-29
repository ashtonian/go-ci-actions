import assert from 'node:assert/strict';
import test from 'node:test';
import { docsUrl } from './docs-link.mjs';

test('a link names the ref the runner downloaded the action at, the commit an install is named for, and main from a checkout', () => {
  const sha = 'a'.repeat(40);
  const cases = [
    [`/home/runner/work/_actions/ashtonian/go-ci-actions/${sha}/release-please`, `ashtonian/go-ci-actions/blob/${sha}`],
    ['/__w/_actions/ashtonian/go-ci-actions/v1.15.0/release-please', 'ashtonian/go-ci-actions/blob/v1.15.0'],
    ['/home/runner/work/_actions/fork/go-ci-actions/feat/a#b/release-please', 'fork/go-ci-actions/blob/feat/a%23b'],
    ['/home/runner/work/go-ci-actions/go-ci-actions/release-please', 'ashtonian/go-ci-actions/blob/main'],
    [`/home/dev/.cache/go-ci-actions/${sha}/release-please`, `ashtonian/go-ci-actions/blob/${sha}`],
    ['/home/dev/src/go-ci-actions/release-please', 'ashtonian/go-ci-actions/blob/main'],
  ];
  for (const [dir, at] of cases) {
    assert.equal(docsUrl('release-notes', 'commit-messages', dir), `https://github.com/${at}/docs/release-please/release-notes.md#commit-messages`);
  }
});

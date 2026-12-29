// Everything this engine takes from release-please: its public API, the
// internals it reaches under build/src, the parser it resolves through the
// package, and the replacing of its methods. No other module here names the
// package (upstream.test.mjs), so what a new release-please must still
// export is this file's list.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { VERSION } from 'release-please';
import { PullRequestBody } from 'release-please/build/src/util/pull-request-body.js';

export { GitHub, Manifest, VERSION, registerPlugin, setLogger } from 'release-please';
export { DefaultChangelogNotes } from 'release-please/build/src/changelog-notes/default.js';
export { parseConventionalCommits } from 'release-please/build/src/commit.js';
export { FileNotFoundError } from 'release-please/build/src/errors/index.js';
export { buildPlugin } from 'release-please/build/src/factories/plugin-factory.js';
export { buildStrategy } from 'release-please/build/src/factory.js';
export { DEFAULT_LABELS, ROOT_PROJECT_PATH } from 'release-please/build/src/manifest.js';
export { ManifestPlugin } from 'release-please/build/src/plugin.js';
export { LinkedVersions } from 'release-please/build/src/plugins/linked-versions.js';
export { mergeUpdates } from 'release-please/build/src/updaters/composite.js';
export { Generic } from 'release-please/build/src/updaters/generic.js';
export { BranchName } from 'release-please/build/src/util/branch-name.js';
export { CommitExclude } from 'release-please/build/src/util/commit-exclude.js';
export { CommitSplit } from 'release-please/build/src/util/commit-split.js';
export { TagName } from 'release-please/build/src/util/tag-name.js';
export { Version } from 'release-please/build/src/version.js';
export { DefaultVersioningStrategy } from 'release-please/build/src/versioning-strategies/default.js';
export { PullRequestBody };

// Resolves as release-please's own modules under build/src do.
const internal = createRequire(import.meta.resolve('release-please/build/src/commit.js'));

// The parser parseConventionalCommits calls, which the package does not
// export: release-please's own dependency, at the version it installed.
export const conventionalCommitsParser = internal('@conventional-commits/parser');

// internalSource returns the text of a module under build/src, for a test
// that holds release-please to an order of calls no API states.
export function internalSource(module) {
  const file = internal.resolve(`./${module}`);
  return readFileSync(file, 'utf8');
}

// replaceMethods puts each of methods on target, an object, class or
// prototype of release-please's, in place of its method of that name, and
// returns target. A name target has no method for is refused: nothing in
// release-please would call the replacement.
export function replaceMethods(target, methods) {
  const owner = typeof target === 'function' ? target.name : target.constructor.name;
  for (const [name, method] of Object.entries(methods)) {
    if (typeof target[name] !== 'function') {
      throw new Error(`release-please ${VERSION} has no ${owner} method ${name} to replace`);
    }
    target[name] = method;
  }
  return target;
}

const stockParse = PullRequestBody.parse;
const stockToString = PullRequestBody.prototype.toString;

// stockParseBody and stockRenderBody are release-please's own reading and
// rendering of a release pull request's body, whatever replaces them.
export function stockParseBody(body, logger) {
  return stockParse.call(PullRequestBody, body, logger);
}

export function stockRenderBody(pullRequestBody) {
  return stockToString.call(pullRequestBody);
}

// replacePullRequestBody puts parse in place of PullRequestBody.parse and
// render, called as a method of the body, in place of its toString, for
// every body release-please builds or reads. It is idempotent.
export function replacePullRequestBody({ parse, render }) {
  replaceMethods(PullRequestBody, { parse });
  replaceMethods(PullRequestBody.prototype, { toString: render });
}

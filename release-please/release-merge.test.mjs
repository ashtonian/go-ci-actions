import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BY_HAND, PULL_NUMBER, RELEASE_BRANCH, RELEASE_LABEL, RELEASE_NOTES, REPOSITORY, STAGED_RUN, TITLE, env, pullRequest, scratch } from './release-fixture.mjs';

const MERGE = fileURLToPath(new URL('release-merge.mjs', import.meta.url));
const RELEASE_REF = `refs/heads/${RELEASE_BRANCH}`;
// The branch release PR number's merge waits for CI on.
const staging = (number = PULL_NUMBER) => `release-merge/${number}`;
const STAGING_REF = `refs/heads/${staging()}`;
// Waits that end within a test's time.
const SHORT_CI_WAIT = ['--ci-wait', '1', '--ci-poll', '1'];
const MERGER = { name: 'merger', email: 'merger@example.com' };

// make release-merge from a clone that makes commits as MERGER (identity
// false: as no one) and signs them with an SSH key of its own (signing
// false: one that names a key it lacks), over a workspace whose
// release-please files are files (scratch's). The fixture's runs plus the
// clone, the requests that wrote to GitHub, and the moves of another push at
// either point of the merge's push.
function merging(t, { signing = true, identity = true, files } = {}) {
  const fixture = scratch(t, files);
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'release-merge-key-'));
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }));
  const key = path.join(keys, 'signing-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'release-merge test', '-f', key]);
  const checkout = fixture.clone();
  const config = (...args) => execFileSync('git', ['-C', checkout, 'config', ...args], { env });
  // With useConfigOnly git never makes up an identity from the host's name,
  // which one machine's name allows and another's does not.
  config('user.useConfigOnly', 'true');
  if (identity) {
    config('user.name', MERGER.name);
    config('user.email', MERGER.email);
  }
  config('gpg.format', 'ssh');
  config('user.signingkey', signing ? key : path.join(keys, 'no-such-key'));
  const merge = (args = []) => fixture.run(MERGE, ['--checkout', checkout, ...args]);
  const writes = async () => (await fixture.requests()).filter(request => request.method !== 'GET').map(request => `${request.method} ${request.url.pathname}`);
  // Runs script on the remote as another push between the check's read
  // and the merge's push would: before the remote advertises its refs to
  // the push, which the push's leases then compare (remote.origin.receivepack
  // runs it ahead of git receive-pack); or after, as the push lands, which
  // the remote's own update of each ref it is sent from the commit
  // advertised then refuses (a pre-push hook runs it). at is the push it
  // runs on: 'landing', once a release-merge/* branch holds a staged merge,
  // or 'staging', while none does.
  const anotherPush = (when, script, { at = 'landing' } = {}) => {
    const staged = `[ -n "$(git --git-dir ${fixture.remote} for-each-ref refs/heads/release-merge/)" ]`;
    const guarded = `if ${at === 'landing' ? '' : '! '}${staged}; then ${script}; fi`;
    if (when === 'after the check') {
      const wrapper = path.join(keys, 'receive-pack');
      fs.writeFileSync(wrapper, `#!/bin/sh\nset -e\n${guarded}\nexec git receive-pack "$@"\n`, { mode: 0o755 });
      config('remote.origin.receivepack', wrapper);
      return;
    }
    const hook = path.join(checkout, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(hook, `#!/bin/sh\nset -e\n${guarded}\n`, { mode: 0o755 });
  };
  const remoteRef = ref => fixture.remoteGit('for-each-ref', '--format=%(objectname)', ref);
  const parents = commit => fixture.remoteGit('log', '-1', '--format=%P', commit).split(' ');
  const treeOf = commit => fixture.remoteGit('rev-parse', `${commit}^{tree}`);
  const pull = number => fixture.api.get(`repos/${REPOSITORY}/pulls/${number}`);
  return { ...fixture, checkout, merge, writes, anotherPush, remoteRef, parents, treeOf, pull };
}

const okLine = (head, target) =>
  `go.work.sum: ${RELEASE_BRANCH} at ${head}, merged into origin/main at ${target}, holds the 1 go.mod checksum its release of 2 modules requires; merge it with --match-head-commit ${head}`;
const runUrl = id => `https://github.com/${REPOSITORY}/actions/runs/${id}`;
// The staging push of release PR number's merge: main held at onto, the
// release branch at head, the merge pushed to its staging branch, which was
// at from.
const stageCommand = (checkout, onto, head, merge, { number = PULL_NUMBER, from = '' } = {}) =>
  `git -C ${checkout} push --atomic --force-with-lease=refs/heads/main:${onto} --force-with-lease=${RELEASE_REF}:${head} --force-with-lease=refs/heads/${staging(number)}:${from} origin ${onto}:refs/heads/main ${head}:${RELEASE_REF} ${merge}:refs/heads/${staging(number)}`;
const stagedLine = (merge, number = PULL_NUMBER) => `staged release PR #${number}'s merge ${merge} on ${staging(number)}, where CI runs on it`;
// The fixture's passing push run on a staged merge.
const ciLine = merge => `CI passed on ${merge}: ci.yml run ${STAGED_RUN} (${runUrl(STAGED_RUN)})`;
// The merge's push: main from onto to merge, the release branch held at
// head, and the branch merge was staged on deleted.
const pushCommand = (checkout, onto, head, merge, number = PULL_NUMBER) =>
  `git -C ${checkout} push --atomic --force-with-lease=refs/heads/main:${onto} --force-with-lease=${RELEASE_REF}:${head} --force-with-lease=refs/heads/${staging(number)}:${merge} origin ${merge}:refs/heads/main ${head}:${RELEASE_REF} :refs/heads/${staging(number)}`;
// What a merge staged, passing CI and pushed prints, staging to push.
const landingLines = (checkout, onto, head, merge, number = PULL_NUMBER) => [
  `staging: ${stageCommand(checkout, onto, head, merge, { number })}`,
  stagedLine(merge, number),
  ciLine(merge),
  `merging: ${pushCommand(checkout, onto, head, merge, number)}`,
];
// The merge a staging push printed in line pushes.
const stagedIn = line => /origin [0-9a-f]{40}:refs\/heads\/main \S+ ([0-9a-f]{40}):refs\/heads\/release-merge\/\d+$/.exec(line)?.[1];

test('a release PR the check passes is merged as a signed merge of its head onto the main the check read, staged for CI first, its branch left in place', async t => {
  const { git, releasePullRequest, merge, writes, checkout, remoteGit, remoteRef, parents, pull } = merging(t);
  const head = releasePullRequest();
  const target = git('rev-parse', 'main');

  const run = await merge();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const merged = remoteRef('refs/heads/main');
  assert.deepEqual(parents(merged), [target, head]);
  assert.equal(remoteGit('log', '-1', '--format=%T', merged), remoteGit('rev-parse', `${head}^{tree}`));
  assert.equal(remoteGit('log', '-1', '--format=%B', merged), `${TITLE} (#${PULL_NUMBER})`);
  const merger = `${MERGER.name} <${MERGER.email}>`;
  assert.equal(remoteGit('log', '-1', '--format=%an <%ae>|%cn <%ce>', merged), `${merger}|${merger}`);
  assert.match(remoteGit('cat-file', 'commit', merged), /^gpgsig -----BEGIN SSH SIGNATURE-----$/m);
  // GitHub deletes it, where the repository deletes merged branches.
  assert.equal(remoteRef(RELEASE_REF), head);
  assert.equal(remoteRef(STAGING_REF), '');
  assert.equal(run.stdout, [
    okLine(head, target),
    ...landingLines(checkout, target, head, merged),
    `merged release PR #${PULL_NUMBER} as ${merged} onto ${target}`,
    '',
  ].join('\n'));
  const shown = await pull(PULL_NUMBER);
  assert.deepEqual({ state: shown.state, merged: shown.merged, merge: shown.merge_commit_sha }, { state: 'closed', merged: true, merge: merged });
  assert.deepEqual(await writes(), []);
});

// A repository that keeps release-please's files elsewhere names them: the
// merge checks the release PR against the manifest --manifest-file names and
// requires the labels the config --config-file names gives.
test('the merge reads the config and manifest the flags name', async t => {
  const files = { configFile: 'release/config.json', manifestFile: 'release/manifest.json' };
  const { git, push, releasePullRequest, merge, remoteRef, parents, api, checkout } = merging(t, { files });
  push({ [files.configFile]: `{"label": "${RELEASE_LABEL},release", "separate-pull-requests": false, "packages": {"core": {}, "provider": {}}}\n` }, 'chore: label');
  const head = releasePullRequest();
  const target = git('rev-parse', 'main');
  const flags = ['--config-file', files.configFile, '--manifest-file', files.manifestFile];

  let run = await merge(flags);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(run.stdout.startsWith(`error: release PR #${PULL_NUMBER} lacks 'release', which release-please finds a merged release PR by:`), run.stdout);

  await api.post(`repos/${REPOSITORY}/issues/${PULL_NUMBER}/labels`, { labels: ['release'] });
  run = await merge(flags);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const merged = remoteRef('refs/heads/main');
  assert.deepEqual(parents(merged), [target, head]);
  assert.ok(run.stdout.startsWith(`${okLine(head, target)}\n${landingLines(checkout, target, head, merged).join('\n')}\n`), run.stdout);
  assert.ok(run.stdout.endsWith(`merged release PR #${PULL_NUMBER} as ${merged} onto ${target}\n`), run.stdout);
});

// GitHub can handle a push that merges the release PR and deletes its
// branch in either order. Taking the deletion first, it closes the release
// PR unmerged with its head already in main, where nothing reopens it, and
// release-please never tags the release (v0.28.0's release, #588). The merge
// leaves the branch, so either order merges it.
test('the release PR is merged whichever order GitHub handles main and its branch in', async t => {
  for (const handles of ['main first', 'branch first']) {
    await t.test(handles, async t => {
      const fixture = merging(t);
      fixture.github.handles = handles;
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');

      // Past the default --settle-wait, and short enough to fail fast without the fix.
      const run = await fixture.merge(['--merged-wait', '11']);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const merged = fixture.remoteRef('refs/heads/main');
      assert.deepEqual(fixture.parents(merged), [target, head]);
      const shown = await fixture.pull(PULL_NUMBER);
      assert.deepEqual({ state: shown.state, merged: shown.merged, merge: shown.merge_commit_sha }, { state: 'closed', merged: true, merge: merged });
      assert.ok(run.stdout.endsWith(`merged release PR #${PULL_NUMBER} as ${merged} onto ${target}\n`), run.stdout);
    });
  }
});

// The remote's hook for a merge that lands: the first push to main deletes
// the release branch, and with landOn also lands that push on main's head
// after the merge.
function onMergeLanding(fixture, { landOn = false } = {}) {
  // As on a host whose name git makes no identity from, as CI's.
  fixture.remoteGit('config', 'user.useConfigOnly', 'true');
  const once = path.join(fixture.remote, 'landed-once');
  const after = landOn ? `x=$(git -c user.name=another -c user.email=another@example.com commit-tree "$new^{tree}" -p "$new" -m 'feat(core): after the release'); git update-ref refs/heads/main "$x"; ` : '';
  fs.writeFileSync(path.join(fixture.remote, 'hooks', 'post-receive'), `#!/bin/sh
while read old new ref; do
  if [ "$ref" = refs/heads/main ] && [ ! -e ${once} ]; then touch ${once}; git update-ref -d ${RELEASE_REF}; ${after}fi
done
`, { mode: 0o755 });
}

// GitHub closes the release PR unmerged if its branch is deleted before
// GitHub takes in the merge, and then refuses to reopen it, its head being
// in main whatever the branch holds since (#588). A new release PR, from the
// branch at a commit with the merge's tree on the head merged, merged onto
// the merge, lands the release with nothing more in it.
test('a release PR GitHub closes unmerged once its merge has landed is replaced and the release landed', async t => {
  const fixture = merging(t);
  fixture.github.handles = 'branch first';
  const head = fixture.releasePullRequest();
  const target = fixture.git('rev-parse', 'main');
  onMergeLanding(fixture);

  const run = await fixture.merge(['--settle-wait', '1']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const landed = fixture.remoteRef('refs/heads/main');
  const [merge, replacement] = fixture.parents(landed);
  assert.deepEqual(fixture.parents(merge), [target, head]);
  assert.deepEqual(fixture.parents(replacement), [head]);
  const tree = fixture.treeOf(head);
  assert.deepEqual([merge, replacement, landed].map(fixture.treeOf), [tree, tree, tree]);
  const next = PULL_NUMBER + 1;
  assert.equal(fixture.remoteGit('log', '-1', '--format=%B', landed), `${TITLE} (#${next})`);
  assert.equal(fixture.remoteGit('log', '-1', '--format=%B', replacement), TITLE);
  assert.match(fixture.remoteGit('cat-file', 'commit', replacement), /^gpgsig -----BEGIN SSH SIGNATURE-----$/m);
  assert.match(fixture.remoteGit('cat-file', 'commit', landed), /^gpgsig -----BEGIN SSH SIGNATURE-----$/m);

  const closed = await fixture.pull(PULL_NUMBER);
  assert.deepEqual({ state: closed.state, merged: closed.merged, labels: closed.labels }, { state: 'closed', merged: false, labels: [] });
  const opened = await fixture.pull(next);
  assert.deepEqual(
    { state: opened.state, merged: opened.merged, merge: opened.merge_commit_sha, title: opened.title, body: opened.body, labels: opened.labels.map(label => label.name) },
    { state: 'closed', merged: true, merge: landed, title: TITLE, body: RELEASE_NOTES, labels: [RELEASE_LABEL] },
  );
  const stuck = `GitHub has shown release PR #${PULL_NUMBER} closed unmerged for 1 s since its merge ${merge} landed on main`;
  assert.equal(run.stdout, [
    okLine(head, target),
    ...landingLines(fixture.checkout, target, head, merge),
    `${stuck}; GitHub reopens no pull request whose head is in main, so a new release PR takes its place`,
    `moving its branch: git -C ${fixture.checkout} push --atomic --force-with-lease=refs/heads/main:${merge} --force-with-lease=${RELEASE_REF}: origin ${merge}:refs/heads/main ${replacement}:${RELEASE_REF}`,
    `opened release PR #${next} from ${RELEASE_BRANCH} at ${replacement}, with #${PULL_NUMBER}'s title, description and labels`,
    ...landingLines(fixture.checkout, merge, replacement, landed, next),
    `merged release PR #${next} as ${landed} onto ${merge}, in place of release PR #${PULL_NUMBER}`,
    '',
  ].join('\n'));
  assert.equal(fixture.remoteRef(`refs/heads/${staging(next)}`), '');
  assert.deepEqual(await fixture.writes(), [
    `POST /repos/${REPOSITORY}/pulls`,
    `POST /repos/${REPOSITORY}/issues/${next}/labels`,
    `DELETE /repos/${REPOSITORY}/issues/${PULL_NUMBER}/labels/${encodeURIComponent(RELEASE_LABEL)}`,
  ]);
});

// A push that lands on the merge before the merge's push reads the remote's
// refs: the merge landed, and the release PR is merged with it, but nothing
// is merged onto it, since that would release the push under the release
// PR's notes.
test('a push that lands on the merge leaves it merged, or unmerged and named', async t => {
  for (const handles of ['main first', 'branch first']) {
    await t.test(handles, async t => {
      const fixture = merging(t);
      fixture.github.handles = handles;
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      onMergeLanding(fixture, { landOn: true });

      const run = await fixture.merge(['--settle-wait', '1']);
      const after = fixture.remoteRef('refs/heads/main');
      const [merge] = fixture.parents(after);
      assert.deepEqual(fixture.parents(merge), [target, head]);
      const lines = run.stdout.split('\n');
      assert.deepEqual(lines.slice(0, 6), [
        okLine(head, target),
        ...landingLines(fixture.checkout, target, head, merge),
        `main moved on to ${after} after the merge ${merge} landed`,
      ]);
      const shown = await fixture.pull(PULL_NUMBER);
      if (handles === 'main first') {
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.deepEqual([shown.merged, shown.merge_commit_sha], [true, merge]);
        assert.deepEqual(lines.slice(6), [`merged release PR #${PULL_NUMBER} as ${merge} onto ${target}`, '']);
        return;
      }
      assert.equal(run.status, 2, run.stdout + run.stderr);
      assert.deepEqual([shown.state, shown.merged], ['closed', false]);
      assert.equal(fixture.remoteRef(RELEASE_REF), '');
      assert.ok(run.stderr.endsWith(`release-merge failed: GitHub has shown release PR #${PULL_NUMBER} closed unmerged for 1 s since its merge ${merge} landed on main. The release is on main as ${merge}, and release-please tags it only once GitHub shows a release PR merged with it, but main is at ${after} now: another push landed on the merge, and a merge onto it would release that push's commits under the release PR's notes. Merge nothing else and follow "Release PR left unmerged" in docs/release-please.md's Operations: read gh pr view ${PULL_NUMBER} -R ${REPOSITORY} --json state,mergeCommit\n`), run.stderr);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

// GitHub refusing the new release PR leaves the release where it is, the
// release branch at the new head, for a person to land.
test('a new release PR GitHub refuses leaves the release named', async t => {
  const fixture = merging(t);
  fixture.github.handles = 'branch first';
  const head = fixture.releasePullRequest();
  onMergeLanding(fixture);
  fixture.github.refuse = (url, { method }) => (method === 'POST' && url.pathname === `/repos/${REPOSITORY}/pulls`
    ? { status: 403, body: { message: 'Resource not accessible by personal access token' } }
    : undefined);

  const run = await fixture.merge(['--settle-wait', '1']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  const merge = fixture.remoteRef('refs/heads/main');
  const moved = fixture.remoteRef(RELEASE_REF);
  assert.deepEqual(fixture.parents(moved), [head]);
  assert.equal(fixture.treeOf(moved), fixture.treeOf(merge));
  assert.match(run.stderr, new RegExp(`but POST http://127\\.0\\.0\\.1:\\d+/repos/${REPOSITORY}/pulls: HTTP 403: Resource not accessible by personal access token\\. Merge nothing else and follow "Release PR left unmerged" in docs/release-please\\.md's Operations: read gh pr view ${PULL_NUMBER} -R ${REPOSITORY} --json state,mergeCommit\\n$`));
  assert.deepEqual(await fixture.writes(), [`POST /repos/${REPOSITORY}/pulls`]);
});

// A rebuild that lands as the merge's push does, after the remote has
// advertised its refs: the push sends nothing for the release branch, so
// main moves to the merge. GitHub shows the release PR merged if it takes
// in main first; taking the branch first, it follows the rebuild, which has
// the merge's tree when built on the main the check read, and a merge of
// that onto the merge lands the release. Any other rebuild is left for a
// person, with the merge on main.
test('a release PR rebuilt as the merge lands is merged at the rebuild, or left with the merge named', async t => {
  const cases = [
    { name: 'GitHub takes in main first', handles: 'main first', landed: 'first' },
    { name: 'GitHub takes in the branch first', handles: 'branch first', landed: 'second' },
    { name: 'GitHub takes in the branch first, and the rebuild releases something else', handles: 'branch first', files: { 'NOTES.md': 'more\n' } },
  ];
  for (const { name, handles, files, landed } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      fixture.github.handles = handles;
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      // A rebuild on the main the check read: the head's tree, or another.
      let tree = `${head}^{tree}`;
      if (files !== undefined) {
        fixture.git('switch', '-q', '-C', 'rebuild', head);
        const other = fixture.commit(files, TITLE);
        fixture.git('push', '-q', 'origin', `${other}:refs/rebuilds/next`);
        fixture.git('switch', '-q', 'main');
        tree = `${other}^{tree}`;
      }
      const rebuilt = fixture.remoteGit('commit-tree', tree, '-p', 'main', '-m', TITLE);
      fixture.anotherPush('during the push', `git --git-dir ${fixture.remote} update-ref ${RELEASE_REF} ${rebuilt}`);

      const run = await fixture.merge(['--settle-wait', '1', '--merged-wait', '5']);
      const main = fixture.remoteRef('refs/heads/main');
      const lines = run.stdout.split('\n');
      const merge = stagedIn(lines[1]);
      assert.deepEqual(lines.slice(0, 5), [okLine(head, target), ...landingLines(fixture.checkout, target, head, merge)]);
      const shown = await fixture.pull(PULL_NUMBER);
      if (landed === 'first') {
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(main, merge);
        assert.deepEqual([shown.merged, shown.merge_commit_sha], [true, merge]);
        assert.deepEqual(lines.slice(5), [`merged release PR #${PULL_NUMBER} as ${merge} onto ${target}`, '']);
        return;
      }
      const stuck = `GitHub has shown release PR #${PULL_NUMBER} at ${rebuilt}, not ${head}, for 1 s since its merge ${merge} landed on main: ${RELEASE_BRANCH} moved as the merge landed`;
      if (landed === 'second') {
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.deepEqual(fixture.parents(main), [merge, rebuilt]);
        assert.equal(fixture.treeOf(main), fixture.treeOf(merge));
        assert.equal(fixture.remoteGit('log', '-1', '--format=%B', main), `${TITLE} (#${PULL_NUMBER})`);
        assert.deepEqual([shown.merged, shown.merge_commit_sha], [true, main]);
        assert.deepEqual(lines.slice(5), [
          `${stuck}; merging that head, which holds the merge's tree, onto ${merge}`,
          ...landingLines(fixture.checkout, merge, rebuilt, main),
          `merged release PR #${PULL_NUMBER} as ${main} onto ${merge}`,
          '',
        ]);
        return;
      }
      assert.equal(run.status, 2, run.stdout + run.stderr);
      assert.equal(main, merge);
      assert.deepEqual([shown.state, shown.merged], ['open', false]);
      assert.ok(run.stderr.endsWith(`release-merge failed: ${stuck}. The release is on main as ${merge}, and release-please tags it only once GitHub shows a release PR merged with it, but ${rebuilt} does not hold the merge's tree, so a merge of it would not release what ${merge} does. Merge nothing else and follow "Release PR left unmerged" in docs/release-please.md's Operations: read gh pr view ${PULL_NUMBER} -R ${REPOSITORY} --json state,mergeCommit\n`), run.stderr);
    });
  }
});

// Another push between the check's read and the merge's push merges
// nothing: the leases refuse one that lands before the remote advertises
// its refs to the push, the remote one to main that lands as the push does,
// and either refusal is the whole push's (--atomic). The push never deletes
// the release branch, so GitHub has nothing to close the release PR on. A
// rebuild that lands as the push does is the test above's.
test('another push to main, or a rebuild before the merge\'s push reads the remote, merges nothing', async t => {
  const cases = [
    {
      name: 'main moved after the check',
      when: 'after the check',
      move: ({ remote, remoteGit }) => {
        const moved = remoteGit('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'feat(core): concurrent');
        return { ref: 'refs/heads/main', to: moved, script: `git --git-dir ${remote} update-ref refs/heads/main ${moved}` };
      },
    },
    // A main moved back is one the merge would fast-forward: only the lease
    // on main refuses it.
    {
      name: 'main moved back after the check',
      when: 'after the check',
      earlier: ({ push }) => push({ 'NOTES.md': 'notes\n' }, 'docs: notes'),
      move: ({ remote, remoteGit }) => {
        const moved = remoteGit('rev-parse', 'main~1');
        return { ref: 'refs/heads/main', to: moved, script: `git --git-dir ${remote} update-ref refs/heads/main ${moved}` };
      },
    },
    {
      name: 'release PR rebuilt after the check',
      when: 'after the check',
      move: ({ remote, remoteGit }) => {
        const moved = remoteGit('commit-tree', `${RELEASE_BRANCH}^{tree}`, '-p', 'main', '-m', TITLE);
        return { ref: RELEASE_REF, to: moved, script: `git --git-dir ${remote} update-ref ${RELEASE_REF} ${moved}` };
      },
    },
    {
      name: 'main moved during the push',
      when: 'during the push',
      move: ({ remote, remoteGit }) => {
        const moved = remoteGit('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'feat(core): concurrent');
        return { ref: 'refs/heads/main', to: moved, script: `git --git-dir ${remote} update-ref refs/heads/main ${moved}` };
      },
    },
  ];
  for (const { name, when, earlier, move } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      earlier?.(fixture);
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      const moved = move(fixture);
      fixture.anotherPush(when, moved.script);
      const want = { 'refs/heads/main': target, [RELEASE_REF]: head, [moved.ref]: moved.to };

      const run = await fixture.merge();
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(fixture.remoteRef('refs/heads/main'), want['refs/heads/main']);
      assert.equal(fixture.remoteRef(RELEASE_REF), want[RELEASE_REF]);
      const why = moved.ref === RELEASE_REF
        ? `${RELEASE_BRANCH} is at ${moved.to}, not ${head}, the head the check passed`
        : `main is at ${moved.to}, not ${target}, the main the check read`;
      const lines = run.stdout.split('\n');
      const merge = stagedIn(lines[1]);
      assert.deepEqual(lines.slice(0, 5), [okLine(head, target), ...landingLines(fixture.checkout, target, head, merge)]);
      assert.deepEqual(lines.slice(5), [
        `error: GitHub refused the merge's push: ${why}. Wait for release-pr to rebuild the release PR on main's head, then run it again`,
        `release PR #${PULL_NUMBER} not merged`,
        '',
      ]);
      // The atomic push kept the staged merge with the rest.
      assert.equal(fixture.remoteRef(STAGING_REF), merge);
      const shown = await fixture.pull(PULL_NUMBER);
      assert.deepEqual([shown.state, shown.merged], ['open', false]);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

// A push the remote refuses with no ref moved (credentials, a hook, a
// branch rule such as GitHub's required status checks) merges nothing and
// says so, whether it refuses the staging push or the merge's own.
test('a push the remote refuses for another reason merges nothing', async t => {
  const cases = [
    { name: 'every push refused', hook: 'echo "pushes refused" >&2\nexit 1', refused: "error: GitHub refused staging the merge: git push exited 1, and every ref is where the check read it. Read git's message above, then run it again" },
    {
      name: 'a push to main refused',
      hook: 'while read old new ref; do if [ "$ref" = refs/heads/main ]; then echo "pushes refused" >&2; exit 1; fi; done',
      refused: "error: GitHub refused the merge's push: git push exited 1, and every ref is where the check read it. Read git's message above, then run it again",
    },
  ];
  for (const { name, hook, refused } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      fs.writeFileSync(path.join(fixture.remote, 'hooks', 'pre-receive'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });

      const run = await fixture.merge();
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.equal(fixture.remoteRef('refs/heads/main'), target);
      assert.equal(fixture.remoteRef(RELEASE_REF), head);
      assert.match(run.stderr, /pushes refused/);
      assert.ok(run.stdout.endsWith([refused, `release PR #${PULL_NUMBER} not merged`, ''].join('\n')), run.stdout);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

// The staging push holds main and the release branch under the leases the
// merge's push does, so a move before it stages nothing; a move once it has
// staged leaves the staged merge stale, and the wait for CI stops on it.
test('a push to main or a rebuild before or after staging stages nothing or lands nothing', async t => {
  const moveMain = ({ remote, remoteGit }) => {
    const moved = remoteGit('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'feat(core): concurrent');
    return { moved, script: `git --git-dir ${remote} update-ref refs/heads/main ${moved}` };
  };
  const rebuild = ({ remote, remoteGit }) => {
    const moved = remoteGit('commit-tree', `${RELEASE_BRANCH}^{tree}`, '-p', 'main', '-m', TITLE);
    return { moved, script: `git --git-dir ${remote} update-ref ${RELEASE_REF} ${moved}` };
  };
  const cases = [
    { name: 'main moved before staging', when: 'after the check', move: moveMain, why: (moved, target) => `GitHub refused staging the merge: main is at ${moved}, not ${target}, the main the check read` },
    { name: 'release PR rebuilt before staging', when: 'after the check', move: rebuild, why: (moved, target, head) => `GitHub refused staging the merge: ${RELEASE_BRANCH} is at ${moved}, not ${head}, the head the check passed` },
    { name: 'main moved as the merge staged', when: 'during the push', move: moveMain, stale: (moved, target) => `main is at ${moved}, not ${target}` },
    { name: 'release PR rebuilt as the merge staged', when: 'during the push', move: rebuild, stale: (moved, target, head) => `${RELEASE_BRANCH} is at ${moved}, not ${head}` },
  ];
  for (const { name, when, move, why, stale } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      const { moved, script } = move(fixture);
      fixture.anotherPush(when, script, { at: 'staging' });

      const run = await fixture.merge();
      assert.equal(run.status, 1, run.stdout + run.stderr);
      const lines = run.stdout.split('\n');
      const rebuildMessage = "Wait for release-pr to rebuild the release PR on main's head, then run it again";
      if (why !== undefined) {
        assert.equal(fixture.remoteRef(STAGING_REF), '');
        assert.deepEqual(lines.slice(2), [`error: ${why(moved, target, head)}. ${rebuildMessage}`, `release PR #${PULL_NUMBER} not merged`, '']);
        return;
      }
      const merge = stagedIn(lines[1]);
      // Nothing lands from the stale merge, so its branch goes.
      assert.equal(fixture.remoteRef(STAGING_REF), '');
      assert.deepEqual(lines.slice(2), [
        stagedLine(merge),
        `deleting: git -C ${fixture.checkout} push --atomic --force-with-lease=${STAGING_REF}:${merge} origin :${STAGING_REF}`,
        `error: ${merge}, staged on ${staging()}, is not the merge to release any more: ${stale(moved, target, head)}. ${rebuildMessage}`,
        `release PR #${PULL_NUMBER} not merged`,
        '',
      ]);
      assert.notEqual(fixture.remoteRef('refs/heads/main'), merge);
    });
  }
});

// GitHub marks a pull request merged by a push a second or two after the
// push, and can show it closed unmerged for a second before (#588): within
// --settle-wait, that is no verdict.
test('the merge waits for GitHub to show the release PR merged', async t => {
  const cases = [
    { name: 'shown open first', first: { state: 'open', merged: false } },
    { name: 'shown closed unmerged first', first: { state: 'closed', merged: false } },
    { name: 'shown a failed read first', first: 502 },
  ];
  for (const { name, first } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      let reads = 0;
      fixture.github.rewrite = (url, answer) => {
        if (url.pathname !== `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}`) return answer;
        reads++;
        if (reads > 2) return answer;
        if (first === 502) return { status: 502, body: {} };
        return { ...answer, body: { ...answer.body, ...first, merge_commit_sha: 'f'.repeat(40) } };
      };

      const run = await fixture.merge(['--settle-wait', '3']);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.equal(reads, 3);
      assert.ok(run.stdout.endsWith(`merged release PR #${PULL_NUMBER} as ${fixture.remoteRef('refs/heads/main')} onto ${target}\n`), run.stdout);
      assert.deepEqual(fixture.parents('main'), [target, head]);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

test('a pushed merge GitHub does not show as the release PR\'s merge fails', async t => {
  const unmerged = (url, answer) => (url.pathname === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}` ? { ...answer, body: { ...answer.body, state: 'open', merged: false } } : answer);
  const other = 'e'.repeat(40);
  const mergedAsOther = (url, answer) => (url.pathname === `/repos/${REPOSITORY}/pulls/${PULL_NUMBER}` ? { ...answer, body: { ...answer.body, merge_commit_sha: other } } : answer);
  for (const [name, rewrite, why] of [
    ['never shown merged', unmerged, `GitHub does not show pull request #${PULL_NUMBER} merged after 2 s`],
    ['shown merged as another commit', mergedAsOther, `GitHub shows it merged as ${other}`],
  ]) {
    await t.test(name, async t => {
      const fixture = merging(t);
      fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      fixture.github.rewrite = rewrite;

      const run = await fixture.merge(['--merged-wait', '2', '--settle-wait', '1']);
      assert.equal(run.status, 2, run.stdout + run.stderr);
      const merged = fixture.remoteRef('refs/heads/main');
      assert.ok(run.stderr.endsWith(`release-merge failed: pushed release PR #${PULL_NUMBER}'s merge ${merged} onto ${target}, but ${why}. release-please tags it only once GitHub shows it merged as ${merged}: read gh pr view ${PULL_NUMBER} -R ${REPOSITORY} --json state,mergeCommit\n`), run.stderr);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

// A release-pr run rebuilds the release PR once a release-please run of a
// push to main completes, and its own run may be under way: either would
// move the release branch the merge holds. Runs of other events or branches,
// and completed runs, rebuild nothing.
test('a rebuild of the release PR still to come refuses the merge', async t => {
  const run = (workflow, status, extra = {}) => ({ workflow, id: 100, name: workflow.replace(/\.yml$/, ''), status, event: 'push', head_branch: 'main', ...extra });
  const cases = [
    { name: 'a release-please run of a push to main in progress', runs: [run('release-please.yml', 'in_progress')], named: 'release-please run 100 (in progress, https://github.com/owner/repo/actions/runs/100)' },
    { name: 'a release-pr run queued', runs: [run('release-pr.yml', 'queued', { event: 'workflow_run', id: 101 })], named: 'release-pr run 101 (queued, https://github.com/owner/repo/actions/runs/101)' },
    {
      name: 'both, waiting and pending',
      runs: [run('release-please.yml', 'waiting', { id: 102 }), run('release-pr.yml', 'pending', { event: 'workflow_run', id: 103 })],
      named: 'release-please run 102 (waiting, https://github.com/owner/repo/actions/runs/102), release-pr run 103 (pending, https://github.com/owner/repo/actions/runs/103)',
    },
  ];
  for (const { name, runs, named } of cases) {
    for (const args of [[], ['--dry-run']]) {
      await t.test(`${name} ${args.join(' ')}`, async t => {
        const fixture = merging(t);
        const head = fixture.releasePullRequest();
        const target = fixture.git('rev-parse', 'main');
        fixture.github.runs = runs;

        const result = await fixture.merge(args);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.equal(result.stdout, [
          okLine(head, target),
          `error: release PR #${PULL_NUMBER} is still to be rebuilt: ${named}. A release-pr run rebuilds it once each release-please run of a push to main completes; wait for them, then run it again`,
          `release PR #${PULL_NUMBER} not merged`,
          '',
        ].join('\n'));
        assert.equal(fixture.remoteRef('refs/heads/main'), target);
        assert.deepEqual(await fixture.writes(), []);
      });
    }
  }
  await t.test('runs that rebuild nothing', async t => {
    const fixture = merging(t);
    fixture.releasePullRequest();
    fixture.github.runs = [
      run('release-please.yml', 'completed'),
      run('release-pr.yml', 'completed', { event: 'workflow_run' }),
      run('release-please.yml', 'in_progress', { event: 'workflow_dispatch' }),
      run('release-please.yml', 'in_progress', { head_branch: 'other' }),
      run('ci.yml', 'in_progress'),
    ];
    const result = await fixture.merge();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

// CI on the staged merge decides: the newest run of the CI workflow on it
// that says anything, and each status check main's rulesets and protection
// require. A failure refuses at once; anything still to come is waited for,
// up to --ci-wait.
const failure = { status: 'completed', conclusion: 'failure' };
const stagedCiRun = (id, conclusion, extra = {}) => ({
  workflow: 'ci.yml', id, name: 'ci', status: 'completed', conclusion, event: 'push', head_branch: staging(), head_sha: 'staged', run_started_at: '2026-01-02T00:00:00Z', ...extra,
});
const check = (name, conclusion, extra = {}) => ({ sha: 'staged', name, status: 'completed', conclusion, ...extra });
const checkUrl = i => `https://github.com/${REPOSITORY}/runs/${i}`;
const LEGACY = { enabled: true, required_status_checks: { enforcement_level: 'everyone', contexts: ['legacy'], checks: [{ context: 'legacy', app_id: null }] } };
const ciCases = [
  { name: 'its run failed', staged: failure, failed: () => `ci.yml run ${STAGED_RUN} concluded failure (${runUrl(STAGED_RUN)})` },
  { name: 'its run could not start', staged: { status: 'completed', conclusion: 'startup_failure' }, failed: () => `ci.yml run ${STAGED_RUN} concluded startup failure (${runUrl(STAGED_RUN)})` },
  { name: 'its run is under way', staged: { status: 'in_progress', conclusion: null }, pending: () => `ci.yml run ${STAGED_RUN} is in progress (${runUrl(STAGED_RUN)})` },
  { name: 'no run started on it', staged: undefined, pending: merge => `no run of ci.yml on ${merge} says anything yet` },
  { name: 'its run was cancelled', staged: { status: 'completed', conclusion: 'cancelled' }, pending: merge => `no run of ci.yml on ${merge} says anything yet: run ${STAGED_RUN} was cancelled` },
  { name: 'a later run passed', staged: failure, runs: [stagedCiRun(91, 'success')], passed: () => `ci.yml run 91 (${runUrl(91)})` },
  { name: 'the CI workflow --ci-workflow names', args: ['--ci-workflow', 'checks.yml'], runs: [stagedCiRun(92, 'success', { workflow: 'checks.yml' })], passed: () => `checks.yml run 92 (${runUrl(92)})` },
  { name: 'a required check failed', required: ['accepted'], checks: [check('accepted', 'failure')], failed: () => `'accepted' concluded failure (${checkUrl(1)})` },
  { name: 'a required check has not reported', required: ['accepted'], pending: merge => `'accepted' has not reported on ${merge}` },
  { name: 'a required check reported by another app', required: [{ context: 'accepted', integration_id: 1 }], checks: [check('accepted', 'success')], pending: merge => `'accepted' from app 1 has not reported on ${merge}` },
  { name: 'a required check under way', required: ['accepted'], checks: [check('accepted', null, { status: 'queued' })], pending: () => `'accepted' is queued (${checkUrl(1)})` },
  {
    name: 'required checks passed, one skipped',
    required: ['accepted', 'lint'],
    checks: [check('accepted', 'success'), check('lint', 'skipped')],
    passed: () => `ci.yml run ${STAGED_RUN} (${runUrl(STAGED_RUN)}), with the required checks 'accepted' (${checkUrl(1)}), 'lint' (${checkUrl(2)})`,
  },
  {
    name: 'a status branch protection requires passed',
    protection: LEGACY,
    statuses: [{ sha: 'staged', context: 'legacy', state: 'success', target_url: 'https://ci.example.com/1' }],
    passed: () => `ci.yml run ${STAGED_RUN} (${runUrl(STAGED_RUN)}), with the required checks 'legacy' (https://ci.example.com/1)`,
  },
  { name: 'a status branch protection requires failed', protection: LEGACY, statuses: [{ sha: 'staged', context: 'legacy', state: 'error', target_url: 'https://ci.example.com/1' }], failed: () => "'legacy' is error (https://ci.example.com/1)" },
  { name: 'branch protection that enforces nothing', protection: { ...LEGACY, required_status_checks: { ...LEGACY.required_status_checks, enforcement_level: 'off' } }, passed: () => `ci.yml run ${STAGED_RUN} (${runUrl(STAGED_RUN)})` },
];
test('the staged merge lands only once CI has passed on it', async t => {
  for (const tt of ciCases) {
    const { name, args = [], runs = [], required = [], checks = [], protection, statuses = [], passed, failed, pending } = tt;
    await t.test(name, async t => {
      const fixture = merging(t);
      const head = fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      // A case that names staged, undefined included, sets the staged run.
      const staged = 'staged' in tt ? tt.staged : fixture.github.staged;
      Object.assign(fixture.github, { staged, runs, required, checks, protection, statuses });

      const result = await fixture.merge([...args, ...SHORT_CI_WAIT]);
      const lines = result.stdout.split('\n');
      const merge = stagedIn(lines[1]);
      assert.equal(lines[2], stagedLine(merge));
      if (passed !== undefined) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(lines[3], `CI passed on ${merge}: ${passed(merge)}`);
        assert.deepEqual(fixture.parents(fixture.remoteRef('refs/heads/main')), [target, head]);
        return;
      }
      assert.equal(result.status, 1, result.stdout + result.stderr);
      const wanted = failed !== undefined
        ? [`error: CI failed on ${merge}: ${failed(merge)}. Rerun what failed if the code was not at fault, or fix it on main, then run it again`]
        : [`waiting for CI on ${merge}: ${pending(merge)}`, `error: CI has not passed on ${merge}, staged on ${staging()}, after 1 s: ${pending(merge)}. Run it again to keep waiting; a CI workflow with no run there lacks a trigger on a push to release-merge/**`];
      assert.deepEqual(lines.slice(3), [...wanted, `release PR #${PULL_NUMBER} not merged`, '']);
      assert.equal(fixture.remoteRef('refs/heads/main'), target);
      assert.equal(fixture.remoteRef(STAGING_REF), merge);
      assert.deepEqual(await fixture.writes(), []);
    });
  }
});

// A run that stops short of landing leaves the merge staged; the next run
// waits on and lands that same merge, or stages a new one when main or the
// release PR moved since.
test('a second run lands the merge the first staged, or stages it again once it is stale', async t => {
  await t.test('the same merge', async t => {
    const fixture = merging(t);
    const head = fixture.releasePullRequest();
    const target = fixture.git('rev-parse', 'main');
    fixture.github.staged = undefined;
    let run = await fixture.merge(SHORT_CI_WAIT);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const merge = fixture.remoteRef(STAGING_REF);
    assert.deepEqual(fixture.parents(merge), [target, head]);

    fixture.github.staged = { status: 'completed', conclusion: 'success' };
    run = await fixture.merge();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stdout, [
      okLine(head, target),
      `release PR #${PULL_NUMBER}'s merge ${merge} is staged on ${staging()}`,
      ciLine(merge),
      `merging: ${pushCommand(fixture.checkout, target, head, merge)}`,
      `merged release PR #${PULL_NUMBER} as ${merge} onto ${target}`,
      '',
    ].join('\n'));
    assert.equal(fixture.remoteRef('refs/heads/main'), merge);
    assert.equal(fixture.remoteRef(STAGING_REF), '');
  });
  await t.test('a stale merge', async t => {
    const fixture = merging(t);
    fixture.releasePullRequest();
    fixture.github.staged = undefined;
    let run = await fixture.merge(SHORT_CI_WAIT);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    const stale = fixture.remoteRef(STAGING_REF);

    fixture.push({ 'NOTES.md': 'notes\n' }, 'docs: notes');
    const head = fixture.releasePullRequest();
    const target = fixture.git('rev-parse', 'main');
    fixture.github.staged = { status: 'completed', conclusion: 'success' };
    run = await fixture.merge();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const merged = fixture.remoteRef('refs/heads/main');
    assert.deepEqual(fixture.parents(merged), [target, head]);
    const lines = run.stdout.split('\n');
    assert.deepEqual(lines.slice(1, 3), [`staging: ${stageCommand(fixture.checkout, target, head, merged, { from: stale })}`, stagedLine(merged)]);
  });
});

// Landing deletes the branch it staged on. A release PR closed or merged
// otherwise leaves its branch behind; the next run deletes it, leaving any
// open release PR's and any branch it did not name.
test('the branches of release PRs no longer open are deleted', async t => {
  const fixture = merging(t);
  const head = fixture.releasePullRequest();
  const target = fixture.git('rev-parse', 'main');
  for (const ref of ['refs/heads/release-merge/5', 'refs/heads/release-merge/9', 'refs/heads/release-merge/other']) fixture.git('push', '-q', 'origin', `${target}:${ref}`);
  // #9 is open, as a release PR into another branch would be.
  fixture.github.rewrite = (url, answer) => (url.pathname === `/repos/${REPOSITORY}/pulls/9` ? { body: { number: 9, state: 'open', merged: false } } : answer);

  const dry = await fixture.merge(['--dry-run']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(fixture.remoteRef('refs/heads/release-merge/5'), target);

  const run = await fixture.merge();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.stdout.split('\n').slice(0, 3), [
    'release PR #5 is gone, so the merge release-merge/5 stages for it lands nowhere',
    `deleting: git -C ${fixture.checkout} push --atomic --force-with-lease=refs/heads/release-merge/5:${target} origin :refs/heads/release-merge/5`,
    okLine(head, target),
  ]);
  assert.equal(fixture.remoteRef('refs/heads/release-merge/5'), '');
  assert.equal(fixture.remoteRef('refs/heads/release-merge/9'), target);
  assert.equal(fixture.remoteRef('refs/heads/release-merge/other'), target);
});

// The emergency path: the merge goes to main as it is, which a branch that
// requires status checks refuses unless the merger may bypass them.
test('--skip-ci-check pushes the merge to main unstaged, saying so', async t => {
  const fixture = merging(t);
  const head = fixture.releasePullRequest();
  const target = fixture.git('rev-parse', 'main');
  fixture.github.staged = failure;
  const plain = merge => `git -C ${fixture.checkout} push --atomic --force-with-lease=refs/heads/main:${target} --force-with-lease=${RELEASE_REF}:${head} origin ${merge}:refs/heads/main ${head}:${RELEASE_REF}`;

  const dry = await fixture.merge(['--skip-ci-check', '--dry-run']);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const pushed = `git -C ${fixture.checkout} push --atomic --force-with-lease=refs/heads/main:${target} --force-with-lease=${RELEASE_REF}:${head} origin '<merge>:refs/heads/main' ${head}:${RELEASE_REF}`;
  assert.equal(dry.stdout.split('\n')[1], `dry run, not merging: git -C ${fixture.checkout} commit-tree -S -p ${target} -p ${head} -m 'chore: release main (#${PULL_NUMBER})' ${fixture.treeOf(head)}, then ${pushed}`);

  const run = await fixture.merge(['--skip-ci-check']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const merged = fixture.remoteRef('refs/heads/main');
  assert.deepEqual(fixture.parents(merged), [target, head]);
  assert.equal(run.stdout, [
    okLine(head, target),
    `warning: merging without CI (--skip-ci-check): ${merged} goes to main unstaged, with no CI run on it, which a branch that requires status checks refuses unless the pusher may bypass them`,
    `merging: ${plain(merged)}`,
    `merged release PR #${PULL_NUMBER} as ${merged} onto ${target}`,
    '',
  ].join('\n'));
  assert.equal(fixture.remoteRef(STAGING_REF), '');
});

test("CI that can't be read lands nothing; a CI workflow GitHub does not know has no run, and a failed read is read again", async t => {
  const cases = [
    { name: 'runs refused', path: '/workflows/ci.yml/runs', status: 403, error: merge => `reading CI's state on the staged merge ${merge}: GET .*/workflows/ci\\.yml/runs\\?.*: HTTP 403` },
    { name: 'rules unreadable', path: '/rules/branches/main', status: 500, error: () => 'reading the status checks main requires: GET .*/rules/branches/main\\?.*: HTTP 500', stages: false },
    { name: 'no such workflow', path: '/workflows/ci.yml/runs', status: 404, pending: merge => `no run of ci.yml on ${merge} says anything yet` },
    { name: 'runs failing on GitHub', path: '/workflows/ci.yml/runs', status: 502, pending: () => "reading CI's state failed: GET .*: HTTP 502" },
  ];
  for (const { name, path: endpoint, status, error, pending, stages = true } of cases) {
    await t.test(name, async t => {
      const fixture = merging(t);
      fixture.releasePullRequest();
      const target = fixture.git('rev-parse', 'main');
      fixture.github.rewrite = (url, given) => (url.pathname.endsWith(endpoint) ? { status, body: {} } : given);

      const run = await fixture.merge(SHORT_CI_WAIT);
      const merge = fixture.remoteRef(STAGING_REF);
      assert.equal(fixture.remoteRef('refs/heads/main'), target);
      assert.equal(merge !== '', stages, `${STAGING_REF} is at ${merge}`);
      if (error !== undefined) {
        assert.equal(run.status, 2, run.stdout + run.stderr);
        // After git's own report of any staging push.
        assert.match(run.stderr, new RegExp(`(?:^|\\n)release-merge failed: ${error(merge)}\\n$`));
        return;
      }
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.match(run.stdout, new RegExp(`\\nerror: CI has not passed on ${merge}, staged on ${staging()}, after 1 s: ${pending(merge)}\\. Run it again`));
    });
  }
});

test('a merger who cannot make the merge commit merges nothing', async t => {
  const cases = [
    { name: 'no git identity', merger: { identity: false }, made: 'making the merge commit of HEAD onto MAIN as you', fix: 'Set user\\.name and user\\.email \\(git config\\)' },
    { name: 'no key to sign with', merger: { signing: false }, made: 'making the signed merge commit of HEAD onto MAIN', fix: 'Set up commit signing \\(git config user\\.signingkey\\)' },
  ];
  for (const tt of cases) {
    await t.test(tt.name, async t => {
      const { releasePullRequest, merge, writes, git, remoteRef } = merging(t, tt.merger);
      const head = releasePullRequest();
      const target = git('rev-parse', 'main');

      const run = await merge();
      assert.equal(run.status, 2, run.stdout + run.stderr);
      const made = tt.made.replace('HEAD', head).replace('MAIN', target);
      assert.match(run.stderr, new RegExp(`^release-merge failed: ${made}: .+\\. ${tt.fix} and run it again; nothing merged\\n$`, 's'));
      assert.equal(remoteRef('refs/heads/main'), target);
      assert.equal(remoteRef(RELEASE_REF), head);
      assert.deepEqual(await writes(), []);
    });
  }
});

test('a dry run prints the merge and runs nothing', async t => {
  await t.test('nothing staged', async t => {
    const { git, releasePullRequest, merge, writes, checkout, remoteRef, treeOf } = merging(t);
    const head = releasePullRequest();
    const target = git('rev-parse', 'main');

    const run = await merge(['--dry-run']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const stage = stageCommand(checkout, target, head, "'<merge>").replace(`'<merge>:refs/heads/${staging()}`, `'<merge>:refs/heads/${staging()}'`);
    const land = `git -C ${checkout} push --atomic --force-with-lease=refs/heads/main:${target} --force-with-lease=${RELEASE_REF}:${head} '--force-with-lease=${STAGING_REF}:<merge>' origin '<merge>:refs/heads/main' ${head}:${RELEASE_REF} :${STAGING_REF}`;
    assert.equal(run.stdout, [
      okLine(head, target),
      `dry run, not merging: git -C ${checkout} commit-tree -S -p ${target} -p ${head} -m 'chore: release main (#${PULL_NUMBER})' ${treeOf(head)}, then ${stage}, and once CI passes on it ${land}`,
      '',
    ].join('\n'));
    assert.equal(remoteRef('refs/heads/main'), target);
    assert.equal(remoteRef(STAGING_REF), '');
    assert.deepEqual(await writes(), []);
  });
  await t.test('a merge staged', async t => {
    const fixture = merging(t);
    const head = fixture.releasePullRequest();
    const target = fixture.git('rev-parse', 'main');
    fixture.github.staged = undefined;
    assert.equal((await fixture.merge(SHORT_CI_WAIT)).status, 1);
    const merge = fixture.remoteRef(STAGING_REF);

    const run = await fixture.merge(['--dry-run']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stdout, [
      okLine(head, target),
      `release PR #${PULL_NUMBER}'s merge ${merge} is staged on ${staging()}: CI is pending: no run of ci.yml on ${merge} says anything yet`,
      `dry run, not merging: once CI passes on it, ${pushCommand(fixture.checkout, target, head, merge)}`,
      '',
    ].join('\n'));
    assert.equal(fixture.remoteRef('refs/heads/main'), target);
    assert.equal(fixture.remoteRef(STAGING_REF), merge);
  });
});

// Each refusal pushes nothing and writes nothing to GitHub, dry run or not.
test('a release PR the check refuses, or one GitHub shows at another head, is not merged', async t => {
  const cases = [
    ['stale', ({ releasePullRequest, push }) => {
      const head = releasePullRequest();
      const pushed = push({ 'core/x.go': 'package core\n' }, 'feat(core): x');
      return ['error: release PR built from ', `, main is at ${pushed}; wait for release-pr to rebuild it (${RELEASE_BRANCH} at ${head}, `];
    }],
    ['not release-please\'s build', ({ git, commit, releasePullRequest }) => {
      releasePullRequest();
      git('switch', '-q', RELEASE_BRANCH);
      const hand = commit({ 'core/NOTES.md': 'n\n' }, TITLE, BY_HAND);
      git('push', '-q', '--force', 'origin', RELEASE_BRANCH);
      git('switch', '-q', 'main');
      return [`error: release PR is not release-please's build: ${hand} authored by owner, `];
    }],
    ['check failure', ({ releasePullRequest }) => {
      releasePullRequest({ sum: 'h1:wrong=' });
      return ["error: release PR's merge does not hold in go.work.sum the go.mod checksums its release requires", '- example.com/r/core v0.2.0/go.mod h1:wrong='];
    }],
    ['no release PR', ({ github, releasePullRequest }) => {
      releasePullRequest();
      github.pulls = [];
      return [`error: no open release PR from ${RELEASE_BRANCH} into main\nnothing merged\n`];
    }],
    ['two release PRs', ({ github, releasePullRequest }) => {
      const head = releasePullRequest();
      github.pulls = [pullRequest(head), pullRequest(head, { number: PULL_NUMBER + 1 })];
      return [`error: 2 open release PRs from ${RELEASE_BRANCH} into main\nnothing merged\n`];
    }],
    // release-please tags only a merged release PR with its label.
    ['without the release label', ({ github, releasePullRequest }) => {
      const head = releasePullRequest();
      github.pulls = [pullRequest(head, { labels: ['release'] })];
      return [`error: release PR #${PULL_NUMBER} lacks '${RELEASE_LABEL}', which release-please finds a merged release PR by: merged, it would never be tagged. Add it (gh pr edit ${PULL_NUMBER} -R ${REPOSITORY} --add-label '${RELEASE_LABEL}') and run it again\n`];
    }],
    // The labels the config's label names, as release-please splits it.
    ['without a configured label', ({ push, releasePullRequest }) => {
      push({ 'release-please-config.json': `{"label": "${RELEASE_LABEL},release", "separate-pull-requests": false, "packages": {"core": {}, "provider": {}}}\n` }, 'chore: label');
      releasePullRequest();
      return [`error: release PR #${PULL_NUMBER} lacks 'release', which release-please finds a merged release PR by:`];
    }],
    ['another head on GitHub', ({ github, releasePullRequest }) => {
      const head = releasePullRequest();
      const other = 'e'.repeat(40);
      github.pulls = [pullRequest(other)];
      return [`error: release PR #${PULL_NUMBER}'s head on GitHub is ${other}, not ${head}, the head the check read from origin; run it again\n`];
    }],
  ];
  for (const [name, arrange] of cases) {
    for (const args of [[], ['--dry-run']]) {
      await t.test(`${name} ${args.join(' ')}`, async t => {
        const fixture = merging(t);
        const want = arrange(fixture);
        const main = fixture.remoteRef('refs/heads/main');
        const run = await fixture.merge(args);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        for (const part of want) assert.ok(run.stdout.includes(part), `${JSON.stringify(part)} in ${run.stdout}`);
        assert.match(run.stdout, /\n(release PR #7 not merged|nothing merged)\n$/);
        assert.equal(fixture.remoteRef('refs/heads/main'), main);
        assert.deepEqual(await fixture.writes(), []);
      });
    }
  }
});

test('the merge fails closed on what it cannot read', async t => {
  const fixture = merging(t);
  fixture.releasePullRequest();
  fixture.github.status = 500;
  let run = await fixture.merge();
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /^release-merge failed: reading the RELEASE_PLEASE_AUTHOR repository variable: GET http:\/\/127\.0\.0\.1:\d+\/.+: HTTP 500\n$/);
  // The variable as a workflow passes it: the default branch's read fails.
  run = await fixture.run(MERGE, ['--checkout', fixture.checkout], { RELEASE_PLEASE_AUTHOR: '' });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, new RegExp(`^release-merge failed: reading ${REPOSITORY}'s default branch \\(--branch names it instead\\): GET http://127\\.0\\.0\\.1:\\d+/repos/${REPOSITORY}: HTTP 500\n$`));
  // Then the release PR's listing.
  fixture.github.status = undefined;
  fixture.github.refuse = url => (url.pathname === `/repos/${REPOSITORY}` ? undefined : { status: 500, body: {} });
  run = await fixture.run(MERGE, ['--checkout', fixture.checkout], { RELEASE_PLEASE_AUTHOR: '' });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, new RegExp(`^release-merge failed: GET http://127\\.0\\.0\\.1:\\d+/repos/${REPOSITORY}/pulls\\?state=open&head=owner%3A${RELEASE_BRANCH}&base=main: HTTP 500\n$`));
  fixture.github.refuse = undefined;
  // The runs that rebuild the release PR, read just before the push.
  fixture.github.rewrite = (url, answer) => (url.pathname.includes('/actions/workflows/') ? { status: 500, body: {} } : answer);
  const main = fixture.remoteRef('refs/heads/main');
  run = await fixture.merge();
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, new RegExp(`^release-merge failed: reading the workflow runs that would rebuild release PR #${PULL_NUMBER}: GET http://127\\.0\\.0\\.1:\\d+/repos/${REPOSITORY}/actions/workflows/release-please\\.yml/runs\\?event=push&branch=main&status=requested&per_page=100&page=1: HTTP 500; nothing merged\n$`));
  assert.equal(fixture.remoteRef('refs/heads/main'), main);
  assert.deepEqual(await fixture.writes(), []);

  run = await fixture.run(MERGE, ['--checkout', fixture.checkout], { GITHUB_REPOSITORY: '' });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /^release-merge failed: give --repo owner\/name, or set GITHUB_REPOSITORY/);

  for (const flag of ['--merged-wait', '--settle-wait', '--ci-wait', '--ci-poll']) {
    run = await fixture.run(MERGE, ['--checkout', fixture.checkout, flag, '0']);
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.equal(run.stderr, `release-merge failed: ${flag} must be a whole number of seconds from 1, got "0"\n`);
  }
  run = await fixture.run(MERGE, ['--checkout', fixture.checkout, '--merged-wait', '10']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.equal(run.stderr, 'release-merge failed: --settle-wait must be less than --merged-wait, got 10 and 10\n');
});

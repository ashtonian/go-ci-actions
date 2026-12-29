'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('Dependabot watches the pins of every action here', () => {
  const config = fs.readFileSync(path.join(ROOT, '.github', 'dependabot.yml'), 'utf8');
  const [, listed] = /- package-ecosystem: github-actions\n {4}directories:\n((?: {6}- .+\n)+)/.exec(config);
  const watched = listed.trimEnd().split('\n').map(line => line.replace(/^ *- /, ''));
  const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', 'action.yml', '*/action.yml'], {encoding: 'utf8'});
  const actions = tracked.trimEnd().split('\n').map(file => path.posix.join('/', path.posix.dirname(file)));
  assert.deepEqual(watched, actions.sort());
});

test('Dependabot watches every lockfile here', () => {
  const config = fs.readFileSync(path.join(ROOT, '.github', 'dependabot.yml'), 'utf8');
  const [, listed] = /- package-ecosystem: npm\n {4}directories:\n((?: {6}- .+\n)+)/.exec(config);
  const watched = listed.trimEnd().split('\n').map(line => line.replace(/^ *- /, ''));
  const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', 'package-lock.json', '*/package-lock.json'], {encoding: 'utf8'});
  const lockfiles = tracked.trimEnd().split('\n').map(file => path.posix.join('/', path.posix.dirname(file)));
  assert.deepEqual(watched, lockfiles.sort());
});

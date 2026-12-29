'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {CLOSURE_FIELDS, LIST_FIELDS, affectedPackages, binaryClosure, byModule, importArgs, parseStream, rootDirs} =
  require('../lib/goaffected.cjs');

test('go list output parses object by object', () => {
  const text = '{\n\t"ImportPath": "a",\n\t"Module": {\n\t\t"Path": "a"\n\t}\n}\n{\n\t"ImportPath": "b"\n}\n';
  assert.deepEqual(parseStream(text).map(entry => entry.ImportPath), ['a', 'b']);
  assert.deepEqual(parseStream(''), []);
  assert.throws(() => parseStream('{\n\t"ImportPath": "a"\n'), /unterminated/);
});

// A workspace of three modules: app imports lib/sub (and lib only from an
// external test, and lib/winonly only on Windows), tool is independent,
// lib/tagged builds only under the "integration" tag, lib/notint only
// without it, and lib/winonly only for Windows. lib/bundle embeds across
// directories: the text files in the directory of the package lib/bundle/mid,
// one of which mid embeds too, a glob of documents, a tree, and a glob only
// its tests embed.
const FILES = {
  'go.work': 'go 1.22\n\nuse (\n\t./lib\n\t./app\n\t./tool\n)\n',
  'lib/go.mod': 'module example.com/lib\n\ngo 1.22\n',
  'lib/lib.go': 'package lib\n',
  'lib/sub/sub.go': 'package sub\n',
  'lib/sub/testdata/case/input.txt': 'case\n',
  'lib/assets/embed.go': 'package assets\n\nimport _ "embed"\n\n//go:embed static/page.html\nvar Page string\n',
  'lib/assets/static/page.html': '<p>page</p>\n',
  'lib/tagged/tagged.go': '//go:build integration\n\npackage tagged\n\nimport _ "example.com/lib/sub"\n',
  'lib/README.md': 'lib\n',
  'app/go.mod': 'module example.com/app\n\ngo 1.22\n\nrequire example.com/lib v0.0.0\n',
  'app/main.go': 'package main\n\nimport _ "example.com/lib/sub"\n\nfunc main() {}\n',
  'app/main_test.go': 'package main_test\n\nimport (\n\t"testing"\n\n\t_ "example.com/lib"\n)\n\nfunc TestMain(t *testing.T) {}\n',
  'lib/winonly/winonly_windows.go': 'package winonly\n',
  'lib/notint/notint.go': '//go:build !integration\n\npackage notint\n',
  'app/main_windows.go': 'package main\n\nimport _ "example.com/lib/winonly"\n',
  'lib/bundle/bundle.go': 'package bundle\n\nimport "embed"\n\n//go:embed mid/*.txt mid/shared/both.txt docs/*.md tree\nvar Files embed.FS\n',
  'lib/bundle/bundle_test.go': 'package bundle\n\nimport "embed"\n\n//go:embed fixtures/*.json\nvar fixtures embed.FS\n',
  'lib/bundle/mid/mid.go': 'package mid\n\nimport _ "embed"\n\n//go:embed shared/both.txt\nvar Both string\n',
  'lib/bundle/mid/notes.txt': 'notes\n',
  'lib/bundle/mid/shared/both.txt': 'both\n',
  'lib/bundle/docs/guide.md': 'guide\n',
  'lib/bundle/fixtures/case.json': '{}\n',
  'lib/bundle/tree/leaf/kept.txt': 'kept\n',
  'lib/bundle/tree/_skipped/dropped.txt': 'dropped\n',
  'tool/go.mod': 'module example.com/tool\n\ngo 1.22\n',
  'tool/tool.go': 'package tool\n',
};
function goAvailable() {
  try { execFileSync('go', ['version'], {stdio: 'ignore'}); return true; } catch { return false; }
}
function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'go-ci-affected-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const [name, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}
// The unioned graphs of each build configuration, as the scope action loads them.
function list(root, builds) {
  const base = {...process.env, GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local', GOWORK: path.join(root, 'go.work')};
  const go = (args, env = {}) => parseStream(execFileSync('go', args, {cwd: root, env: {...base, ...env}, encoding: 'utf8'}));
  const modules = go(['list', '-m', '-json']);
  const entries = builds.flatMap(build => go(['list', '-e', '-test', '-json=' + LIST_FIELDS,
    ...(build.tags ? ['-tags', build.tags] : []), ...modules.map(module => module.Path + '/...')], build.env));
  return {modules, entries};
}
function affected(root, files, {tags = '', builds = [{tags}], exists = fs.existsSync, owners} = {}) {
  const {modules, entries} = list(root, builds);
  const result = affectedPackages({root, modules, entries, changed: files.map(file => path.join(root, file)), exists, owners});
  return {result, modules: byModule(root, modules, result), dirs: result.full ? [] : rootDirs(root, result),
    args: importArgs(modules, result)};
}

// Without Go the package graph cannot be built; CI always has it.
const needsGo = goAvailable() || process.env.GITHUB_ACTIONS ? {} : {skip: 'go is not on PATH'};

test('a changed package affects itself and its reverse dependencies across modules', needsGo, t => {
  const root = workspace(t);
  assert.deepEqual(affected(root, ['lib/sub/sub.go']).modules, {app: ['.'], lib: ['./sub']});
  assert.deepEqual(affected(root, ['lib/sub/sub.go']).args, ['example.com/app', 'example.com/lib/sub']);
  assert.deepEqual(affected(root, ['lib/lib.go']).modules, {app: ['.'], lib: ['.']}, 'an external test import counts');
  assert.deepEqual(affected(root, ['tool/tool.go']).modules, {tool: ['.']});
  assert.deepEqual(affected(root, ['app/main_test.go']).dirs, ['./app']);
  assert.deepEqual(affected(root, []).modules, {});
});

test('testdata and embedded files belong to their package', needsGo, t => {
  const root = workspace(t);
  assert.deepEqual(affected(root, ['lib/sub/testdata/case/input.txt']).modules, {app: ['.'], lib: ['./sub']});
  assert.deepEqual(affected(root, ['lib/assets/static/page.html']).modules, {lib: ['./assets']});
  // Its tests can read any file beside them.
  assert.deepEqual(affected(root, ['lib/README.md']).modules, {app: ['.'], lib: ['.']});
});

test('a file belongs to every package that embeds it, wherever it lives', needsGo, t => {
  const root = workspace(t);
  const both = {lib: ['./bundle', './bundle/mid']};
  assert.deepEqual(affected(root, ['lib/bundle/mid/notes.txt']).modules, both, 'in the directory of another package');
  assert.deepEqual(affected(root, ['lib/bundle/mid/shared/both.txt']).modules, both, 'embedded by two packages');
  assert.deepEqual(affected(root, ['lib/bundle/fixtures/case.json']).modules, {lib: ['./bundle']}, 'embedded by a test');
  assert.deepEqual(affected(root, ['lib/bundle/tree/leaf/kept.txt']).modules, {lib: ['./bundle']}, 'in an embedded tree');
  assert.match(affected(root, ['lib/bundle/tree/_skipped/dropped.txt']).result.reason, /no package owns/,
    'a tree leaves out names that start with "_"');
});

test('a removed file selects the packages whose embed patterns covered it', needsGo, t => {
  const root = workspace(t);
  const removed = file => affected(root, [file], {exists: () => false});
  assert.deepEqual(removed('lib/bundle/mid/removed.txt').modules, {lib: ['./bundle', './bundle/mid']},
    'in the directory of another package');
  assert.deepEqual(removed('lib/bundle/docs/removed.md').modules, {lib: ['./bundle']});
  assert.deepEqual(removed('lib/bundle/fixtures/removed.json').modules, {lib: ['./bundle']}, 'a test\'s pattern');
  assert.deepEqual(removed('lib/bundle/tree/leaf/removed.txt').modules, {lib: ['./bundle']});
  assert.match(removed('lib/bundle/elsewhere/removed.txt').result.reason, /no package owns/);
});

test('the embed patterns cover every file go list reports as embedded', needsGo, t => {
  const root = workspace(t);
  const {modules, entries} = list(root, [{tags: ''}]);
  const fields = ['EmbedFiles', 'TestEmbedFiles', 'XTestEmbedFiles'];
  const embedded = entries.flatMap(entry => fields.flatMap(field => (entry[field] || []).map(file => path.join(entry.Dir, file))));
  assert.ok(embedded.length >= 6, 'the workspace embeds files');
  // Once a file is removed no list names it, and only the patterns can name
  // its embedders: they must name the ones go list did while it was there.
  const patternsOnly = entries.map(entry => ({...entry, EmbedFiles: [], TestEmbedFiles: [], XTestEmbedFiles: []}));
  for (const file of new Set(embedded)) {
    const present = affectedPackages({root, modules, entries, changed: [file], exists: fs.existsSync});
    const removed = affectedPackages({root, modules, entries: patternsOnly, changed: [file],
      exists: candidate => candidate !== file && fs.existsSync(candidate)});
    assert.deepEqual(removed.packages, present.packages, path.relative(root, file));
  }
});

// Each [pattern, file, whether the pattern covers the removed file], with
// 'bad' after it where path.Match calls the pattern malformed, asserted of
// the matcher. The files are in a directory that holds no package, so only a
// pattern can own them.
function embedPatternCases() {
  const root = path.resolve(path.sep, 'work'), dir = path.join(root, 'p');
  const covers = (pattern, file) => {
    const entries = [{ImportPath: 'example.com/p', Name: 'p', Dir: dir, Module: {Main: true, Dir: root}, EmbedPatterns: [pattern]}];
    const result = affectedPackages({root, modules: [{Dir: root, Path: 'example.com'}], entries,
      changed: [path.join(dir, ...file.split('/'))], exists: () => false});
    return !result.full;
  };
  const cases = [
    ['static/a.txt', 'static/a.txt', true],
    ['static/a.txt', 'static/b.txt', false],
    ['static/*.txt', 'static/a.txt', true],
    ['static/*.txt', 'static/deep/a.txt', false],
    ['static/?.txt', 'static/a.txt', true],
    ['static/?.txt', 'static/ab.txt', false],
    ['static/[a-c].txt', 'static/b.txt', true],
    ['static/[a-c].txt', 'static/d.txt', false],
    ['static/[^a-c].txt', 'static/d.txt', true],
    ['static/[^a-c].txt', 'static/a.txt', false],
    ['static/[a\\-c].txt', 'static/-.txt', true],
    ['static/[a\\-c].txt', 'static/b.txt', false],
    ['static/\\*.txt', 'static/*.txt', true],
    ['static/\\*.txt', 'static/a.txt', false],
    ['static/a+b(1).txt', 'static/a+b(1).txt', true],
    ['static/a+b(1).txt', 'static/aab1.txt', false],
    // A directory embeds its tree, without names that start with "." or "_".
    ['static', 'static/deep/a.txt', true],
    ['static', 'static/.hidden', false],
    ['static', 'static/_gen/a.txt', false],
    ['all:static', 'static/.hidden', true],
    ['all:static', 'static/_gen/a.txt', true],
    // A file the pattern names itself is embedded whatever its name.
    ['static/*', 'static/_a.txt', true],
    ['static/*', 'static/dir/a.txt', true],
    ['static/*', 'static/dir/_a.txt', false],
    ['static', 'other/a.txt', false],
    // Hidden names that "all:" keeps, though never a version control directory.
    ['all:static', 'static/.github/ci.yml', true],
    ['all:static', 'static/.git/config', false],
    ['all:static', 'static/deep/.hg/store', false],
    ['static/[a-cx-z].txt', 'static/y.txt', true],
    ['static/[a-cx-z].txt', 'static/m.txt', false],
    ['static/[\u03b1-\u03b3].txt', 'static/\u03b2.txt', true],
    ['static/[\\]a].txt', 'static/].txt', true],
    // A range that runs backwards holds no character, and is no error.
    ['static/[z-ab].txt', 'static/b.txt', true],
    ['static/[z-ab].txt', 'static/z.txt', false],
    ['static/[z-ab].txt', 'other/b.txt', false],
    ['static/[z-a].txt', 'static/m.txt', false],
    ['static/[^z-a].txt', 'static/m.txt', true],
    // One "?" or class is one character, whatever its width.
    ['static/?', 'static/\u20ac', true],
    ['static/??', 'static/\u20ac', false],
    ['static/?', 'static/\u{1f600}', true],
    ['static/[\u{1f600}-\u{1f64f}]', 'static/\u{1f603}', true],
    ['static/a?c', 'static/a\u00e9c', true],
    // path.Match's "*" gives way a byte at a time, so what follows it can
    // match inside a character's encoding.
    ['static/*??', 'static/\u20ac', true],
    ['static/*???', 'static/\u20ac', false],
    ['static/*??x', 'static/\u20acx', true],
    ['static/a*??.txt', 'static/a\u20ac.txt', true],
    ['static/*???', 'static/\u{1f600}', true],
    ['static/*[\ufffd]', 'static/\u00e9', true],
    ['static/*[^a]', 'static/\u00e9', true],
    ['static/*.txt', 'static/\u65e5\u672c.txt', true],
    ['static/*\u672c.txt', 'static/\u65e5\u672c.txt', true],
    ['static/*\u65e5.txt', 'static/\u65e5\u672c.txt', false],
    // path.Match calls these bad patterns and go list rejects them; until
    // one is fixed the package owns its whole tree.
    ['static/[', 'static/a.txt', true, 'bad'],
    ['static/[]', 'other/a.txt', true, 'bad'],
    ['static/[]a]', 'other/a.txt', true, 'bad'],
    ['static/[a-]', 'other/a.txt', true, 'bad'],
    ['static/[-a]', 'other/a.txt', true, 'bad'],
    ['static/[a', 'other/a.txt', true, 'bad'],
    ['static/a\\', 'other/a.txt', true, 'bad'],
    ['static/*[', 'static/a.txt', true, 'bad'],
    ['static/a*[b-', 'static/zzz', true, 'bad'],
  ];
  for (const [pattern, file, expected] of cases) {
    assert.equal(covers(pattern, file), expected, pattern + ' and ' + file);
  }
  return cases;
}

test('embed patterns match as path.Match does', () => {
  embedPatternCases();
});

// The table above, put to Go's own path.Match wherever the pattern names the
// file segment for segment, which is where embed adds no rule of its own.
test('the embed pattern table is what path.Match answers', needsGo, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-ci-match-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'main.go'), [
    'package main', '', 'import (', '\t"encoding/json"', '\t"os"', '\t"path"', ')', '',
    'func main() {', '\tvar pairs [][2]string', '\tif err := json.NewDecoder(os.Stdin).Decode(&pairs); err != nil {', '\t\tpanic(err)', '\t}',
    '\tanswers := make([]string, len(pairs))', '\tfor i, pair := range pairs {', '\t\tmatched, err := path.Match(pair[0], pair[1])',
    '\t\tswitch {', '\t\tcase err != nil:', '\t\t\tanswers[i] = "bad"', '\t\tcase matched:', '\t\t\tanswers[i] = "match"',
    '\t\tdefault:', '\t\t\tanswers[i] = "no"', '\t\t}', '\t}', '\tif err := json.NewEncoder(os.Stdout).Encode(answers); err != nil {',
    '\t\tpanic(err)', '\t}', '}', '',
  ].join('\n'));
  // Dropping the directory leaves the one segment each row is about; a bad
  // pattern is put to path.Match whole, with a name of as many segments.
  const pairs = embedPatternCases().filter(([pattern, file, , bad]) => !pattern.startsWith('all:') &&
    (bad || pattern.split('/').length === file.split('/').length))
    .map(([pattern, file, expected, bad]) => [pattern, bad ? pattern.replace(/[^/]+/g, 'a') : file, bad || (expected ? 'match' : 'no')]);
  assert.ok(pairs.length > 40, 'most of the table');
  const env = {...process.env, GOFLAGS: '', GOTOOLCHAIN: 'local', GOWORK: 'off'};
  const answers = JSON.parse(execFileSync('go', ['run', path.join(dir, 'main.go')],
    {cwd: dir, env, encoding: 'utf8', input: JSON.stringify(pairs.map(([pattern, file]) => [pattern, file]))}));
  pairs.forEach(([pattern, file, expected], index) => {
    assert.equal(answers[index], expected, pattern + ' and ' + file);
  });
});

test('a removed file under another module\'s directory was never embedded', () => {
  const root = path.resolve(path.sep, 'work'), dir = path.join(root, 'p');
  const entries = [{ImportPath: 'example.com/p', Name: 'p', Dir: dir, Module: {Main: true, Dir: root}, EmbedPatterns: ['templates']}];
  const removed = file => affectedPackages({root, modules: [{Dir: root, Path: 'example.com'}], entries,
    changed: [path.join(dir, ...file.split('/'))], exists: present => present === path.join(dir, 'templates', 'scaffold', 'go.mod')});
  assert.deepEqual(removed('templates/a.tmpl').packages.map(pkg => pkg.importPath), ['example.com/p']);
  assert.match(removed('templates/scaffold/main.go').reason, /a Go file outside every remaining package was removed/);
  assert.match(removed('templates/scaffold/deep/data.txt').reason, /no package owns/);
});

test('a file that is there belongs to the packages go list says embed it, whatever their patterns', () => {
  const root = path.resolve(path.sep, 'work'), dir = path.join(root, 'p');
  const entries = [{ImportPath: 'example.com/p', Name: 'p', Dir: dir, Module: {Main: true, Dir: root}, EmbedPatterns: ['templates'],
    EmbedFiles: ['templates/a.tmpl']}];
  const present = file => {
    const changed = path.join(dir, ...file.split('/'));
    return affectedPackages({root, modules: [{Dir: root, Path: 'example.com'}], entries, changed: [changed],
      exists: candidate => candidate === changed});
  };
  assert.deepEqual(present('templates/a.tmpl').packages.map(pkg => pkg.importPath), ['example.com/p']);
  // go list left it out, as it does a symbolic link: the pattern's word for it is not asked.
  assert.match(present('templates/link.tmpl').reason, /no package owns/);
});

test('build tags bring tagged packages and their imports into the graph', needsGo, t => {
  const root = workspace(t);
  assert.deepEqual(affected(root, ['lib/sub/sub.go']).modules.lib, ['./sub'], 'excluded by its tag, not broken');
  assert.deepEqual(affected(root, ['lib/sub/sub.go'], {tags: 'integration'}).modules.lib, ['./sub', './tagged']);
});

test('anything the package graph cannot account for affects every package', needsGo, t => {
  const root = workspace(t);
  const cases = {
    'go.work': /workspace manifest go\.work/,
    'go.work.sum': /workspace manifest go\.work\.sum/,
    'lib/go.mod': /module manifest lib\/go\.mod/,
    'app/go.sum': /module manifest app\/go\.sum/,
    'docs/guide.md': /no package owns docs\/guide\.md/,
    'scripts/ci.sh': /no package owns scripts\/ci\.sh/,
  };
  for (const [file, reason] of Object.entries(cases)) {
    const {result, modules} = affected(root, [file]);
    assert.equal(result.full, true, file);
    assert.match(result.reason, reason);
    assert.deepEqual(modules, {app: ['./...'], lib: ['./...'], tool: ['./...']});
    assert.deepEqual(affected(root, [file]).args.sort(), ['example.com/app/...', 'example.com/lib/...', 'example.com/tool/...']);
  }
  const removed = affected(root, ['lib/gone/gone.go'], {exists: () => false}).result;
  assert.match(removed.reason, /Go file outside every remaining package was removed: lib\/gone\/gone\.go/);
});

test('a package that does not load is always affected', needsGo, t => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, 'tool/tool.go'), 'package tool\n\nimport _ "example.com/missing"\n');
  assert.deepEqual(affected(root, ['lib/sub/sub.go']).modules, {app: ['.'], lib: ['./sub'], tool: ['.']});
});

test('declared owners make a file outside every package affect the packages that read it', needsGo, t => {
  const root = workspace(t);
  const owners = file => (file === path.join(root, 'docs/guide.md') ? [path.join(root, 'tool')] :
    file === path.join(root, 'lib/README.md') ? [path.join(root, 'app')] : []);
  assert.deepEqual(affected(root, ['docs/guide.md'], {owners}).modules, {tool: ['.']});
  assert.deepEqual(affected(root, ['lib/README.md'], {owners}).modules, {app: ['.'], lib: ['.']}, 'in addition to its own package');
  assert.throws(() => affected(root, ['docs/guide.md'], {owners: () => [path.join(root, 'nowhere')]}), /go-owners names nowhere/);
});

test('the import-path arguments run as one go test across the workspace', needsGo, t => {
  const root = workspace(t);
  const {args} = affected(root, ['lib/sub/sub.go']);
  const env = {...process.env, GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local', GOWORK: path.join(root, 'go.work')};
  const out = execFileSync('go', ['test', ...args], {cwd: root, env, encoding: 'utf8'});
  assert.match(out, /example\.com\/app/);
  assert.match(out, /example\.com\/lib\/sub/);
  // Package list mode: an unchanged rerun replays from the test cache.
  assert.match(execFileSync('go', ['test', ...args], {cwd: root, env, encoding: 'utf8'}), /ok\s+example\.com\/app\s+\(cached\)/);
});

test('the graphs of several build configurations are unioned', needsGo, t => {
  const root = workspace(t);
  const host = {tags: ''}, windows = {env: {GOOS: 'windows', GOARCH: 'amd64'}, tags: ''};
  if (process.platform === 'win32') return t.skip('the host is the Windows configuration');
  assert.match(affected(root, ['lib/winonly/winonly_windows.go']).result.reason, /no package owns lib\/winonly/,
    'the host graph alone does not hold the Windows package');
  assert.deepEqual(affected(root, ['lib/winonly/winonly_windows.go'], {builds: [host, windows]}).modules,
    {app: ['.'], lib: ['./winonly']});
  assert.deepEqual(affected(root, ['lib/sub/sub.go'], {builds: [host, windows, {tags: 'integration'}]}).modules,
    {app: ['.'], lib: ['./sub', './tagged']}, 'each configuration adds what it builds');
  // A tag set is not covered by its superset when a constraint negates a tag.
  assert.equal(affected(root, ['lib/notint/notint.go'], {builds: [{tags: 'integration'}]}).result.full, true);
  assert.deepEqual(affected(root, ['lib/notint/notint.go'], {builds: [{tags: ''}, {tags: 'integration'}]}).modules,
    {lib: ['./notint']});
});

test('a binary\'s closure holds its non-test sources, embeds and manifests, not tests or testdata', needsGo, t => {
  const root = workspace(t);
  const env = {...process.env, GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local', GOWORK: path.join(root, 'go.work')};
  const closure = patterns => binaryClosure(root, root, parseStream(execFileSync('go',
    ['list', '-e', '-deps', '-json=' + CLOSURE_FIELDS, ...patterns], {cwd: root, env, encoding: 'utf8'})), fs.existsSync);
  const app = closure(['example.com/app']);
  const has = file => app.files.has(path.join(root, file));
  for (const file of ['app/main.go', 'lib/sub/sub.go', 'app/go.mod', 'app/go.sum', 'lib/go.mod', 'go.work']) {
    assert.ok(has(file), file);
  }
  for (const file of ['app/main_test.go', 'lib/lib.go', 'lib/sub/testdata/case/input.txt', 'tool/tool.go', 'lib/assets/static/page.html']) {
    assert.ok(!has(file), file + ' is not built into app');
  }
  assert.ok(closure(['example.com/lib/assets']).files.has(path.join(root, 'lib/assets/static/page.html')), 'embedded files are');
  // -pgo=auto builds a main package, and all it imports, with the profile beside it.
  assert.ok(has('app/default.pgo'), 'the main package\'s profile, there or not');
  assert.ok(!has('lib/sub/default.pgo'), 'a profile beside an imported package is no input');
  assert.equal(app.broken, '');
});

test('a binary\'s closure knows the files its build read that no list holds now', needsGo, t => {
  const root = workspace(t);
  // In the package's directory and in none of go list's lists, as a file is once a constraint excludes it.
  fs.writeFileSync(path.join(root, 'lib/bundle/excluded.go'), '//go:build never\n\npackage bundle\n');
  fs.writeFileSync(path.join(root, 'lib/bundle/excluded_test.go'), '//go:build never\n\npackage bundle\n');
  const env = {...process.env, GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local', GOWORK: path.join(root, 'go.work')};
  const bundle = binaryClosure(root, root, parseStream(execFileSync('go',
    ['list', '-e', '-deps', '-json=' + CLOSURE_FIELDS, 'example.com/lib/bundle'], {cwd: root, env, encoding: 'utf8'})), fs.existsSync);
  const before = file => bundle.before(path.join(root, file));
  assert.ok(!bundle.files.has(path.join(root, 'lib/bundle/excluded.go')), 'go list leaves an excluded file out');
  for (const file of ['lib/bundle/removed.go', 'lib/bundle/removed.s', 'lib/bundle/docs/removed.md', 'lib/bundle/mid/removed.txt',
    'lib/bundle/tree/leaf/removed.txt', 'lib/bundle/excluded.go']) {
    assert.ok(before(file), file);
  }
  for (const file of ['lib/bundle/removed_test.go', 'lib/bundle/fixtures/removed.json', 'lib/bundle/README.md',
    'lib/bundle/mid/removed.go', 'lib/sub/removed.go', 'lib/bundle/tree/_skipped/removed.txt', 'lib/bundle/excluded_test.go']) {
    assert.ok(!before(file), file + ' was not built into bundle');
  }
});

'use strict';
const path = require('node:path');
const {BadPattern, match: pathMatch} = require('./pathmatch.cjs');
const EMBED_FILE_FIELDS = ['EmbedFiles', 'TestEmbedFiles', 'XTestEmbedFiles'];
const EMBED_PATTERN_FIELDS = ['EmbedPatterns', 'TestEmbedPatterns', 'XTestEmbedPatterns'];
const LIST_FIELDS = ['ImportPath', 'Name', 'Dir', 'ForTest', 'Module', 'Deps', ...EMBED_FILE_FIELDS, ...EMBED_PATTERN_FIELDS,
  'Error', 'DepsErrors'].join(',');
const WORKSPACE_MANIFESTS = new Set(['go.work', 'go.work.sum']);
const MODULE_MANIFESTS = new Set(['go.mod', 'go.sum']);

// go list -json prints objects back to back, each closing with a "}" in the
// first column; nested values are indented.
function parseStream(text) {
  const values = [];
  const end = /^}$/gm;
  let start = 0, match;
  while ((match = end.exec(text))) {
    values.push(JSON.parse(text.slice(start, match.index + 1)));
    start = match.index + 1;
  }
  if (text.slice(start).trim()) throw new Error('unterminated go list output');
  return values;
}
function stripVariant(importPath) { return importPath.replace(/ \[[^\]]*\]$/, ''); }
// The test main go list -test adds for a package p: "p.test", package main,
// in p's directory.
function isTestMain(entry, dirs) {
  return entry.Name === 'main' && entry.ImportPath.endsWith('.test') &&
    dirs.get(entry.ImportPath.slice(0, -'.test'.length)) === entry.Dir;
}
// The package a go list -test entry belongs to: "p [p.test]",
// "p_test [p.test]" and the test main "p.test" all test p.
function owner(entry, dirs) {
  if (entry.ForTest) return entry.ForTest;
  return isTestMain(entry, dirs) ? entry.ImportPath.slice(0, -'.test'.length) : stripVariant(entry.ImportPath);
}
// Version control directories, which no embedded tree holds, with "all:" or without.
const VERSION_CONTROL = new Set(['.bzr', '.hg', '.git', '.svn']);
// Whether a //go:embed pattern of the package in dir covered a file that has
// been removed: the lists go list prints hold only what matches now. Each
// segment of the pattern matches a name as path.Match matches it. A pattern
// that names a directory embeds its tree except names that start with "."
// or "_", which an "all:" prefix keeps, except version control directories,
// and except a directory that holds a go.mod, which is another module's. A
// pattern path.Match cannot read covers every file under dir: go list
// reports it as the package's error, and selecting too much is the safe
// mistake.
function embedPattern(dir, pattern, exists) {
  const all = pattern.startsWith('all:');
  let segments = (all ? pattern.slice('all:'.length) : pattern).split('/');
  try {
    // As go list checks a pattern: matched against no name, all of it is read.
    for (const segment of segments) pathMatch(segment, '');
  } catch (error) {
    if (!(error instanceof BadPattern)) throw error;
    segments = null;
  }
  return file => {
    const names = path.relative(dir, file).split(path.sep);
    if (!names[0] || names[0] === '..' || path.isAbsolute(names[0])) return false;
    if (!segments) return true;
    if (segments.length > names.length || !segments.every((segment, index) => pathMatch(segment, names[index]))) return false;
    for (let depth = 1; depth < names.length; depth++) {
      if (exists(path.join(dir, ...names.slice(0, depth), 'go.mod'))) return false;
    }
    return names.slice(segments.length).every(name => !VERSION_CONTROL.has(name) && (all || !/^[._]/.test(name)));
  };
}
// The workspace packages a change affects: each package holding a changed
// file, every package whose build or tests depend on one, and every package
// go list could not load. Anything the package graph cannot account for
// (a manifest, a removed package, a file outside every package) makes every
// package affected, with the reason. changed holds absolute paths; exists
// tells a removed file from a present one; owners names, for a file, the
// package directories declared to read it at run time (a test reading
// ../../docs), in addition to the package that holds it.
function affectedPackages({root, modules, entries, changed, exists, owners = () => []}) {
  const listed = entries.filter(entry => !entry.ForTest && !/ \[/.test(entry.ImportPath) && entry.Module && entry.Module.Main);
  const dirs = new Map(listed.map(entry => [entry.ImportPath, entry.Dir]));
  const packages = new Map();
  // Who embeds what, tests included: by file for what matches now, by
  // pattern for what matched before it was removed. entries may union several
  // build configurations' graphs; a package listed by more than one embeds
  // what any of them embeds.
  const embedders = new Map(), patterns = new Map();
  for (const entry of listed) {
    if (isTestMain(entry, dirs)) continue;
    packages.set(entry.ImportPath, {dir: entry.Dir, module: entry.Module.Dir});
    for (const field of EMBED_FILE_FIELDS) {
      for (const name of entry[field] || []) {
        const file = path.join(entry.Dir, name);
        if (!embedders.has(file)) embedders.set(file, new Set());
        embedders.get(file).add(entry.ImportPath);
      }
    }
    for (const field of EMBED_PATTERN_FIELDS) {
      for (const pattern of entry[field] || []) {
        const key = entry.ImportPath + '\n' + pattern;
        if (!patterns.has(key)) patterns.set(key, {importPath: entry.ImportPath, covers: embedPattern(entry.Dir, pattern, exists)});
      }
    }
  }
  const byDir = new Map([...packages].map(([importPath, info]) => [info.dir, importPath]));
  const moduleDirs = new Set(modules.map(module => module.Dir));
  const direct = new Set();
  for (const file of changed) {
    const name = path.basename(file), dir = path.dirname(file);
    if (WORKSPACE_MANIFESTS.has(name) && dir === root) {
      return {full: true, reason: 'the workspace manifest ' + name + ' changed'};
    }
    if (MODULE_MANIFESTS.has(name) && moduleDirs.has(dir)) {
      return {full: true, reason: 'the module manifest ' + path.relative(root, file) + ' changed'};
    }
    const declared = owners(file);
    for (const owned of declared) {
      if (!byDir.has(owned)) throw new Error('go-owners names ' + (path.relative(root, owned) || '.') + ', which holds no package');
      direct.add(byDir.get(owned));
    }
    // A file belongs to the package of its directory, to the package whose
    // testdata tree holds it and to every package that embeds it, all at once:
    // a package can embed a file that lives in another package's directory.
    const holders = [...(embedders.get(file) || [])];
    // What go list reports as embedded is exact for a file that is there.
    if (!exists(file)) {
      for (const {importPath, covers} of patterns.values()) {
        if (covers(file)) holders.push(importPath);
      }
    }
    if (byDir.has(dir)) holders.push(byDir.get(dir));
    else holders.push(...ownerByTestdata(file, byDir));
    for (const holder of holders) direct.add(holder);
    if (holders.length || declared.length) continue;
    if (file.endsWith('.go') && !exists(file)) {
      return {full: true, reason: 'a Go file outside every remaining package was removed: ' + path.relative(root, file)};
    }
    return {full: true, reason: 'no package owns ' + path.relative(root, file)};
  }
  const affected = new Set(direct);
  for (const entry of entries) {
    const name = owner(entry, dirs);
    if (!packages.has(name)) continue;
    if (loadFailed(entry)) { affected.add(name); continue; }
    if ((entry.Deps || []).some(dep => direct.has(stripVariant(dep)))) affected.add(name);
  }
  return {full: false, reason: direct.size ? direct.size + ' changed package(s) and their dependents' : 'no package changed',
    packages: [...affected].sort().map(importPath => ({importPath, ...packages.get(importPath)}))};
}
// A package go list could not load is affected whatever changed, so its
// failure surfaces. One whose files the build tags or platform exclude is
// not broken; another configuration may build it.
function loadFailed(entry) {
  const excluded = error => /build constraints exclude all Go files/.test((error && error.Err) || '');
  return Boolean(entry.Error && !excluded(entry.Error)) || (entry.DepsErrors || []).some(error => !excluded(error));
}
// A file in a package's testdata tree belongs to that package.
function ownerByTestdata(file, byDir) {
  let dir = path.dirname(file), testdata = false;
  for (;;) {
    if (path.basename(dir) === 'testdata') testdata = true;
    const parent = path.dirname(dir);
    if (parent === dir) return [];
    dir = parent;
    if (testdata && byDir.has(dir)) return [byDir.get(dir)];
  }
}
const SOURCE_FIELDS = ['GoFiles', 'CgoFiles', 'CFiles', 'CXXFiles', 'MFiles', 'HFiles', 'FFiles', 'SFiles', 'SwigFiles',
  'SwigCXXFiles', 'SysoFiles'];
const CLOSURE_FIELDS = ['ImportPath', 'Name', 'Dir', 'Module', ...SOURCE_FIELDS, 'EmbedFiles', 'EmbedPatterns', 'Error', 'DepsErrors'].join(',');
// The names go build compiles from a package directory, tests aside.
const SOURCE_NAME = /\.(?:go|c|cc|cpp|cxx|m|h|hh|hpp|hxx|f|F|for|f90|s|S|sx|swig|swigcxx|syso)$/;
// What building a binary reads from the checkout: the non-test source and
// embedded files of every package of its go list -deps closure that lives
// under the checkout, the profile beside each main package (default.pgo,
// which -pgo=auto applies to the whole build), the go.mod and go.sum of
// their modules, and the workspace manifests. Test files and testdata are
// not in it, so a change to them does not touch the binary. Nor is a file a
// C or assembly source includes that go list names in no field, which go
// build does not rebuild for either: a job lists such a file in its paths.
// entries may union several configurations. files holds what the build reads
// now, and each profile's path whether or not one is there. A file the build
// read before the change may be in no list: one that was removed, or one a
// build constraint excludes since. before tells whether the build may have
// read a file then: a source file beside a package's sources, there or not,
// or a removed file one of the packages' embed patterns covered.
function binaryClosure(checkout, root, entries, exists) {
  const inside = dir => {
    const relative = path.relative(checkout, dir);
    return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  const files = new Set([path.join(root, 'go.work'), path.join(root, 'go.work.sum')]);
  const dirs = new Set(), patterns = new Map();
  let broken = '';
  for (const entry of entries) {
    if (!entry.Dir || !inside(entry.Dir)) continue;
    if (loadFailed(entry)) broken ||= entry.ImportPath;
    dirs.add(entry.Dir);
    if (entry.Name === 'main') files.add(path.join(entry.Dir, 'default.pgo'));
    for (const field of [...SOURCE_FIELDS, 'EmbedFiles']) {
      for (const file of entry[field] || []) files.add(path.join(entry.Dir, file));
    }
    for (const pattern of entry.EmbedPatterns || []) {
      const key = entry.Dir + '\n' + pattern;
      if (!patterns.has(key)) patterns.set(key, embedPattern(entry.Dir, pattern, exists));
    }
    const module = entry.Module && (entry.Module.Replace || entry.Module);
    if (module && module.GoMod && inside(module.GoMod)) {
      files.add(module.GoMod);
      files.add(path.join(path.dirname(module.GoMod), 'go.sum'));
    }
  }
  const before = file => {
    const name = path.basename(file);
    if (dirs.has(path.dirname(file)) && SOURCE_NAME.test(name) && !name.endsWith('_test.go')) return true;
    // What go list reports as embedded is exact for a file that is there.
    return !exists(file) && [...patterns.values()].some(covers => covers(file));
  };
  return {files, broken, before};
}
// Per module, the package directories to run on, relative to the module
// ("." or "./a/b"), keyed by the module's directory relative to the Go root.
// A full run lists "./..." for every module.
function byModule(root, modules, result) {
  const key = dir => path.relative(root, dir).split(path.sep).join('/') || '.';
  const out = {};
  if (result.full) {
    for (const module of modules) out[key(module.Dir)] = ['./...'];
    return out;
  }
  for (const pkg of result.packages) {
    const relative = path.relative(pkg.module, pkg.dir).split(path.sep).join('/');
    (out[key(pkg.module)] ||= []).push(relative ? './' + relative : '.');
  }
  return Object.fromEntries(Object.keys(out).sort().map(module => [module, out[module].sort()]));
}
// The affected packages as go command arguments from the Go root: import
// paths, or each module's path/... for a full run. Naming packages puts go
// test in package list mode, where it caches results, so an affected package
// whose test inputs did not change replays from the test cache.
function importArgs(modules, result) {
  if (result.full) return modules.map(module => module.Path + '/...');
  return result.packages.map(pkg => pkg.importPath);
}
// Package directories relative to the Go root, as scope job patterns match them.
function rootDirs(root, result) {
  return result.packages.map(pkg => {
    const relative = path.relative(root, pkg.dir).split(path.sep).join('/');
    return relative ? './' + relative : '.';
  });
}
module.exports = {CLOSURE_FIELDS, LIST_FIELDS, affectedPackages, binaryClosure, byModule, importArgs, owner, parseStream, rootDirs, stripVariant};

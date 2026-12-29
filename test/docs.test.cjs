'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^#{1,6} +(.*?)\s*$/;
const LINK = /\]\(([^)\s]+)\)/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// A page of this repository's documentation, as a message or a comment names it.
const NAMED_PAGE = /\bdocs\/[\w./-]+\.md\b/g;
const DOCS_URL = /\bdocsUrl\('([^']*)', '([^']*)'/g;
// Tests and their fixtures name pages of repositories they make up.
const TEST = /(^|\/)(test|testdata|fixtures)\/|\.test\.[cm]js$|_test\.py$/;

// Tracked files and those not yet added, so a new page is checked before its commit.
const files = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard'], {encoding: 'utf8'})
  .trimEnd().split('\n').filter(file => fs.existsSync(path.join(ROOT, file)));
const pages = files.filter(file => file.endsWith('.md'));
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

// prose returns a page's lines outside its fenced blocks, each with its line number.
function prose(file) {
  const lines = [];
  let fenced = false;
  read(file).split('\n').forEach((text, index) => {
    if (FENCE.test(text)) fenced = !fenced;
    else if (!fenced) lines.push({text, line: index + 1});
  });
  return lines;
}

// anchors returns the anchor GitHub gives each heading of a page: the
// heading's text in lower case without its punctuation, spaces as hyphens,
// and a count after the second heading of one text.
function anchors(file) {
  const seen = new Map();
  const found = new Set();
  for (const {text} of prose(file)) {
    const heading = HEADING.exec(text);
    if (!heading) continue;
    const shown = heading[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const base = shown.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replaceAll(' ', '-');
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    found.add(count === 0 ? base : base + '-' + count);
  }
  return found;
}

// links returns each relative link of a page as {line, target}, code spans left out.
function links(file) {
  const found = [];
  for (const {text, line} of prose(file)) {
    for (const [, target] of text.replace(/`[^`]*`/g, '').matchAll(LINK)) {
      if (!SCHEME.test(target)) found.push({line, target});
    }
  }
  return found;
}

test('every link between pages reaches a file, and its anchor a heading', () => {
  const headings = new Map(pages.map(page => [page, anchors(page)]));
  const broken = [];
  for (const page of pages) {
    for (const {line, target} of links(page)) {
      const [file, anchor] = target.split('#');
      const reached = file === '' ? page : path.posix.normalize(path.posix.join(path.posix.dirname(page), file));
      if (!fs.existsSync(path.join(ROOT, reached))) broken.push(`${page}:${line}: ${target} is no file`);
      else if (anchor !== undefined && headings.has(reached) && !headings.get(reached).has(anchor)) {
        broken.push(`${page}:${line}: ${target} names no heading of ${reached}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test('the documentation index lists every page under docs', () => {
  const index = 'docs/README.md';
  const listed = new Set(links(index).map(({target}) => path.posix.normalize(path.posix.join('docs', target.split('#')[0]))));
  const unlisted = pages.filter(page => page.startsWith('docs/') && page !== index && !listed.has(page));
  assert.deepEqual(unlisted, []);
});

// items returns a page's list items and paragraphs, each as one string.
function items(file) {
  const found = [];
  let open = false;
  for (const {text} of prose(file)) {
    if (text.trim() === '') open = false;
    else if (open && !/^\s*[-*] /.test(text)) found[found.length - 1] += '\n' + text;
    else {
      found.push(text);
      open = true;
    }
  }
  return found;
}

// names says whether text names an action: in a code span, or in a call of it.
function names(text, action) {
  return text.includes('`' + action + '`') || text.includes(`ashtonian/go-ci-actions/${action}@`);
}

test('the README names every action beside a link to a page that names it', () => {
  const actions = files.filter(file => /^[a-z][\w-]*\/action\.yml$/.test(file)).map(file => path.posix.dirname(file));
  const listed = items('README.md').map(item => {
    const linked = [...item.matchAll(/\]\((docs\/[^)#\s]+\.md)/g)].map(([, page]) => page);
    return {item, linked: linked.filter(page => pages.includes(page))};
  });
  const unlinked = actions.filter(action => {
    const beside = listed.filter(({item}) => names(item, action));
    return !beside.some(({linked}) => linked.some(page => names(read(page), action)));
  });
  assert.deepEqual(unlinked, []);
});

test('a page that code names exists, and so does a heading docsUrl links', () => {
  const sources = files.filter(file => /\.(cjs|mjs|py|yml)$/.test(file) && !TEST.test(file));
  const missing = [];
  for (const file of sources) {
    const text = read(file);
    for (const [named] of text.matchAll(NAMED_PAGE)) {
      if (!fs.existsSync(path.join(ROOT, named))) missing.push(`${file}: ${named} is no file`);
    }
    for (const [, page, anchor] of text.matchAll(DOCS_URL)) {
      const linked = `docs/release-please/${page}.md`;
      if (!pages.includes(linked)) missing.push(`${file}: docsUrl names ${linked}, which is no file`);
      else if (!anchors(linked).has(anchor)) missing.push(`${file}: docsUrl names #${anchor}, no heading of ${linked}`);
    }
  }
  assert.deepEqual(missing, []);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as upstream from './upstream.mjs';

const HERE = import.meta.dirname;
const ADAPTER = 'upstream.mjs';
// A module specifier that names the package, however it is loaded.
const NAMES_PACKAGE = /\b(?:from|import|require|resolve)\s*\(?\s*['"`]release-please(?=['"`/])/;
const TAKES = /\{([^{}]*)\}\s*(?:from\s*'\.\/upstream\.mjs'|=\s*await import\('\.\/upstream\.mjs'\))/g;

const modules = fs.readdirSync(HERE).filter(file => file.endsWith('.mjs') && file !== ADAPTER);
const source = file => fs.readFileSync(path.join(HERE, file), 'utf8');

test('only the adapter names release-please', () => {
  const naming = modules.filter(file => file !== path.basename(import.meta.filename) && NAMES_PACKAGE.test(source(file)));
  assert.deepEqual(naming, [], `import these through ${ADAPTER}`);
  for (const loaded of ["from 'release-please'", "import('release-please/build/src/x.js')", 'require("release-please/build/src/x.js")', "resolve('release-please')"]) {
    assert.match(loaded, NAMES_PACKAGE);
  }
  assert.doesNotMatch("path.join(linked, 'release-please', 'action.mjs')", NAMES_PACKAGE);
});

test('the adapter exports what the engine takes, and nothing else', () => {
  const taken = new Set();
  for (const file of modules) {
    for (const [, names] of source(file).matchAll(TAKES)) {
      for (const name of names.split(',')) taken.add(name.trim());
    }
  }
  taken.delete('');
  assert.deepEqual([...taken].sort(), Object.keys(upstream).sort());
  for (const [name, value] of Object.entries(upstream)) {
    assert.notEqual(value, undefined, `release-please ${upstream.VERSION} no longer provides ${name}`);
  }
});

test('a replacement goes in place of a method release-please has, and nowhere else', () => {
  class Stock {
    static parse() {
      return 'stock parse';
    }

    render() {
      return 'stock render';
    }
  }
  const body = new Stock();

  assert.equal(upstream.replaceMethods(body, { render: () => 'replaced' }), body);
  assert.equal(body.render(), 'replaced');
  assert.equal(new Stock().render(), 'stock render');

  upstream.replaceMethods(Stock, { parse: () => 'replaced' });
  assert.equal(Stock.parse(), 'replaced');

  const version = upstream.VERSION.replaceAll('.', '\\.');
  assert.throws(() => upstream.replaceMethods(body, { renamed() {} }), new RegExp(`^Error: release-please ${version} has no Stock method renamed to replace$`));
  assert.throws(() => upstream.replaceMethods(Stock, { renamed() {} }), /has no Stock method renamed to replace$/);
  assert.throws(() => upstream.replaceMethods(Stock.prototype, { parse() {} }), /has no Stock method parse to replace$/);
});

test("release-please's own body reading and rendering stay reachable once replaced", () => {
  const { PullRequestBody, Version, replacePullRequestBody, stockParseBody, stockRenderBody } = upstream;
  const stock = { parse: PullRequestBody.parse, render: PullRequestBody.prototype.toString };
  const body = new PullRequestBody([{ component: 'a', version: Version.parse('1.2.3'), notes: 'notes' }], { useComponents: true });
  const rendered = body.toString();
  try {
    replacePullRequestBody({ parse: () => 'replaced parse', render: () => 'replaced render' });
    assert.equal(PullRequestBody.parse(rendered), 'replaced parse');
    assert.equal(body.toString(), 'replaced render');
    assert.equal(stockRenderBody(body), rendered);
    assert.deepEqual(stockParseBody(rendered).releaseData.map(release => [release.component, release.version.toString(), release.notes]), [['a', '1.2.3', 'notes']]);
  } finally {
    replacePullRequestBody(stock);
  }
});

'use strict';
// Read access to private Go module repositories for one job (private-modules/).
const {appended, tokenEntries} = require('./gitconfig.cjs');
const {match} = require('./pathmatch.cjs');

const DEFAULT_SERVER = 'https://github.com';
// What an owner or a repository name is written with. It also keeps a name
// from reaching into another URL or another configuration key.
const NAME = /^[A-Za-z0-9_.-]+$/;

function checkedName(what, name) {
  if (!NAME.test(name) || name === '.' || name === '..') {
    throw new Error(what + ' ' + JSON.stringify(name) + ' is not a name: letters, digits, ".", "_" and "-"');
  }
  if (name.endsWith('.git')) throw new Error(what + ' ' + JSON.stringify(name) + ' ends in .git, which the go command leaves off the URL it fetches');
  return name;
}
// repositoryNames reads the repositories input: names separated by commas,
// spaces or line breaks.
function repositoryNames(listed) {
  const names = listed.split(/[\s,]+/).filter(Boolean);
  if (names.length === 0) throw new Error('repositories names no repository');
  const seen = new Set();
  for (const name of names) {
    checkedName('repository', name);
    if (seen.has(name)) throw new Error('repositories names ' + name + ' twice');
    seen.add(name);
  }
  return names;
}
// matchesPrefixPatterns is golang.org/x/mod/module's MatchPrefixPatterns, by
// which the go command reads GOPRIVATE: a glob of N path elements, less one
// trailing slash, is matched against target's first N.
function matchesPrefixPatterns(globs, target) {
  const elements = target.split('/');
  for (const listed of globs.split(',')) {
    const glob = listed.endsWith('/') ? listed.slice(0, -1) : listed;
    if (glob === '') continue;
    const count = glob.split('/').length;
    if (count > elements.length) continue;
    const prefix = elements.slice(0, count).join('/');
    let matched = false;
    try {
      matched = match(glob, prefix);
    } catch {
      // The go command takes a malformed glob as one that matches nothing.
    }
    if (matched) return true;
  }
  return false;
}
function server(env) {
  const url = new URL(env.GITHUB_SERVER_URL || DEFAULT_SERVER);
  if (url.protocol !== 'https:') throw new Error('GITHUB_SERVER_URL is ' + url.href + ', not an https URL');
  return url;
}
// plan checks the step's inputs and the job's GOPRIVATE, and returns the
// owner, the repositories and where the token comes from: 'app' for the
// App's credentials, 'token' for the token input when the App's key is
// empty. It throws what the step fails with.
function plan({owner, repositories, appClientId, hasKey, hasToken}, env) {
  checkedName('owner', owner);
  const names = repositoryNames(repositories);
  let source;
  if (hasKey && appClientId !== '') source = 'app';
  else if (hasKey) throw new Error('app-private-key is set and app-client-id is empty');
  else if (hasToken) source = 'token';
  else throw new Error('give app-client-id and app-private-key, or token: the job has no credentials to read ' + owner + "'s repositories with");
  const host = server(env).host;
  const goprivate = env.GOPRIVATE || '';
  const exposed = names.map(name => host + '/' + owner + '/' + name).filter(module => !matchesPrefixPatterns(goprivate, module));
  if (exposed.length > 0) {
    throw new Error('GOPRIVATE (' + (goprivate || 'unset') + ') does not cover ' + exposed.join(', ') +
      ', so the go command would ask the public module proxy and checksum database for it: set GOPRIVATE in the workflow\'s top-level env, for every job');
  }
  return {owner, repositories: names, source};
}
// access returns what gives the rest of the job its access: variables, the
// environment every later step gets, and secrets, the values a log must
// mask. git sends token to each repository's URL and to no other, never
// prompts for credentials, and runs no maintenance of its own: the go
// command fetches a module repository one version at a time into one
// directory, and the maintenance git starts detached after a fetch rewrites
// that directory's shallow file under the next one, which then fails
// ("shallow file has changed since we read it").
function access({owner, repositories, token}, env) {
  if (!token) throw new Error('no token was minted or given');
  if (/[\r\n]/.test(token)) throw new Error('the token holds a line break');
  const origin = server(env).origin;
  const entries = [];
  const secrets = [token];
  for (const name of repositories) {
    const added = tokenEntries(origin + '/' + owner + '/' + name, token);
    entries.push(...added);
    secrets.push(added[1][1].split(' ').pop());
  }
  entries.push(['maintenance.auto', 'false'], ['gc.auto', '0']);
  const variables = {...appended(env, entries), GIT_TERMINAL_PROMPT: '0'};
  return {variables, secrets: [...new Set(secrets)]};
}
module.exports = {access, matchesPrefixPatterns, plan, repositoryNames};

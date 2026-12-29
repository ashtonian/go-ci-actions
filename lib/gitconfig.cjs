'use strict';
// git configuration given through a process's environment (GIT_CONFIG_COUNT
// and its keys and values): it reaches that process and the ones it starts,
// and no file on the runner keeps it.

// tokenEntries returns the entries that make git send token, as
// actions/checkout authenticates, to url and the paths under it and to no
// other URL: git matches http.<url>.* to a request by its host and by whole
// path segments. The empty value first drops a header configured for the URL
// or its server, such as the one a checkout persists: git would send both,
// and GitHub refuses a request with two.
function tokenEntries(url, token) {
  const key = 'http.' + url + '.extraheader';
  const credentials = Buffer.from('x-access-token:' + token).toString('base64');
  return [[key, ''], [key, 'AUTHORIZATION: basic ' + credentials]];
}
// appended returns the variables that add entries, [key, value] pairs, after
// the ones env already holds, which stay as they are.
function appended(env, entries) {
  const held = env.GIT_CONFIG_COUNT || '0';
  if (!/^\d+$/.test(held)) throw new Error('GIT_CONFIG_COUNT is ' + JSON.stringify(held) + ', not a count');
  const first = Number(held);
  const variables = {GIT_CONFIG_COUNT: String(first + entries.length)};
  entries.forEach(([key, value], i) => {
    variables['GIT_CONFIG_KEY_' + (first + i)] = key;
    variables['GIT_CONFIG_VALUE_' + (first + i)] = value;
  });
  return variables;
}
module.exports = {appended, tokenEntries};

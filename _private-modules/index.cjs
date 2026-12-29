'use strict';
const {exportVariable, input, output} = require('../lib/policy.cjs');
const {access, plan, repositoryNames} = require('../lib/privatemodules.cjs');

function main(command, env) {
  const owner = input('owner');
  if (command === 'plan') {
    const planned = plan({
      owner,
      repositories: input('repositories'),
      appClientId: input('app-client-id'),
      hasKey: input('has-key') === 'true',
      hasToken: input('has-token') === 'true',
    }, env);
    output('repositories', planned.repositories.join(','));
    output('source', planned.source);
    return;
  }
  if (command === 'configure') {
    const repositories = repositoryNames(input('repositories'));
    const granted = access({owner, repositories, token: input('token')}, env);
    for (const secret of granted.secrets) console.log('::add-mask::' + secret);
    for (const [name, value] of Object.entries(granted.variables)) exportVariable(name, value);
    console.log('git reads ' + repositories.map(name => owner + '/' + name).join(', ') + ' with the token for the rest of the job');
    return;
  }
  throw new Error('command is ' + JSON.stringify(command) + ', not plan or configure');
}
try {
  main(input('command'), process.env);
} catch (error) {
  console.log('::error title=private-modules::' + error.message.replace(/\r?\n/g, ' '));
  process.exitCode = 1;
}

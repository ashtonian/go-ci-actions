import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Lexer} from '@actions/expressions';
import {answer, answerLine} from '../evaluate.mjs';

const CONTEXT = {
  github: {event_name: 'push', actor_id: '1234567', event: {head_commit: {message: 'chore: release main (#9)'}}},
  needs: {
    scope: {result: 'success', outputs: {jobs: '["test","lint"]', lint: 'true'}},
    'release-please': {result: 'failure', outputs: {parse_tag: ''}},
  },
  inputs: {release: false},
};
const SUCCEEDED = {success: true, failure: false, cancelled: false};

function evaluate(expression, context = CONTEXT, status = SUCCEEDED) {
  return answer({op: 'evaluate', expression, context, status});
}

test('an expression evaluates to the value Actions gives it', () => {
  const cases = [
    ['true', true],
    ['null', null],
    ["'it''s'", "it's"],
    ['0x10', 16],
    ['-1.5e1', -15],
    ['github.event_name', 'push'],
    ['GITHUB.EVENT_NAME', 'push'],
    ["github['event_name']", 'push'],
    ['github.event.head_commit.message', 'chore: release main (#9)'],
    ['github.missing.deeper', null],
    ['needs.release-please.outputs.parse_tag', ''],
    ['needs.*.result', ['success', 'failure']],
    ['fromJSON(needs.scope.outputs.jobs)[1]', 'lint'],
    ["format('{0}-{1}{{x}}', 'a', 1)", 'a-1{x}'],
    ['${{ github.actor_id }}', '1234567'],
    ['needs.scope', {result: 'success', outputs: {jobs: '["test","lint"]', lint: 'true'}}],
    // && and || yield an operand.
    ["'' || 'b'", 'b'],
    ["'a' || 'b'", 'a'],
    ["'a' && 'b'", 'b'],
    ["0 && 'b'", 0],
    ["inputs.release && 'x' || ''", ''],
    ["!inputs.release && 'x' || ''", 'x'],
    ["!''", true],
    ["!'false'", false],
    // Precedence: ! over the comparisons, over == and !=, over &&, over ||.
    ['true || false && false', true],
    ['(true || false) && false', false],
    ['!true == false', true],
    ['1 < 2 == true', true],
    ["github.event_name == 'push' && github.actor_id == '1234567' || false", true],
    // A comparison coerces operands of different types to numbers and ignores case.
    ["'PUSH' == github.event_name", true],
    ['github.actor_id == 1234567', true],
    ["'' == 0", true],
    ['null == 0', true],
    ['true == 1', true],
    ["'abc' == 0", false],
    ["'abc' != 0", true],
    ["'b' > 'A'", true],
    ["'x' < 1", false],
    ['needs.scope == needs.scope', true],
    ['needs.scope == needs.release-please', false],
    // NaN is unordered.
    ["'abc' < 1", false],
    ["'abc' >= 1", false],
    ["'abc' == 'abc' && 'abc' < 'abc'", false],
    ["startsWith(github.event.head_commit.message, 'CHORE: release main')", true],
    ["endsWith(github.event.head_commit.message, '(#9)')", true],
    ["contains(needs.scope.outputs.jobs, '\"test\"')", true],
    ["contains(needs.scope.outputs.jobs, '\"tes\"')", false],
    ["contains(needs.*.result, 'FAILURE')", true],
    ["contains(needs.*.result, 'cancelled')", false],
    ["contains('abc', 'B')", true],
    ["join(needs.*.result, '+')", 'success+failure'],
    ["case(inputs.release, 'release', 'check')", 'check'],
  ];
  for (const [expression, value] of cases) assert.deepEqual(evaluate(expression), {value}, expression);
});

test('a number JSON cannot carry is answered by name', () => {
  assert.deepEqual(evaluate('NaN'), {number: 'NaN'});
  assert.deepEqual(evaluate('Infinity'), {number: 'Infinity'});
  assert.deepEqual(evaluate('-Infinity'), {number: '-Infinity'});
});

test('an expression Actions would refuse is an error', () => {
  const cases = {
    'github.event_name ==': /Unexpected end of expression/,
    '(true': /Unexpected end of expression/,
    'true false': /Unexpected symbol/,
    'contains(': /Unexpected end of expression/,
    "github.'event'": /Unexpected symbol/,
    "hashFiles('x')": /Unrecognized function: 'hashFiles'/,
    'success(1)': /Too many parameters/,
    "github.event_name = 'push'": /Unexpected symbol/,
    // A context the caller did not supply is one the expression may not use.
    'vars.DEPLOY': /Unrecognized named-value: 'vars'/,
    "fromJSON('')": /empty input/,
    '': /the expression is empty/,
  };
  for (const [expression, error] of Object.entries(cases)) assert.throws(() => evaluate(expression), error, expression);
});

test('a string literal unescapes each doubled quote', () => {
  assert.deepEqual(evaluate("'it''s a ''test'''"), {value: "it's a 'test'"});
  assert.deepEqual(evaluate("contains('don''t', '''') && 'a''''b' == format('a{0}{0}b', '''')"), {value: true});
  // The library alone unescapes the first: when this fails, lex() no longer needs to.
  const [literal] = new Lexer("'a''b''c'").lex().tokens;
  assert.equal(literal.value, "a'b''c");
});

test('a status function is called when its name is followed by a parenthesis', () => {
  const cases = [
    ['success()', true],
    ['!cancelled() && github.event_name == \'push\'', true],
    ['ALWAYS ( )', true],
    ["contains('false', failure())", true],
    ["hashFiles('go.sum') != '' && always()", true],
    ["github.event_name == 'push'", false],
    ["'success()' == needs.scope.result", false],
    ['needs.success.result', false],
    ["contains(needs.*.result, 'failure')", false],
  ];
  for (const [expression, expected] of cases) {
    assert.deepEqual(answer({op: 'callsStatus', expression}), {callsStatus: expected}, expression);
  }
});

test('an if runs as success() && (if) unless it calls a status function', () => {
  const status = (results, cancelled = false) => ({
    success: results.every(result => result === 'success') && !cancelled,
    failure: results.includes('failure'),
    cancelled,
  });
  const cases = [
    ["github.event_name == 'push'", status(['success', 'success']), true],
    ["github.event_name == 'push'", status(['failure']), false],
    ["github.event_name == 'pull_request'", status(['success']), false],
    // A status function anywhere turns off the implicit success().
    ["!cancelled() && github.event_name == 'push'", status(['failure']), true],
    ["!cancelled() && github.event_name == 'push'", status(['failure'], true), false],
    ['failure()', status(['success', 'failure']), true],
    ['failure()', status(['success', 'success']), false],
    ['always()', status(['cancelled'], true), true],
    ["success() || github.event_name == 'pull_request'", status(['skipped']), false],
    // Inside a function's arguments too.
    ["contains('false', success())", status(['failure']), true],
    // The value's truth, as Actions reads it, decides.
    ['needs.scope.outputs.lint', status(['success']), true],
    ['needs.release-please.outputs.parse_tag', status(['success']), false],
    ['needs.scope', status(['success']), true],
    ['0', status(['success']), false],
  ];
  for (const [expression, given, runs] of cases) {
    assert.deepEqual(answer({op: 'runs', expression, context: CONTEXT, status: given}), {runs}, expression);
  }
});

test('an if with no status function is not evaluated after a failure, only read', () => {
  const failed = {success: false, failure: true, cancelled: false};
  assert.deepEqual(answer({op: 'runs', expression: "fromJSON('')", context: CONTEXT, status: failed}), {runs: false});
  assert.throws(() => answer({op: 'runs', expression: "fromJSON('')", context: CONTEXT, status: SUCCEEDED}), /empty input/);
  assert.throws(() => answer({op: 'runs', expression: 'vars.DEPLOY ==', context: CONTEXT, status: failed}), /Unrecognized named-value/);
});

test('a malformed request is answered with its error', () => {
  const cases = [
    ['not json', /not valid JSON/],
    ['[]', /a request must be a JSON object/],
    ['{"op": "evaluate", "expression": 1}', /expression must be a string/],
    ['{"op": "compile", "expression": "true"}', /unknown op "compile"/],
    ['{"op": "evaluate", "expression": "true"}', /context must be an object/],
    ['{"op": "evaluate", "expression": "true", "context": []}', /context must be an object/],
    ['{"op": "evaluate", "expression": "true", "context": {}}', /status must hold success, failure and cancelled/],
    ['{"op": "runs", "expression": "true", "context": {}, "status": {"success": "yes"}}', /status must hold/],
  ];
  for (const [line, error] of cases) assert.match(JSON.parse(answerLine(line)).error, error, line);
});

test('the service answers each line of its input in order, and ends with it', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../evaluate.mjs', import.meta.url))], {stdio: ['pipe', 'pipe', 'inherit']});
  const requests = [
    {op: 'evaluate', expression: 'github.event_name', context: CONTEXT, status: SUCCEEDED},
    {op: 'evaluate', expression: 'github.event_name ==', context: CONTEXT, status: SUCCEEDED},
    {op: 'callsStatus', expression: 'always()'},
  ];
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stdin.end(requests.map(request => JSON.stringify(request)).join('\n') + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.deepEqual(output.trimEnd().split('\n').map(line => JSON.parse(line)),
    [{value: 'push'}, {error: "Unexpected end of expression: '=='"}, {callsStatus: true}]);
});

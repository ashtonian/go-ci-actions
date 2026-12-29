// GitHub Actions expressions, evaluated by GitHub's own evaluator
// (@actions/expressions): one JSON request per line of stdin, one JSON answer
// per line of stdout, in order. lib/expressions.py is the client.
//
//   {"op": "evaluate", "expression", "context", "status"} -> {"value"} | {"number"}
//   {"op": "runs", "expression", "context", "status"}     -> {"runs"}
//   {"op": "callsStatus", "expression"}                   -> {"callsStatus"}
//
// Any request that fails answers {"error"}. context maps each context name
// the expression may use to its value; status holds what success(),
// failure() and cancelled() return.
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Evaluator, Lexer, Parser, data} from '@actions/expressions';
import {truthy} from '@actions/expressions/result';

const STATUS = ['success', 'failure', 'cancelled', 'always'];
const STATUS_FUNCTIONS = STATUS.map(name => ({name, minArgs: 0, maxArgs: 0}));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The expression as an if: may hold it, with or without ${{ }}.
function unwrap(text) {
  if (typeof text !== 'string') throw new Error('expression must be a string');
  const trimmed = text.trim();
  return trimmed.startsWith('${{') && trimmed.endsWith('}}') ? trimmed.slice(3, -2) : trimmed;
}

// The library's lexer unescapes only the first '' of a string literal. The
// runner unescapes each one (actions/runner, LexicalAnalyzer.cs), so a
// literal's value is taken from its text here.
function lex(text) {
  const tokens = new Lexer(unwrap(text)).lex().tokens;
  for (const token of tokens) {
    if (token.lexeme.startsWith("'")) token.value = token.lexeme.slice(1, -1).replaceAll("''", "'");
  }
  return tokens;
}

// Whether the expression calls a status function anywhere, which is what
// turns off the success() Actions otherwise puts in front of an if:. Only a
// call can be a name followed by "(".
function callsStatus(tokens) {
  return tokens.some((token, index) => STATUS.includes(token.lexeme.toLowerCase()) && tokens[index + 1].lexeme === '(');
}

function parse(tokens, context) {
  if (!isObject(context)) throw new Error('context must be an object of context name to value');
  const expression = new Parser(tokens, Object.keys(context), STATUS_FUNCTIONS).parse();
  if (expression === undefined) throw new Error('the expression is empty');
  return expression;
}

function run(expression, context, status) {
  const flags = ['success', 'failure', 'cancelled'];
  if (!isObject(status) || !flags.every(name => typeof status[name] === 'boolean')) {
    throw new Error('status must hold success, failure and cancelled as booleans');
  }
  const functions = new Map(STATUS.map(name =>
    [name, {name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(name === 'always' || status[name])}]));
  return new Evaluator(expression, JSON.parse(JSON.stringify(context), data.reviver), functions).evaluate();
}

// JSON has no NaN or Infinity, so a number that is one goes by name.
function plain(value) {
  if (value.kind === data.Kind.Number && !Number.isFinite(value.value)) return {number: String(value.value)};
  return {value: JSON.parse(JSON.stringify(value, data.replacer))};
}

export function answer(request) {
  if (!isObject(request)) throw new Error('a request must be a JSON object');
  const tokens = lex(request.expression);
  switch (request.op) {
    case 'callsStatus':
      return {callsStatus: callsStatus(tokens)};
    case 'evaluate':
      return plain(run(parse(tokens, request.context), request.context, request.status));
    case 'runs': {
      // Actions evaluates success() && (if) unless the if calls a status
      // function, and && does not evaluate its right side after a false.
      const expression = parse(tokens, request.context);
      if (!callsStatus(tokens) && request.status?.success === false) return {runs: false};
      return {runs: truthy(run(expression, request.context, request.status))};
    }
    default:
      throw new Error('unknown op ' + JSON.stringify(request.op));
  }
}

export function answerLine(line) {
  try {
    return JSON.stringify(answer(JSON.parse(line)));
  } catch (error) {
    return JSON.stringify({error: error.message});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for await (const line of readline.createInterface({input: process.stdin, crlfDelay: Infinity})) {
    process.stdout.write(answerLine(line) + '\n');
  }
}

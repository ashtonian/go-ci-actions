"""GitHub Actions expressions for a workflow test: what an `if:` or a
`${{ }}` evaluates to, and whether a job's gate lets the job run.

GitHub's own evaluator answers (expressions/evaluate.mjs, around
@actions/expressions); an Evaluator starts it once and asks over a pipe. It
needs node on PATH and the service's dependency in place: `npm ci` in
expressions/, which install.cjs runs.
"""

import json
import os
import subprocess
import threading

SERVICE = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "expressions", "evaluate.mjs")
# How long the service gets to leave once its input closes.
EXIT_TIMEOUT_SECONDS = 5
# What the status functions return where nothing upstream failed or was cancelled.
SUCCEEDED = {"success": True, "failure": False, "cancelled": False}


class ExpressionError(ValueError):
    """An expression Actions would refuse, or one whose evaluation fails."""


class EvaluatorError(RuntimeError):
    """The evaluator did not start, or left before it answered."""


def job_status(results, cancelled=False):
    """What success(), failure() and cancelled() return in a job's if.

    results maps every job the job needs, directly or through the jobs it
    needs, to that job's result; cancelled is whether the run was cancelled.
    """
    values = list(results.values())
    succeeded = not cancelled and all(result == "success" for result in values)
    status = {"success": succeeded, "failure": "failure" in values, "cancelled": cancelled}
    return status


class Evaluator:
    """GitHub's expression evaluator, as one node process that answers in turn.

    context, wherever it is taken, maps each context an expression may name
    (github, needs, inputs ...) to its value; an expression that names another
    is refused, as Actions refuses a context that is not available where the
    expression sits. Close the evaluator, or hold it in a with statement, to
    end the process.
    """

    def __init__(self, node="node"):
        self._lock = threading.Lock()
        try:
            self._process = subprocess.Popen([node, SERVICE], stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8")
        except OSError as error:
            raise EvaluatorError(f"starting {node} for {SERVICE}: {error}") from error

    def __enter__(self):
        return self

    def __exit__(self, *exception):
        self.close()

    def close(self):
        """End the process. Closing twice is fine."""
        process = self._process
        try:
            process.stdin.close()
        except OSError:
            # It left with a request unread.
            pass
        try:
            process.wait(timeout=EXIT_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdout.close()

    def evaluate(self, expression, context, status=SUCCEEDED):
        """The expression's value: None, a bool, a number, a string, or a list or dict of them.

        status holds what success(), failure() and cancelled() return.
        """
        answer = self._ask({"op": "evaluate", "expression": expression, "context": context, "status": status})
        if "number" in answer:
            # NaN and the infinities, which JSON does not carry.
            return float(answer["number"])
        return answer["value"]

    def job_runs(self, gate, context, results, cancelled=False):
        """Whether a job runs, from its if (None when it has none) and job_status's arguments.

        Actions puts success() in front of an if that calls no status function.
        """
        expression = "success()" if gate is None else gate
        status = job_status(results, cancelled)
        answer = self._ask({"op": "runs", "expression": expression, "context": context, "status": status})
        return answer["runs"]

    def calls_status(self, expression):
        """Whether the expression calls success(), failure(), cancelled() or always() anywhere."""
        answer = self._ask({"op": "callsStatus", "expression": expression})
        return answer["callsStatus"]

    def _ask(self, request):
        line = json.dumps(request, allow_nan=False)
        process = self._process
        with self._lock:
            if process.stdin.closed:
                raise EvaluatorError("the expression evaluator is closed")
            try:
                process.stdin.write(line + "\n")
                process.stdin.flush()
                answered = process.stdout.readline()
            except OSError:
                answered = ""
        if not answered:
            try:
                left = f"exited with status {process.wait(timeout=EXIT_TIMEOUT_SECONDS)}"
            except subprocess.TimeoutExpired:
                left = "closed its output"
            raise EvaluatorError(f"{SERVICE} {left} before it answered; its own message is on standard error, "
                                 "and `npm ci` in its directory installs what it imports")
        answer = json.loads(answered)
        if "error" in answer:
            raise ExpressionError(answer["error"])
        return answer

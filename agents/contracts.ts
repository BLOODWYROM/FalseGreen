import { execFileSync } from "node:child_process";
import { ProposalError } from "./diagnostics.ts";

const target = "demo.py";
const selectionPaths = {
  "individual Python test file": "tests/test_demo.py",
  "Python test suite directory": "tests",
  "same module as target": target,
};
const testPaths = Object.values(selectionPaths);
const outcomes = ["ERROR", "TIMEOUT", "PASSED", "ASSERTION_FAILED", "SKIPPED", "OTHER_FAILURE"];
const selections = ["accepted", "ValueError"];

// These descriptions are public API contracts, never extracted from a mutant or model output.
const contracts = new Map([
  ["engine/isolation.py:validate_selection", {
    signature: "validate_selection(root: Path, target: Path, tests: Path) -> None",
    contract: "Accept a project-relative Python module and a distinct Python test file or suite directory. Reject traversal, missing files, symlinks and option injection with ValueError.",
    handoff: "Temporary root contains demo.py and tests/test_demo.py. inputs: ['demo.py', tests] with tests exactly 'tests/test_demo.py', 'tests' or 'demo.py'. expected: 'accepted' or 'ValueError'.",
    testInterface: `The temporary root already contains demo.py and tests/test_demo.py. Do not include root. `
      + `inputs must be an array of exactly two strings: inputs[0] is always "${target}"; `
      + `inputs[1] must be one of ${JSON.stringify(testPaths)}. Use literal relative paths, not Path objects. `
      + `Consider both documented forms of a distinct test selection, not just rejection cases. `
      + `Fixture categories: ${JSON.stringify(selectionPaths)}. No other paths are supported. `
      + `expected must be one of the strings ${JSON.stringify(selections)}.`,
  }],
  ["engine/policies.py:ExecutionPolicy.should_retry", {
    signature: "ExecutionPolicy.should_retry(outcome: Outcome, *, retries_used: NonNegativeInt) -> bool",
    contract: "Retry only ERROR or TIMEOUT while retries remain. The initial attempt does not count as a retry.",
    handoff: "Construct ExecutionPolicy(max_retries=n). inputs: [n, outcome name, retries_used]. Counts are nonnegative integers. expected: boolean.",
    testInterface: `inputs must be an array of exactly three values in order: max_retries, outcome name, retries_used. `
      + `Both counts must be JSON integers from 0 through ${Number.MAX_SAFE_INTEGER}. The outcome must be one of `
      + `${JSON.stringify(outcomes)} (uppercase string, no Outcome. prefix). expected must be a JSON boolean, true or false.`,
  }],
  ["engine/policies.py:ExecutionPolicy.execution_timeout", {
    signature: "ExecutionPolicy.execution_timeout(*, remaining_seconds: FiniteFloat) -> float",
    contract: "Cap an attempt by both the configured timeout and remaining budget. Raise TimeoutError when no time remains.",
    handoff: "Construct ExecutionPolicy(timeout_seconds=t). inputs: [positive finite t, finite remaining_seconds]. expected: 'TimeoutError' for nonpositive remaining_seconds, otherwise min(t, remaining_seconds).",
    testInterface: `inputs must be an array of exactly two finite JSON numbers: inputs[0] is timeout_seconds `
      + `(strictly positive), inputs[1] is remaining_seconds (any sign). expected must be the string "TimeoutError" `
      + `when remaining_seconds is zero or negative, otherwise the smaller of the two numbers as a JSON number.`,
  }],
]);

export type Candidate = {
  mutation_id: string;
  path: string;
  function: string;
  line: number;
  column: number;
  original_operator: string;
  replacement_operator: string;
};

export function reviewReport(report: string) {
  if (typeof report !== "string" || !/^[a-f0-9]{32}$/.test(report)) throw new Error("Expected a Python report ID");
  const output = execFileSync("python", ["-m", "integrations.omega_reports", report, "--identity"], {
    encoding: "utf8", env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  });
  const { rows, digest }: { rows: Candidate[]; digest: string } = JSON.parse(output);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Missing report identity");
  return { rows: rows.filter(row => contracts.has(key(row))).slice(0, 10), digest };
}

export function candidates(report: string): Candidate[] {
  return reviewReport(report).rows;
}

function key(candidate: Candidate) {
  return `${candidate.path}:${candidate.function}`;
}

// Omega persists the Scout handoff. Keep its bytes stable across retries; the provider
// receives the current public brief only after the handoff passes the isolation check.
export function checkpointBrief(candidate: Candidate): string {
  const spec = contracts.get(key(candidate));
  if (!spec) throw new ProposalError("unsupported_function");
  return JSON.stringify({ signature: spec.signature, contract: spec.contract, testInterface: spec.handoff });
}

export function brief(candidate: Candidate): string {
  const spec = contracts.get(key(candidate));
  if (!spec) throw new ProposalError("unsupported_function");
  return JSON.stringify({ signature: spec.signature, contract: spec.contract, testInterface: spec.testInterface });
}

function explanation(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    throw new Error("Missing or oversized explanation");
  }
  return value.trim();
}

export function selection(text: string, rows: Candidate[]) {
  const { mutation_id, gap } = JSON.parse(text);
  const candidate = rows.find(row => row.mutation_id === mutation_id);
  if (!candidate) throw new Error("Scout selected an ineligible mutation");
  return { candidate, gap: explanation(gap) };
}

function checkCase(candidate: Candidate, inputs: unknown, expected: unknown): asserts inputs is unknown[] {
  if (!contracts.has(key(candidate))) throw new ProposalError("unsupported_function");
  if (!Array.isArray(inputs)) throw new ProposalError("inputs_not_array");
  const count = candidate.function === "ExecutionPolicy.should_retry" ? 3 : 2;
  if (inputs.length !== count) throw new ProposalError("input_count");
  const [first, second, third] = inputs;
  switch (candidate.function) {
    case "validate_selection":
      if (first !== target) throw new ProposalError("target_path");
      if (!testPaths.includes(second)) throw new ProposalError("test_path");
      if (typeof expected !== "string" || !selections.includes(expected)) throw new ProposalError("selection_expected");
      return;
    case "ExecutionPolicy.should_retry":
      if (!Number.isSafeInteger(first) || first < 0) throw new ProposalError("retry_limit");
      if (!outcomes.includes(second)) throw new ProposalError("outcome_name");
      if (!Number.isSafeInteger(third) || third < 0) throw new ProposalError("retries_used");
      if (typeof expected !== "boolean") throw new ProposalError("retry_expected");
      return;
    case "ExecutionPolicy.execution_timeout":
      if (!Number.isFinite(first) || first <= 0) throw new ProposalError("timeout_limit");
      if (!Number.isFinite(second)) throw new ProposalError("remaining_seconds");
      if (expected !== (second <= 0 ? "TimeoutError" : Math.min(first, second))) {
        throw new ProposalError("timeout_expected");
      }
      return;
    default:
      throw new ProposalError("unsupported_function");
  }
}

export type Proposal = { kind: "insufficient"; reason: string }
  | { kind: "case"; inputs: unknown[]; expected: unknown };

export function proposal(text: string, candidate: Candidate): Proposal {
  if (!contracts.has(key(candidate))) throw new ProposalError("unsupported_function");
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProposalError("not_object");
  const { kind, inputs, expected, reason } = value;
  if (kind === "insufficient") {
    if (!Object.hasOwn(value, "reason")) throw new ProposalError("missing_reason");
    if (Object.keys(value).length !== 2) throw new ProposalError("unexpected_fields");
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new ProposalError("invalid_reason");
    return { kind, reason: reason.trim() };
  }
  if (kind !== "case") throw new ProposalError("invalid_kind");
  if (!Object.hasOwn(value, "inputs")) throw new ProposalError("missing_inputs");
  if (!Object.hasOwn(value, "expected")) throw new ProposalError("missing_expected");
  if (Object.keys(value).length !== 3) throw new ProposalError("unexpected_fields");
  checkCase(candidate, inputs, expected);
  return { kind, inputs, expected };
}

// Categories describe only public fixture choices. The expectation is always the
// Reviewer's decision, never derived from an operator, a previous result or a path.
export function selectionCategory(candidate: Candidate | undefined, review: Proposal | undefined) {
  if (candidate?.function !== "validate_selection" || review?.kind !== "case") return undefined;
  return Object.entries(selectionPaths).find(([, path]) => path === review.inputs[1])?.[0];
}

export function remainingSelections(category: string) {
  return Object.entries(selectionPaths)
    .filter(([name, path]) => name !== category && path !== target)
    .map(([name]) => name);
}

// Only these local templates produce source. Never splice provider prose or accept code.
export function regressionTest(candidate: Candidate, review: Proposal): string {
  if (review.kind !== "case") throw new ProposalError("invalid_kind");
  checkCase(candidate, review.inputs, review.expected);
  const [first, second, third] = review.inputs;
  const expected = review.expected;
  if (candidate.function === "validate_selection") {
    return `from pathlib import Path
from engine.isolation import validate_selection

def test_selection(tmp_path):
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/test_demo.py").touch()
    try:
        validate_selection(tmp_path, Path("demo.py"), Path(${JSON.stringify(second)}))
    except ValueError:
        actual = "ValueError"
    else:
        actual = "accepted"
    assert actual == ${JSON.stringify(expected)}
`;
  }
  if (candidate.function === "ExecutionPolicy.should_retry") {
    return `from engine.policies import ExecutionPolicy
from engine.verification import Outcome

def test_retry():
    policy = ExecutionPolicy(max_retries=${first})
    assert policy.should_retry(Outcome.${second}, retries_used=${third}) == ${expected ? "True" : "False"}
`;
  }
  // Exponential notation keeps integral JS doubles as Python floats, even above 2**53.
  const seconds = (value: unknown) => Number(value).toExponential();
  return `from engine.policies import ExecutionPolicy

def test_budget():
    policy = ExecutionPolicy(timeout_seconds=${seconds(first)})
    try:
        actual = policy.execution_timeout(remaining_seconds=${seconds(second)})
    except TimeoutError:
        actual = "TimeoutError"
    assert actual == ${expected === "TimeoutError" ? '"TimeoutError"' : seconds(expected)}
`;
}

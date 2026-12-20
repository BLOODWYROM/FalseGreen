import { execFileSync } from "node:child_process";

// These descriptions are public API contracts, never extracted from a mutant or model output.
const contracts = new Map([
  ["engine/isolation.py:validate_selection", {
    signature: "validate_selection(root: Path, target: Path, tests: Path) -> None",
    contract: "Accept a project-relative Python module and a distinct Python test file or suite directory. Reject traversal, missing files, symlinks and option injection with ValueError.",
    testInterface: "In a temporary root containing demo.py and tests/test_demo.py, pass Path arguments. inputs: [target, tests] as path strings. expected: 'accepted' or 'ValueError'.",
  }],
  ["engine/policies.py:ExecutionPolicy.should_retry", {
    signature: "ExecutionPolicy.should_retry(outcome: Outcome, *, retries_used: NonNegativeInt) -> bool",
    contract: "Retry only ERROR or TIMEOUT while retries remain. The initial attempt does not count as a retry.",
    testInterface: "Construct ExecutionPolicy(max_retries=n). inputs: [n, outcome name, retries_used]. Counts are nonnegative integers. expected: boolean.",
  }],
  ["engine/policies.py:ExecutionPolicy.execution_timeout", {
    signature: "ExecutionPolicy.execution_timeout(*, remaining_seconds: FiniteFloat) -> float",
    contract: "Cap an attempt by both the configured timeout and remaining budget. Raise TimeoutError when no time remains.",
    testInterface: "Construct ExecutionPolicy(timeout_seconds=t). inputs: [positive t, finite remaining_seconds]. expected: seconds or 'TimeoutError'.",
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

export function candidates(report: string): Candidate[] {
  if (!/^[a-f0-9]{32}$/.test(report)) throw new Error("Expected a Python report ID");
  const output = execFileSync("python", ["-m", "integrations.omega_reports", report], {
    encoding: "utf8", env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  });
  const rows: Candidate[] = JSON.parse(output);
  return rows.filter(row => contracts.has(key(row))).slice(0, 10);
}

function key(candidate: Candidate) {
  return `${candidate.path}:${candidate.function}`;
}

export function brief(candidate: Candidate): string {
  const contract = contracts.get(key(candidate));
  if (!contract) throw new Error("Unknown function");
  return JSON.stringify(contract);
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

function validCase(candidate: Candidate, inputs: unknown[], expected: unknown): boolean {
  const [first, second, third] = inputs;
  switch (candidate.function) {
    case "validate_selection":
      return inputs.length === 2 && inputs.every(v => typeof v === "string" && v.length <= 128)
        && (expected === "accepted" || expected === "ValueError");
    case "ExecutionPolicy.should_retry":
      return inputs.length === 3 && [first, third].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
        && typeof second === "string" && ["ERROR", "TIMEOUT", "PASSED", "ASSERTION_FAILED", "SKIPPED", "OTHER_FAILURE"].includes(second)
        && typeof expected === "boolean";
    case "ExecutionPolicy.execution_timeout":
      return inputs.length === 2 && typeof first === "number" && first > 0 && inputs.every(Number.isFinite)
        && (Number.isFinite(expected) || expected === "TimeoutError");
    default:
      return false;
  }
}

export function proposal(text: string, candidate: Candidate) {
  const { kind, inputs, expected, reason } = JSON.parse(text);
  if (kind === "insufficient") return { kind, reason: explanation(reason) };
  if (kind !== "case" || !Array.isArray(inputs) || !validCase(candidate, inputs, expected)) {
    throw new Error("Invalid regression case");
  }
  return { kind, inputs, expected };
}

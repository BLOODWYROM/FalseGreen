import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { brief, proposal, regressionTest, type Candidate } from "../agents/contracts.ts";
import { ProposalError } from "../agents/diagnostics.ts";
import { projectPython } from "../agents/python.ts";
import type { State } from "../agents/storage.ts";

const transport = resolve("tests/omega.transport.ts");
const cli = resolve("agents/cli.ts");
const marker = "test-only-secret-marker";

function project(t: TestContext, module = "isolation", suite?: string) {
  const root = mkdtempSync(join(tmpdir(), "falsegreen-omega-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ["engine", "integrations", "tests"]) {
    cpSync(folder, join(root, folder), { recursive: true, filter: path => path.endsWith(".py") || path === folder });
  }
  if (suite) writeFileSync(join(root, "tests", `test_${module}.py`), suite);
  const output = execFileSync(projectPython(), ["-m", "engine.runner", "--target", `engine/${module}.py`,
    "--tests", `tests/test_${module}.py`, "--max-mutants", "10", "--budget", "30", "--retries", "0"],
  { cwd: root, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 40_000 });
  const report = /runs\/([a-f0-9]{32})\//.exec(output)?.[1];
  assert.ok(report);
  return { root, report };
}

function invoke(root: string, args: string[], scenario = "normal") {
  const result = spawnSync(process.execPath, ["--import", transport, cli, ...args], {
    cwd: root, encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, SCENARIO: scenario, OMEGA_API_KEY: marker,
      OMEGA_MODEL: scenario.startsWith("groq") ? "qwen/qwen3.8-27b" : "test",
      OMEGA_BASE_URL: scenario.startsWith("groq") ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1" },
  });
  assert.ifError(result.error);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(marker));
  return result;
}

function state(root: string, stdout: string) {
  const id = /run_id=([a-f0-9]{32})/.exec(stdout)?.[1];
  assert.ok(id, stdout);
  const dir = join(root, ".omega", id);
  const path = join(dir, "state.json");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const saved = readFileSync(path, "utf8");
  assert.ok(!saved.includes(marker));
  const value: State = JSON.parse(saved);
  assert.equal(value.runId, id);
  return value;
}

function calls(root: string) {
  return readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("report and repair use the installation venv even with a different cwd and hostile PATH", t => {
  const { root, report } = project(t);
  const venv = join(root, ".venv");
  const bin = join(venv, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(venv, "pyvenv.cfg"), "");
  writeFileSync(join(bin, "python"), "#!/bin/sh\nexit 91\n", { mode: 0o700 });
  // Check the actual environment in both disposable adapters, not the parent shell.
  for (const name of ["omega_reports", "repair"]) {
    const file = join(root, "integrations", `${name}.py`);
    writeFileSync(file, `import os, sys, pydantic
assert sys.prefix != sys.base_prefix
assert os.environ["PATH"] == "/usr/bin:/bin"
assert not {"UNRELATED_MARKER", "VIRTUAL_ENV", "PYTHONPATH"}.intersection(os.environ)
` + readFileSync(file, "utf8"));
  }
  function invokeIsolated(args: string[]) {
    return execFileSync(process.execPath, ["--import", transport, cli, ...args], {
      cwd: root, encoding: "utf8", timeout: 20_000,
      env: { PATH: bin, VIRTUAL_ENV: venv, PYTHONPATH: bin, UNRELATED_MARKER: "fixture",
        OMEGA_MODEL: "fixture", OMEGA_API_KEY: marker, OMEGA_BASE_URL: "https://api.openai.com/v1" },
    });
  }
  const { runId } = state(root, invokeIsolated(["start", report]));
  assert.match(invokeIsolated(["repair", runId]), /verdict=VERIFIED/);
});

test("missing or non-executable project launcher fails closed without a PATH fallback", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "falsegreen-venv-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const helper = join(root, "agents", "python.ts");
  mkdirSync(join(root, "agents"));
  copyFileSync("agents/python.ts", helper);
  const isolated: typeof import("../agents/python.ts") = await import(pathToFileURL(helper).href);
  const launch = () => isolated.runAdapter("integrations.omega_reports", [], 10_000);
  assert.throws(launch, /unavailable/);
  const bin = join(root, ".venv", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, ".venv", "pyvenv.cfg"), "");
  const launcher = join(bin, "python");
  writeFileSync(launcher, "", { mode: 0o600 });
  assert.throws(launch, /unavailable/);
  rmSync(launcher);
  symlinkSync(projectPython(), launcher);
  assert.equal(isolated.projectPython(), launcher); // retain the venv path, not the symlink target
});

test("real survivor: pause, resume in another process and isolate Reviewer", t => {
  const { root, report } = project(t);
  const start = invoke(root, ["start", report, "--pause-after-scout"]);
  assert.equal(start.status, 0, start.stderr);
  const paused = state(root, start.stdout);
  assert.equal(paused.status, "waiting");
  assert.equal(paused.checkpoint?.phase, "after_superstep");
  assert.ok(paused.checkpoint?.completedNodeIds.includes("agent_1_scout"));
  assert.equal(calls(root).length, 1);
  const resume = invoke(root, ["resume", paused.runId]);
  assert.equal(resume.status, 0, resume.stderr);
  const done = state(root, resume.stdout);
  assert.equal(done.runId, paused.runId);
  assert.equal(done.checkpoint?.phase, "finished");
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.calls, { scout: 1, reviewer: 1 });
  assert.deepEqual(done.decisions.reviewer, { kind: "case", inputs: ["demo.py", "tests/test_demo.py"], expected: "accepted" });
  assert.ok(done.activity.every(entry => new Date(entry.utc).toISOString() === entry.utc));
  const [scout, reviewer] = calls(root);
  assert.notEqual(scout.pid, reviewer.pid);
  assert.equal(scout.max_tokens, 512);
  assert.equal(scout.response_format, undefined);
  assert.equal(scout.reasoning_effort, undefined);
  const picked = done.decisions.scout!.candidate;
  assert.equal(picked.function, "validate_selection");
  assert.deepEqual(JSON.parse(scout.messages[1].content), [picked]);
  assert.equal(reviewer.messages.length, 2);
  assert.equal(reviewer.messages[1].content, brief(picked));
  assert.match(reviewer.messages[0].content, /nonempty positional JSON array/);
  assert.match(reviewer.messages[0].content, /exactly one of these two sets of fields/);
  assert.doesNotMatch(reviewer.messages[0].content, /"inputs"\s*:\s*\[\]/);
  const { testInterface } = JSON.parse(reviewer.messages[1].content);
  assert.match(testInterface, /exactly two strings/);
  assert.ok(testInterface.includes('["tests/test_demo.py","tests","demo.py"]'));
  assert.ok(testInterface.includes('["accepted","ValueError"]'));
  assert.doesNotMatch(JSON.stringify(reviewer), /SCOUT_PRIVATE|mutation_id|original_operator|replacement_operator|!=|==/);
  assert.equal(reviewer.tools?.length ?? 0, 0);
  assert.equal(invoke(root, ["resume", done.runId]).status, 0);
  assert.equal(calls(root).length, 2);
  assert.deepEqual(proposal('{"kind":"insufficient","reason":"No documented result"}', picked),
    { kind: "insufficient", reason: "No documented result" });
  assert.throws(() => proposal('{"kind":"case","inputs":[]}', picked));
});

test("SIGKILL during Reviewer replays only the unfinished call", t => {
  const { root, report } = project(t);
  const crashed = invoke(root, ["start", report], "crash");
  assert.equal(crashed.signal, "SIGKILL");
  const interrupted = state(root, crashed.stdout);
  const resumed = invoke(root, ["resume", interrupted.runId]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(state(root, resumed.stdout).calls, { scout: 1, reviewer: 2 });
  assert.equal(calls(root).length, 3);
});

test("real policy report: no candidates, no model calls, reject unsafe or inconsistent reports", t => {
  const { root, report } = project(t, "policies");
  const run = invoke(root, ["start", report]);
  assert.equal(run.status, 0, run.stderr);
  const saved = state(root, run.stdout);
  assert.equal(saved.status, "no-candidate");
  assert.deepEqual(saved.calls, { scout: 0, reviewer: 0 });
  assert.match(invoke(root, ["repair", saved.runId]).stdout, /verdict=NO_CANDIDATE/);
  assert.equal(invoke(root, ["start", `../${report}`]).status, 1);
  assert.equal(invoke(root, ["resume", `../${saved.runId}`]).status, 1);
  const folder = join(root, "runs", report);
  assert.equal(invoke(root, ["resume", saved.runId]).status, 0);
  const summary = join(folder, "summary.json");
  const outside = join(root, "summary.json");
  renameSync(summary, outside);
  symlinkSync(outside, summary);
  assert.equal(invoke(root, ["start", report]).status, 1);
  renameSync(outside, summary);
  writeFileSync(join(folder, "mutations.json"), "[]");
  assert.equal(invoke(root, ["start", report]).status, 1);
  assert.throws(() => calls(root), { code: "ENOENT" });
});

test("unknown Scout choice and provider failure fail closed; budget survives restart", t => {
  const { root, report } = project(t);
  const run = invoke(root, ["start", report], "unknown");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /stage=scout_selection code=invalid_selection agent=scout/);
  const failed = state(root, run.stdout);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.decisions, {});
  const retry = invoke(root, ["resume", failed.runId], "error");
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /stage=provider_transport code=request_failed agent=scout/);
  assert.deepEqual(state(root, retry.stdout).calls, { scout: 2, reviewer: 0 });
  const exhausted = invoke(root, ["resume", failed.runId]);
  assert.equal(exhausted.status, 1);
  assert.match(exhausted.stderr, /stage=workflow code=budget_exhausted/);
  assert.equal(calls(root).length, 2);
});

test("Groq Qwen gets bounded JSON requests and corrupt checkpoints fail privately", t => {
  const { root, report } = project(t);
  const run = invoke(root, ["start", report], "groq");
  assert.equal(run.status, 0, run.stderr);
  const { runId } = state(root, run.stdout);
  const requests = calls(root);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.max_tokens, undefined);
    assert.equal(request.max_completion_tokens, 512);
    assert.equal(request.reasoning_effort, "none");
    assert.equal(request.temperature, 0);
    assert.deepEqual(request.response_format, { type: "json_object" });
  }
  writeFileSync(join(root, ".omega", runId, "state.json"), marker);
  const result = invoke(root, ["resume", runId], "groq");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stage=checkpoint code=read_failed/);
  assert.equal(calls(root).length, 2);
});

test("Groq retries only the precise JSON failure once and charges the affected role before dispatch", t => {
  const { root, report } = project(t);
  for (const role of ["scout", "reviewer"]) {
    const result = invoke(root, ["start", report], `groq-${role}`);
    assert.equal(result.status, 0, result.stderr);
    const app = state(root, result.stdout);
    assert.deepEqual(app.calls, { scout: 1, reviewer: 1, [role]: 2 });
    assert.ok(app.activity.some(item => item.event === `${role}.retry json_validate_failed`));
    const sent = calls(root).slice(-3);
    const retry = sent[role === "scout" ? 1 : 2];
    assert.match(retry.messages[0].content, /Retry:/);
    assert.deepEqual(retry.response_format, { type: "json_object" });
    if (role === "reviewer") assert.doesNotMatch(JSON.stringify(retry), /SCOUT_PRIVATE|mutation_id/);
    assert.doesNotMatch(JSON.stringify([app, sent]), /PRIVATE_INVALID_JSON/);
  }
  const failed = invoke(root, ["start", report], "groq-exhaust");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /json_validate_failed status=400 agent=scout/);
  const app = state(root, failed.stdout);
  assert.deepEqual(app.calls, { scout: 2, reviewer: 0 });
  assert.match(invoke(root, ["resume", app.runId], "groq").stderr, /budget_exhausted/);
  for (const scenario of ["other-provider", "groq-other-status"]) {
    const rejected = invoke(root, ["start", report], scenario);
    assert.equal(rejected.status, 1);
    assert.equal(state(root, rejected.stdout).calls.scout, 1);
    assert.doesNotMatch(rejected.stderr, /PRIVATE_INVALID_JSON/);
  }
  assert.equal(calls(root).length, 10);
});

test("provider and output failures have safe, stage-specific diagnostics", t => {
  const { root, report } = project(t);
  for (const [scenario, expected] of [
    ["http", "stage=provider_http code=rate_limit_exceeded status=429 agent=scout"],
    ["unsafe-code", "stage=provider_http code=unknown status=429 agent=scout"],
    ["malformed", "stage=model_response code=invalid_provider_json agent=scout"],
    ["invalid-json", "stage=model_response code=invalid_json agent=scout"],
    ["length", "stage=model_response code=truncated agent=scout"],
    ["invalid-case", "stage=reviewer_proposal code=invalid_proposal reason=missing_inputs agent=reviewer"],
  ] as const) {
    const run = invoke(root, ["start", report], scenario);
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), `Omega run failed: ${expected}`);
    const saved = state(root, run.stdout);
    assert.ok(saved.activity.some(entry => entry.event.includes(expected.split(" agent=")[0]!)));
    assert.equal(saved.status, "failed");
    if (scenario === "invalid-case") {
      assert.equal(saved.decisions.reviewer, undefined);
      const retry = invoke(root, ["resume", saved.runId]);
      assert.equal(retry.status, 0, retry.stderr);
      const done = state(root, retry.stdout);
      assert.deepEqual(done.calls, { scout: 1, reviewer: 2 });
      assert.deepEqual(done.decisions.scout, saved.decisions.scout);
      assert.equal(done.status, "succeeded");
    }
  }
});

function repairReport(root: string, id: string, name = "repair") {
  const base = join(root, "reports", id, name);
  const json = readFileSync(`${base}.json`, "utf8");
  const markdown = readFileSync(`${base}.md`, "utf8");
  assert.equal(statSync(`${base}.json`).mode & 0o777, 0o600);
  assert.doesNotMatch(json + markdown, /SCOUT_PRIVATE|REVIEWER_PRIVATE|checkpoint|test-only-secret-marker|graphFingerprint/);
  const report = JSON.parse(json);
  assert.equal(report.run_id, id);
  assert.ok(markdown.includes(id) && markdown.includes(report.verdict));
  return report;
}

test("repair verifies the local template, reuses completed work and rejects stale evidence", t => {
  const { root, report } = project(t);
  const start = invoke(root, ["start", report]);
  const app = state(root, start.stdout);
  const { runId } = app;
  const dir = join(root, ".omega", runId);
  const original = readFileSync(join(dir, "state.json"));
  const summary = join(root, "runs", report, "summary.json");
  const evidence = readFileSync(summary, "utf8");
  const first = invoke(root, ["repair", runId]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /verdict=VERIFIED/);
  const result = repairReport(root, runId);
  assert.equal(result.source, "local_template");
  assert.equal(result.target_function, "validate_selection");
  assert.equal(result.candidate_id, app.decisions.scout!.candidate.mutation_id);
  assert.deepEqual(result.matrix.map((row: { outcome: string }) => row.outcome),
    ["PASSED", "PASSED", "PASSED", "ASSERTION_FAILED", "PASSED", "ASSERTION_FAILED"]);
  assert.ok(result.matrix.every((row: { matches: boolean }) => row.matches));
  assert.equal(readFileSync(summary, "utf8"), evidence);
  const path = join(dir, "repair.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const progress = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(progress.verdict, "VERIFIED");
  // Simulate stopping between the durable verification and final publication.
  delete progress.verdict;
  delete progress.times.completed_at;
  writeFileSync(path, JSON.stringify(progress));
  rmSync(join(root, "reports", runId), { recursive: true });
  assert.equal(invoke(root, ["repair", runId]).status, 0);
  const recovered = repairReport(root, runId);
  assert.equal(recovered.timestamps.verified_at, result.timestamps.verified_at);
  assert.deepEqual(recovered.matrix, result.matrix);
  assert.equal(invoke(root, ["repair", runId]).status, 0);
  assert.deepEqual(repairReport(root, runId), recovered);
  assert.deepEqual(readFileSync(join(dir, "state.json")), original);
  assert.equal(calls(root).length, 2);
  const changed = join(root, "tests", "changed.py");
  writeFileSync(changed, "pass\n");
  assert.equal(invoke(root, ["repair", runId]).status, 1);
  assert.match(repairReport(root, runId, "rejection").reason, /progress/);
  rmSync(changed);
  writeFileSync(summary, JSON.stringify({ ...JSON.parse(evidence), duration_seconds: 12345 }));
  assert.equal(invoke(root, ["repair", runId]).status, 1);
  assert.match(repairReport(root, runId, "rejection").reason, /report/);
  assert.deepEqual(repairReport(root, runId), recovered);
});

test("repair distinguishes insufficient proposals, invalid tests and malformed decisions", t => {
  const { root, report } = project(t);
  const insufficient = state(root, invoke(root, ["start", report], "insufficient").stdout);
  assert.match(invoke(root, ["repair", insufficient.runId]).stdout, /verdict=NO_CANDIDATE/);
  const skipped = repairReport(root, insufficient.runId);
  assert.deepEqual(skipped.matrix, []);
  assert.match(skipped.reason, /insufficient/);
  const app = state(root, invoke(root, ["start", report], "wrong-expectation").stdout);
  const { runId } = app;
  assert.match(invoke(root, ["repair", runId]).stdout, /verdict=INVALID_TEST/);
  const failed = repairReport(root, runId);
  assert.match(failed.reason, /original_generated: ASSERTION_FAILED/);
  const path = join(root, ".omega", runId, "state.json");
  const invalid = [
    { ...app, status: "waiting" },
    { ...app, decisions: { ...app.decisions, scout: { ...app.decisions.scout, candidate: {} } } },
    { ...app, decisions: { ...app.decisions, reviewer: {
      kind: "case", inputs: ["demo.py", "../REVIEWER_PRIVATE"], expected: "ValueError",
    } } },
  ];
  for (const value of invalid) {
    writeFileSync(path, JSON.stringify(value));
    const rejected = invoke(root, ["repair", runId]);
    assert.equal(rejected.status, 1);
    const report = repairReport(root, runId, "rejection");
    assert.equal(report.verdict, "REJECTED");
    if (value === invalid[2]) {
      assert.equal(report.reason, "Invalid Reviewer proposal: test_path");
      assert.equal(rejected.stderr.trim(), "stage=reviewer_proposal code=invalid_proposal reason=test_path");
    }
  }
  assert.deepEqual(repairReport(root, runId), failed);
  assert.equal(calls(root).length, 4);
});

test("Reviewer accepts the supported JSON shapes and reports only fixed rejection categories", () => {
  const selection: Candidate = {
    mutation_id: "PRIVATE_ID", path: "engine/isolation.py", function: "validate_selection",
    line: 1, column: 1, original_operator: "PRIVATE_OPERATOR", replacement_operator: "PRIVATE_REPLACEMENT",
  };
  const retry = { ...selection, path: "engine/policies.py", function: "ExecutionPolicy.should_retry" };
  const budget = { ...retry, function: "ExecutionPolicy.execution_timeout" };
  const example = (inputs: unknown, expected: unknown) => ({ kind: "case", inputs, expected });
  for (const [candidate, value] of [
    [selection, example(["demo.py", "tests/test_demo.py"], "accepted")],
    [selection, example(["demo.py", "tests"], "accepted")],
    [selection, example(["demo.py", "demo.py"], "ValueError")],
    [retry, example([0, "TIMEOUT", 0], false)],
    [retry, example([Number.MAX_SAFE_INTEGER, "ERROR", 0], true)],
    [budget, example([2, 0.125], 0.125)],
    [budget, example([1, -0.5], "TimeoutError")],
    [budget, { kind: "insufficient", reason: "Unspecified behavior" }],
  ] as const) {
    assert.deepEqual(proposal(JSON.stringify(value), candidate), value);
    assert.doesNotMatch(brief(candidate), /PRIVATE_|mutation_id|original_operator|replacement_operator/);
  }
  assert.match(brief(retry), /9007199254740991/);
  assert.match(brief(retry), /ASSERTION_FAILED/);
  assert.match(brief(budget), /two finite JSON numbers/);
  for (const [candidate, value, reason] of [
    [selection, null, "not_object"],
    [selection, [], "not_object"],
    [selection, { kind: "PRIVATE_KIND" }, "invalid_kind"],
    [selection, { kind: "case", input: [], expected: "accepted" }, "missing_inputs"],
    [selection, { kind: "case", inputs: [], result: "accepted" }, "missing_expected"],
    [selection, { ...example(["demo.py", "tests"], "accepted"), PRIVATE_KEY: true }, "unexpected_fields"],
    [selection, example({ target: "demo.py", tests: "tests" }, "accepted"), "inputs_not_array"],
    [selection, example([], "accepted"), "input_count"],
    [selection, example(["PRIVATE_PATH", "tests"], "accepted"), "target_path"],
    [selection, example(["demo.py", "../PRIVATE_PATH"], "ValueError"), "test_path"],
    [selection, example(["demo.py", "tests"], { raises: "ValueError" }), "selection_expected"],
    [selection, { kind: "insufficient" }, "missing_reason"],
    [selection, { kind: "insufficient", reason: " " }, "invalid_reason"],
    [selection, { kind: "insufficient", reason: "x".repeat(501) }, "invalid_reason"],
    [retry, example([Number.MAX_SAFE_INTEGER + 1, "TIMEOUT", 1], false), "retry_limit"],
    [retry, example([1, "Outcome.ERROR", 0], true), "outcome_name"],
    [retry, example([1, "ERROR", -1], true), "retries_used"],
    [retry, example([1, "ERROR", 0], "true"), "retry_expected"],
    [budget, example([0, 0], "TimeoutError"), "timeout_limit"],
    [budget, example([1, "0"], "TimeoutError"), "remaining_seconds"],
    [budget, example([1, 0], 0), "timeout_expected"],
    [budget, example([2, 0.5], 2), "timeout_expected"],
    [{ ...budget, function: "PRIVATE_FUNCTION" }, { kind: "insufficient", reason: "why" }, "unsupported_function"],
  ] as const) {
    assert.throws(() => proposal(JSON.stringify(value), candidate), error => {
      assert.ok(error instanceof ProposalError);
      assert.equal(error.message, `stage=reviewer_proposal code=invalid_proposal reason=${reason}`);
      return true;
    });
  }
});

test("alternative is opt-in, cannot repeat a category, and respects the persisted Reviewer budget", t => {
  const { root, report } = project(t);
  const start = (scenario: string) => state(root, invoke(root, ["start", report], scenario).stdout);
  const first = start("directory");
  const alternate = ["repair", first.runId, "--alternative"];
  assert.equal(invoke(root, alternate).status, 1);
  assert.match(invoke(root, ["repair", first.runId]).stdout, /INCONCLUSIVE/);
  assert.equal(invoke(root, alternate, "directory").status, 1);
  assert.match(repairReport(root, first.runId, "rejection-alternative").reason, /Repeated/);
  assert.equal(invoke(root, alternate, "normal").status, 1);
  assert.equal(calls(root).length, 3);
  assert.equal(repairReport(root, first.runId).verdict, "INCONCLUSIVE");

  const rejected = start("same-target");
  assert.match(invoke(root, ["repair", rejected.runId]).stdout, /INCONCLUSIVE/);
  assert.equal(repairReport(root, rejected.runId).selection_category, "same module as target");
  const other = ["repair", rejected.runId, "--alternative"];
  assert.match(invoke(root, other, "directory").stdout, /INCONCLUSIVE/);
  assert.equal(repairReport(root, rejected.runId, "repair-alternative").verdict, "INCONCLUSIVE");
  assert.equal(calls(root).length, 6);

  const failed = start("invalid-case");
  const retry = invoke(root, ["resume", failed.runId], "directory");
  assert.equal(state(root, retry.stdout).calls.reviewer, 2);
  assert.match(invoke(root, ["repair", failed.runId]).stdout, /INCONCLUSIVE/);
  assert.equal(invoke(root, ["repair", failed.runId, "--alternative"]).status, 1);
  assert.match(repairReport(root, failed.runId, "rejection-alternative").reason, /budget/);
  assert.equal(calls(root).length, 9);
});

test("policy templates and case boundaries agree with the Python validator", t => {
  const { root, report } = project(t, "policies", `from engine.policies import ExecutionPolicy

def test_positive():
    assert ExecutionPolicy(timeout_seconds=2).execution_timeout(remaining_seconds=1) == 1
`);
  function adapter(module: string, args: string[], data: object) {
    return JSON.parse(execFileSync(projectPython(), ["-m", `integrations.${module}`, ...args], {
      cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 10_000,
      input: JSON.stringify(data),
    }));
  }
  const rows: Candidate[] = adapter("omega_reports", [report], {});
  const retry = rows.find(row => row.function === "ExecutionPolicy.should_retry")!;
  const budget = rows.find(row => row.function === "ExecutionPolicy.execution_timeout")!;
  const data = (inputs: unknown[], expected: unknown) => JSON.stringify({ kind: "case", inputs, expected });
  for (const [candidate, text] of [
    [retry, data([1, "ERROR", 1], false)], [budget, data([2, 0], "TimeoutError")],
    [budget, data([0.25, 0.5], 0.25)],
  ] as const) {
    const request = { report, mutation_id: candidate.mutation_id };
    const identity = adapter("repair", [], { ...request, action: "prepare" });
    const testText = regressionTest(candidate, proposal(text, candidate));
    assert.equal(adapter("repair", [], { ...request, action: "validate", identity, text: testText }).valid, true);
  }
  for (const [candidate, text] of [
    [retry, data([1, "ERROR", 1.5], false)], [retry, data([1, "ERROR", 1], 0)],
    [budget, data([2, 0], 0)], [budget, data([2, 1], "TimeoutError")],
    [budget, data([2, 1], 2)], [budget, data([true, 1], 1)],
    [{ ...retry, path: "engine/isolation.py" }, data([1, "TIMEOUT", 1], false)],
  ] as const) assert.throws(() => proposal(text, candidate));
});

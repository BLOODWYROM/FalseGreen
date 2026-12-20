import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { brief, proposal } from "../agents/contracts.ts";
import type { State } from "../agents/storage.ts";

const transport = resolve("tests/omega.transport.ts");
const cli = resolve("agents/cli.ts");
const marker = "test-only-secret-marker";

function project(t: TestContext, module = "isolation") {
  const root = mkdtempSync(join(tmpdir(), "falsegreen-omega-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ["engine", "integrations", "tests"]) {
    cpSync(folder, join(root, folder), { recursive: true, filter: path => path.endsWith(".py") || path === folder });
  }
  const output = execFileSync("python", ["-m", "engine.runner", "--target", `engine/${module}.py`,
    "--tests", `tests/test_${module}.py`, "--max-mutants", "10", "--budget", "30", "--retries", "0"],
  { cwd: root, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 40_000 });
  const report = /runs\/([a-f0-9]{32})\//.exec(output)?.[1];
  assert.ok(report);
  return { root, report };
}

function invoke(root: string, args: string[], scenario = "normal") {
  const result = spawnSync(process.execPath, ["--import", transport, cli, ...args], {
    cwd: root, encoding: "utf8", timeout: 20_000,
    env: { PATH: process.env.PATH, SCENARIO: scenario, OMEGA_API_KEY: marker,
      OMEGA_MODEL: scenario === "groq" ? "qwen/qwen3.8-27b" : "test",
      OMEGA_BASE_URL: scenario === "groq" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1" },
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
    assert.deepEqual(request.response_format, { type: "json_object" });
  }
  writeFileSync(join(root, ".omega", runId, "state.json"), marker);
  const result = invoke(root, ["resume", runId], "groq");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stage=checkpoint code=read_failed/);
  assert.equal(calls(root).length, 2);
});

test("provider and output failures have safe, stage-specific diagnostics", t => {
  const { root, report } = project(t);
  for (const [scenario, expected] of [
    ["http", "stage=provider_http code=rate_limit_exceeded status=429 agent=scout"],
    ["unsafe-code", "stage=provider_http code=unknown status=429 agent=scout"],
    ["malformed", "stage=model_response code=invalid_provider_json agent=scout"],
    ["invalid-json", "stage=model_response code=invalid_json agent=scout"],
    ["length", "stage=model_response code=truncated agent=scout"],
    ["invalid-case", "stage=reviewer_proposal code=invalid_proposal agent=reviewer"],
  ] as const) {
    const run = invoke(root, ["start", report], scenario);
    assert.equal(run.status, 1);
    assert.equal(run.stderr.trim(), `Omega run failed: ${expected}`);
    const saved = state(root, run.stdout);
    assert.ok(saved.activity.some(entry => entry.event.includes(expected.split(" agent=")[0]!)));
    assert.equal(saved.status, "failed");
  }
});

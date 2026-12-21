import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { projectPython } from "../agents/python.ts";
import { finalVerdict, matrix, nondiscriminating, type Verification } from "../agents/repairReport.ts";

function fixture(t: TestContext, proposal = "normal") {
  const root = mkdtempSync(join(tmpdir(), "falsegreen-author-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["engine", "integrations"]) {
    cpSync(dir, join(root, dir), { recursive: true, filter: path => path === dir || path.endsWith(".py") });
  }
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "test_demo.py"), `from pathlib import Path
from engine.isolation import validate_selection

def test_directory(tmp_path):
    (tmp_path / "demo.py").touch()
    (tmp_path / "tests").mkdir()
    validate_selection(tmp_path, Path("demo.py"), Path("tests"))
`);
  const env = { PATH: process.env.PATH };
  const output = execFileSync(projectPython(), ["-m", "engine.runner", "--target", "engine/isolation.py",
    "--tests", "tests/test_demo.py", "--retries", "0"], {
    cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 30_000,
  });
  const report = /runs\/([a-f0-9]{32})\//.exec(output)?.[1];
  assert.ok(report);
  const start = execFileSync(process.execPath, ["--import", resolve("tests/omega.transport.ts"),
    resolve("agents/cli.ts"), "start", report], { cwd: root, encoding: "utf8", timeout: 20_000,
    env: { ...env, SCENARIO: proposal, OMEGA_MODEL: "fixture", OMEGA_API_KEY: "fixture-only", OMEGA_BASE_URL: "https://api.openai.com/v1" } });
  const id = /run_id=([a-f0-9]{32})/.exec(start)?.[1] ?? "";
  assert.ok(id);
  const dir = join(root, ".omega", id);
  const state = join(dir, "state.json");
  const progress = join(dir, "repair-scripted.json");
  const original = readFileSync(state, "utf8");
  function run(scenario: string, expectedStatus: number, alternative?: string) {
    const result = spawnSync(process.execPath, ["--import", resolve("tests/omega.transport.ts"),
      resolve("tests/author.harness.ts"), id, scenario, ...(alternative ? ["alternative"] : [])], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { ...env, SCENARIO: alternative ?? "normal", OMEGA_MODEL: "fixture",
        OMEGA_BASE_URL: "https://api.openai.com/v1", OMEGA_API_KEY: "fixture-only", UNRELATED_MARKER: "not-for-child" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, result.stderr + result.stdout);
    const name = (expectedStatus ? "rejection-scripted" : "repair-scripted") + (alternative ? "-alternative" : "");
    const base = join(root, "reports", id, name);
    const json = readFileSync(`${base}.json`, "utf8");
    const markdown = readFileSync(`${base}.md`, "utf8");
    assert.doesNotMatch(json + markdown + result.stderr + result.stdout,
      /WORKER_PRIVATE|SCOUT_PRIVATE|checkpoint|fixture-only|def test_regression/);
    const data = JSON.parse(json);
    assert.equal(data.author, "scripted");
    assert.ok(markdown.includes(data.verdict));
    return data;
  }
  return { root, dir, id, state, original, progress, run };
}

test("scripted author: recover a partially recorded matrix without regenerating or rerunning", t => {
  const { root, dir, id, state, original, progress, run } = fixture(t);
  const blocked = join(dir, "repair-scripted-1-mutated_existing.json");
  writeFileSync(blocked, "{}", { mode: 0o600 });
  const interrupted = run("valid", 1);
  assert.equal(interrupted.generation_status, "validated");
  const first = join(dir, "repair-scripted-1-original_existing.json");
  const before = readFileSync(first, "utf8");
  rmSync(blocked);
  const done = run("failure", 0); // Invoking the author again would fail.
  assert.equal(done.verdict, "VERIFIED");
  assert.equal(done.generation_attempts, 1);
  assert.equal(done.matrix.length, 18);
  assert.equal(done.source, "scripted_worker");
  assert.match(done.test_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(first, "utf8"), before);
  assert.equal(done.matrix[0].started_at, JSON.parse(before).times.started_at);
  for (const row of done.matrix) {
    assert.ok(row.matches && Date.parse(row.finished_at) >= Date.parse(row.started_at));
    if (!row.run.endsWith("_existing")) assert.equal(row.assertion_id, "14");
  }
  assert.deepEqual(run("failure", 0), done);
  assert.equal(readFileSync(state, "utf8"), original);
  const saved = JSON.parse(readFileSync(progress, "utf8"));
  const success: Verification = saved.repetitions[0];
  checkRepeatedEvidence(saved.repetitions);
  assert.equal(finalVerdict([success], "tirion"), "INCONCLUSIVE");
  assert.equal(finalVerdict([success, success, { ...success, verification: "INCONCLUSIVE" }], "tirion"), "INCONCLUSIVE");
  assert.throws(() => matrix({ ...success, mutated_generated: { ...success.mutated_generated, outcome: "TIMEOUT" } }, true));
  copyFileSync(progress, join(dir, "repair.json"));
  const wrongMode = spawnSync(process.execPath, [resolve("agents/cli.ts"), "repair", id], {
    cwd: root, env: { PATH: process.env.PATH }, timeout: 15_000,
  });
  assert.equal(wrongMode.status, 1);
  rmSync(first);
  assert.match(run("failure", 1).reason, /evidence unavailable/);
  assert.throws(() => readFileSync(first), { code: "ENOENT" });
  writeFileSync(join(root, "tests", "changed.py"), "pass\n");
  assert.match(run("failure", 1).reason, /progress/);
});

// Start with actual receipts, then invalidate just one cell at a time. The
// aggregate decision must not rely on three cached verdict labels alone.
function checkRepeatedEvidence(results: Verification[]) {
  assert.equal(finalVerdict(results, "scripted"), "VERIFIED");
  const runs = ["original_existing", "mutated_existing", "original_generated",
    "mutated_generated", "original_augmented", "mutated_augmented"] as const;
  for (const index of results.keys()) {
    for (const run of runs) {
      const changed = structuredClone(results);
      const row = changed[index]![run];
      for (const outcome of ["ERROR", "TIMEOUT", row.outcome === "PASSED" ? "ASSERTION_FAILED" : "PASSED"]) {
        row.outcome = outcome;
        assert.notEqual(finalVerdict(changed, "scripted"), "VERIFIED", `${index + 1}: ${run} ${outcome}`);
      }
    }
    const drift = structuredClone(results);
    for (const run of runs) {
      const row = drift[index]![run];
      if (row.intended_assertion) row.assertion_id = String(Number(row.assertion_id) + 1);
    }
    assert.notEqual(finalVerdict(drift, "scripted"), "VERIFIED");
    const incomplete = structuredClone(results);
    incomplete[index]!.mutated_augmented.intended_assertion = false;
    assert.notEqual(finalVerdict(incomplete, "scripted"), "VERIFIED");
    const missing = structuredClone(results);
    delete missing[index]!.original_generated.assertion_id;
    assert.notEqual(finalVerdict(missing, "scripted"), "VERIFIED");
    const mismatch = structuredClone(results);
    mismatch[index]!.original_existing.suite_matched = false;
    assert.notEqual(finalVerdict(mismatch, "scripted"), "VERIFIED");
  }
}

test("one revision corrects malformed output without using a template", t => {
  const { run } = fixture(t);
  const data = run("revision", 0);
  assert.equal(data.verdict, "VERIFIED");
  assert.equal(data.generation_attempts, 2);
});

for (const [scenario, reason, attempts] of [
  ["invalid", /two attempts/, 2], ["wrong-case", /two attempts/, 2],
  ["failure", /authorization/, 1], ["timeout", /timed out/, 1],
  ["oversize", /output limit/, 1], ["files", /workspace changes/, 1],
] as const) {
  test(`reject scripted worker ${scenario} without executing its output`, t => {
    const { run, state, original } = fixture(t);
    const data = run(scenario, 1);
    assert.match(data.reason, reason);
    assert.equal(data.generation_attempts, attempts);
    assert.equal(data.verdict, "REJECTED");
    assert.deepEqual(data.matrix, []);
    if (attempts === 2) assert.equal(run("valid", 1).generation_attempts, 2);
    assert.equal(readFileSync(state, "utf8"), original);
  });
}

test("reject an unsupported stored proposal before launching a worker", t => {
  const { run, state, original } = fixture(t);
  const app = JSON.parse(original);
  app.decisions.reviewer.inputs = ["demo.py", "../outside.py"];
  writeFileSync(state, JSON.stringify(app));
  const invalid = run("failure", 1);
  assert.match(invalid.reason, /Reviewer/);
  assert.equal(invalid.generation_attempts, 0);
});

test("a valid directory case stays inconclusive; independent file case has its own receipts", t => {
  const { root, run, id, progress, original, state, dir } = fixture(t, "directory");
  const primary = run("directory", 0);
  assert.equal(primary.verdict, "INCONCLUSIVE");
  assert.equal(primary.selection_category, "Python test suite directory");
  assert.match(primary.reason, /passed on both versions/);
  assert.equal(primary.matrix.length, 18);
  assert.ok(primary.matrix.every((row: { outcome: string }) => row.outcome === "PASSED"));
  const saved = readFileSync(progress, "utf8");
  const results: Verification[] = JSON.parse(saved).repetitions;
  assert.ok(nondiscriminating(results, "scripted"));
  assert.ok(!nondiscriminating(results.slice(1), "scripted"));
  for (const change of [
    { outcome: "ERROR" }, { outcome: "TIMEOUT" }, { collection_error: true }, { suite_matched: false },
    { intended_assertion: false }, { assertion_id: "99" }, { target_imported: false },
  ]) {
    const changed = structuredClone(results);
    Object.assign(changed[1]!.mutated_generated, change);
    assert.equal(nondiscriminating(changed, "scripted"), false);
  }
  const primaryPath = join(root, "reports", id, "repair-scripted.json");
  const evidence = readFileSync(primaryPath, "utf8");
  const secondary = run("valid", 0, "normal");
  assert.equal(secondary.proposal, "alternative");
  assert.equal(secondary.selection_category, "individual Python test file");
  assert.equal(secondary.verdict, "VERIFIED");
  assert.equal(secondary.generation_attempts, 1);
  assert.equal(secondary.matrix.length, 18);
  assert.notEqual(secondary.test_fingerprint, primary.test_fingerprint);
  assert.deepEqual(run("failure", 0, "error"), secondary);
  assert.equal(readFileSync(progress, "utf8"), saved);
  assert.equal(readFileSync(state, "utf8"), original);
  assert.equal(readFileSync(primaryPath, "utf8"), evidence);
  const calls = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  const request = JSON.parse(calls[2]!);
  assert.equal(request.messages.length, 2);
  assert.deepEqual(JSON.parse(request.messages[1].content).categories, ["individual Python test file"]);
  assert.doesNotMatch(calls[2]!, /SCOUT_PRIVATE|INCONCLUSIVE|VERIFIED|SURVIVED|mutation|original_operator|assertion_id/);
  rmSync(join(dir, "repair-scripted-2-original_existing.json"));
  assert.match(run("failure", 1, "error").reason, /progress/);
});

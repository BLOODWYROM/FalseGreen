import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Job } from "../agents/nightshiftStorage.ts";
import { projectPython } from "../agents/python.ts";
import { metadataFor, receiptFor } from "../dashboard/details.ts";

const reportId = "1".repeat(32);
const applicationId = "2".repeat(32);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const path = "engine/isolation.py";

function fixture(t: TestContext, candidate = "a".repeat(20)): Job {
  const old = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "falsegreen-details-"));
  t.after(() => { process.chdir(old); rmSync(root, { force: true, recursive: true }); });
  process.chdir(root);
  for (const dir of ["engine", `runs/${reportId}`, `reports/${applicationId}`]) mkdirSync(dir, { recursive: true });
  const summary = { candidate, timeouts: 0, errors: 0, failure: null, checks: 18 };
  return {
    id: "3".repeat(64), round: 1, target: "isolation", snapshot: "4".repeat(64), scheduledAt: new Date(0).toISOString(),
    reportId, applicationId, stage: "done", candidates: [candidate], offered: [candidate], changes: [],
    primary: { ...summary, reference: `reports/${applicationId}/repair-scripted.json`, verdict: "INCONCLUSIVE", canRetry: true },
    alternative: { ...summary, reference: `reports/${applicationId}/repair-scripted-alternative.json`, verdict: "VERIFIED", canRetry: false },
  };
}

for (const safe of [true, false]) test(`metadata binds exact source and report; safe expression: ${safe}`, t => {
  const comparison = safe ? 'tests.suffix != ".py"' : 'tests.suffix != "PRIVATE_VALUE"';
  const source = `def validate_selection(tests):\n    return ${comparison}\n`;
  const column = source.split("\n")[1]!.indexOf("!=") + 1;
  const id = hash(`${hash(`${path}\0${source}`)}:2:${column}`).slice(0, 20);
  const job = fixture(t, id);
  writeFileSync(path, source);
  const counts = { detected: 0, survived: 1, inconclusive: 0 };
  const trials = [{ id, classification: "SURVIVED", outcome: "PASSED" }];
  job.audit = { status: "COMPLETED", baseline: "PASSED", digest: "", trials, ...counts };
  const summary = { run_id: reportId, target: path, tests: "tests/test_isolation.py", ...counts, status: "COMPLETED",
    discovered: 1, executed: 1, baseline_status: "PASSED", baseline_attempts: [{ outcome: "PASSED" }] };
  const row = { path, function: "validate_selection", line: 2, column, mutation_id: id, original_operator: "!=",
    replacement_operator: "==", classification: "SURVIVED", attempts: [{ outcome: "PASSED" }], original_expression: "PRIVATE_VALUE" };
  function save() {
    writeFileSync(`runs/${reportId}/summary.json`, JSON.stringify(summary));
    writeFileSync(`runs/${reportId}/mutations.json`, JSON.stringify([row]));
    job.audit!.digest = hash(execFileSync(projectPython(), ["-I", "-B", "-S", "-c",
      "import json,sys; sys.stdout.write(json.dumps(json.load(sys.stdin),sort_keys=True))"],
    { encoding: "utf8", input: JSON.stringify([summary, [row]]) }));
  }
  save();
  assert.deepEqual(metadataFor(job).get(id), { path, function: "validate_selection", line: 2, column, expression: safe,
    original: safe ? comparison : "!=", replacement: safe ? 'tests.suffix == ".py"' : "==" });
  if (!safe) return;
  writeFileSync(path, source + "\n");
  assert.equal(metadataFor(job).size, 0);
  writeFileSync(path, source);
  job.audit.digest = "0".repeat(64);
  assert.equal(metadataFor(job).size, 0);
  for (const tamper of [{ column: 1 }, { path: "engine/other.py" }, { original_operator: "==" }, { classification: "DETECTED" }]) {
    const prior = { ...row };
    Object.assign(row, tamper);
    save();
    assert.equal(metadataFor(job).size, 0);
    Object.assign(row, prior);
  }
});

function report(job: Job, proposal: "primary" | "alternative") {
  const { candidate, verdict } = job[proposal]!;
  const runs = ["original_existing", "mutated_existing", "original_generated", "mutated_generated", "original_augmented", "mutated_augmented"];
  const matrix = [1, 2, 3].flatMap(repetition => runs.map(run => {
    const intended = !run.endsWith("_existing");
    const expected = intended && run.startsWith("mutated") ? "ASSERTION_FAILED" : "PASSED";
    const outcome = proposal === "primary" ? "PASSED" : expected;
    return { repetition, run, expected, outcome, matches: outcome === expected, intended_assertion: intended,
      assertion_id: intended ? "12" : undefined, target_imported: true, collection_error: false, suite_matched: true,
      started_at: "2026-01-01T00:00:00+00:00", finished_at: "2026-01-01T00:00:01+00:00", duration_seconds: 0.5 };
  }));
  return { run_id: applicationId, candidate_id: candidate, verdict, proposal, author: "scripted", test_fingerprint: "f".repeat(64),
    selection_category: proposal === "primary" ? "Python test suite directory" : "individual Python test file",
    target_function: "validate_selection", generation_status: "validated", generation_attempts: 1, source: "scripted_worker",
    baseline: "SURVIVED", reason: "PRIVATE_VALUE", matrix };
}

test("preserves the non-discriminating primary and independently verified alternative", t => {
  const job = fixture(t);
  for (const proposal of ["primary", "alternative"] as const) {
    writeFileSync(job[proposal]!.reference, JSON.stringify(report(job, proposal)));
    const receipt = receiptFor(job, proposal)!;
    assert.equal(receipt.nondiscriminating, proposal === "primary");
    assert.equal(receipt.matrix?.length, 18);
    assert.equal(receipt.matrix?.filter(row => row.matches).length, proposal === "primary" ? 12 : 18);
    assert.equal(receipt.matrix?.filter(row => row.intended).length, 12);
    assert.equal(receipt.matrix?.[0]?.durationMs, 500);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_VALUE/);
  }
});

test("missing, cross-linked and contradictory receipts never supply synthetic check evidence", t => {
  const job = fixture(t);
  assert.equal(receiptFor(job, "primary")?.nondiscriminating, false);
  const original = report(job, "alternative");
  const summary = job.alternative!;
  const fallback = { verdict: "VERIFIED", checks: 18, reference: summary.reference, matrix: null, nondiscriminating: false };
  assert.deepEqual(receiptFor(job, "alternative"), fallback);
  for (const patch of [{ run_id: reportId }, { candidate_id: "b".repeat(20) }, { author: "tirion" }, { proposal: "primary" },
    { verdict: "INCONCLUSIVE" }, { target_function: "unknown" }, { selection_category: "unknown" },
    { baseline: "DETECTED" }, { matrix: original.matrix.slice(1) },
    ...[{ started_at: "2025-02-29T00:00:00+00:00" }, { finished_at: "2026-02-30T00:00:00+00:00" },
      { assertion_id: "11" }, { intended_assertion: false }, { repetition: 1 }, { run: "original_generated" },
      { expected: "PASSED" }, { outcome: "PASSED" }, { target_imported: false }, { matches: false }]
      .map(change => ({ matrix: original.matrix.map((row, i) => i === 15 ? { ...row, ...change } : row) }))]) {
    writeFileSync(summary.reference, JSON.stringify({ ...original, ...patch }));
    assert.deepEqual(receiptFor(job, "alternative"), fallback);
  }
  summary.reference = job.primary!.reference;
  assert.throws(() => receiptFor(job, "alternative"));
});

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { qualityReport, type Workflow } from "../agents/qualityReport.ts";
import { loadSupplements, qualityFor } from "../dashboard/quality.ts";
import { inspectQuality, type GitState, type Quality } from "../integrations/sonarCloud.ts";
import { emptyMeasures, project } from "../integrations/sonarPayload.ts";

const unexpected = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected live request"); });
after(() => {
  unexpected.mock.restore();
  assert.equal(unexpected.mock.callCount(), 0);
});

const revision = "a".repeat(40);
const other = "b".repeat(40);
const completedAt = "2026-01-02T12:30:00.000Z";
const later = "2026-01-02T14:00:00.000Z";
const workflow: Workflow = {
  shiftId: "e".repeat(32), completedAt, revision, cleanStart: true, complete: true,
  failures: 0, unresolved: 0, verifiedGaps: 0, inconclusiveMutations: 0, outstandingVerifications: 0,
};
const git = { revision, dirty: false };
const analysis = { key: "analysis-1", date: "2026-01-02T12:00:00+0000", revision };
const latest = { analyses: [analysis] };
const ok = { projectStatus: { status: "OK", conditions: [] } };
const metrics = { component: { key: project.key, measures: [{ metric: "bugs", value: "0" }] } };
const sequence = [latest, ok, metrics, latest];

async function observed(bodies: unknown[] = sequence, before: GitState = git, after = before) {
  let calls = 0;
  let reads = 0;
  const q = await inspectQuality({ request: async () => {
    const body = bodies[calls++];
    return body instanceof Response ? body : Response.json(body);
  } }, () => reads++ ? after : before);
  return { ...q, retrievedAt: completedAt };
}

test("M6 observations preserve all six statuses, three readiness states, partial reads and missing coverage", async () => {
  const failed = { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_bugs",
    comparator: "GT", errorThreshold: "0", actualValue: "2" }] } };
  const missing = { analyses: [{ ...analysis, revision: null }] };
  const cases: [Quality, string, string][] = [
    [await observed(), "PASSED", "READY"],
    [await observed(sequence, { revision, dirty: true }), "PASSED", "NEEDS_REVIEW"],
    [await observed([latest, failed, metrics, latest]), "FAILED", "BLOCKED"],
    [await observed([{ analyses: [] }]), "PENDING", "NEEDS_REVIEW"],
    [await observed(sequence, { ...git, revision: other }), "STALE", "NEEDS_REVIEW"],
    [await observed([latest, failed, new Response(null, { status: 403 })]), "UNAVAILABLE", "BLOCKED"],
    [await observed([latest, {}]), "UNKNOWN", "NEEDS_REVIEW"],
    [await observed([missing, ok, metrics, missing]), "UNKNOWN", "NEEDS_REVIEW"],
    [await observed(sequence, { revision: null, dirty: null }), "UNKNOWN", "NEEDS_REVIEW"],
    [await observed([latest, { projectStatus: { status: "NONE", conditions: [] } }, metrics, latest]), "UNKNOWN", "NEEDS_REVIEW"],
    [await observed([latest, ok, metrics, missing]), "UNKNOWN", "NEEDS_REVIEW"],
    [await observed(sequence, git, { ...git, revision: other }), "UNKNOWN", "NEEDS_REVIEW"],
  ];
  for (const [q, status, readiness] of cases) {
    const completion = qualityReport(q, "shift-completion", workflow);
    const supplement = qualityReport(q, "post-run", workflow);
    const result = qualityFor(workflow, completion, [supplement]);
    assert.deepEqual(result, { completion, supplement });
    assert.equal(result.completion?.quality.status, status);
    assert.equal(result.supplement?.readiness, readiness);
    assert.equal(result.supplement?.quality.metrics.coverage, null);
  }
  assert.equal(cases[0]![0].metrics.bugs, 0);
});

test("invalid or contradictory normalized evidence, forged decisions and free text are not forwarded", async () => {
  const q = await observed();
  const report = qualityReport(q, "shift-completion", workflow);
  for (const bad of [null, {}, { ...report, schemaVersion: "2" }, { ...report, note: "private" },
    { ...report, readiness: "BLOCKED" }, { ...report, actions: ["private"] }, { ...report, scope: "post-run" },
    { ...report, workflow: null }, { ...report, quality: { ...q, metrics: { ...q.metrics, extra: "private" } } },
    { ...report, quality: { ...q, project: { ...project, url: "https://example.org/" } } }]) {
    assert.equal(qualityFor(workflow, bad, []).completion, null);
  }
  const condition = { metric: "new_bugs", actual: 2, comparator: "GT", threshold: 0 };
  const empty = { metrics: emptyMeasures(), availableMetrics: [] };
  const badStates: Partial<Quality>[] = [
    { retrievedAt: later }, { retrievedAt: "2026-02-30T12:30:00.000Z" },
    { analysis: { ...q.analysis!, timestamp: later } }, { analysis: { ...q.analysis!, id: "<script>" } },
    { git: { ...git, dirty: null } }, { revisionMatch: null }, { revisionMatch: false },
    { availableMetrics: ["coverage"] }, { metrics: { ...q.metrics, bugs: 2 ** 53 } },
    { gate: { status: "OK", failedConditions: [condition] } },
    { status: "FAILED", gate: { status: "ERROR", failedConditions: [{ ...condition, metric: "private text" }] } },
    { status: "FAILED" }, { status: "STALE" }, { status: "PENDING", problem: "NO_ANALYSIS", ...empty },
    { status: "UNAVAILABLE", problem: "NETWORK" }, { status: "UNAVAILABLE", problem: "private", ...empty },
    { status: "UNKNOWN", problem: "INVALID_RESPONSE" }, { status: "UNKNOWN", problem: "NO_HEAD" },
    { status: "UNKNOWN", problem: "ANALYSIS_CHANGED", ...empty }, { status: "UNKNOWN", problem: "UNDECIDED_GATE" },
    { status: "UNKNOWN", problem: "HEAD_CHANGED", analysis: null, revisionMatch: null },
    { status: "UNKNOWN", problem: "HEAD_CHANGED", gate: null }, { problem: "private" },
  ];
  for (const change of badStates) {
    const forged = qualityReport({ ...q, ...change }, "shift-completion", workflow);
    assert.equal(qualityFor(workflow, forged, []).completion, null, JSON.stringify(change));
  }
});

test("match the entire reconciled workflow; a historical null revision is not a wildcard", async () => {
  const q = await observed();
  const legacy = { ...workflow, revision: null, cleanStart: null };
  const historical = qualityReport(q, "post-run", legacy);
  assert.equal(qualityFor(legacy, null, [historical]).supplement?.readiness, "NEEDS_REVIEW");
  for (const change of [legacy, { revision: other }, { cleanStart: false }, { completedAt: later },
    { shiftId: "c".repeat(32) }, { complete: false }, { failures: 1 }, { verifiedGaps: 1 }, { unresolved: 1 },
    { outstandingVerifications: 1 }, { inconclusiveMutations: 1 }]) {
    const different = { ...workflow, ...change };
    const completion = qualityReport(q, "shift-completion", different);
    const supplement = qualityReport({ ...q, retrievedAt: later }, "post-run", different);
    assert.deepEqual(qualityFor(workflow, completion, [supplement]), { completion: null, supplement: null });
  }
  const otherCheckout = await observed(sequence, { revision: other, dirty: false });
  const differentHead = qualityReport(otherCheckout, "post-run", workflow);
  assert.equal(qualityFor(workflow, null, [differentHead]).supplement?.readiness, "NEEDS_REVIEW");
});

const root = "quality-reports";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function workspace(t: TestContext) {
  const previous = process.cwd();
  const temp = mkdtempSync(join(tmpdir(), "falsegreen-dashboard-quality-"));
  t.after(() => {
    process.chdir(previous);
    rmSync(temp, { recursive: true, force: true });
  });
  process.chdir(temp);
}

function save(id: string, value: unknown) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "quality.json");
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return file;
}

test("select newest valid matching post-run observation, independent of UUID order and completion", async t => {
  workspace(t);
  assert.deepEqual(loadSupplements(), []);
  const q = await observed();
  const completion = qualityReport(q, "shift-completion", workflow);
  const earlier = qualityReport(q, "post-run", workflow);
  const newest = qualityReport({ ...q, retrievedAt: later, git: { ...git, dirty: true } }, "post-run", workflow);
  const laterStill = { ...q, retrievedAt: "2026-01-02T15:00:00.000Z" };
  save(uuid(1), newest);
  save(uuid(2), earlier);
  save(uuid(3), qualityReport(laterStill, "post-run", { ...workflow, failures: 1 }));
  save(uuid(4), { ...earlier, quality: laterStill, actions: ["untrusted"] });
  save(uuid(5), qualityReport({ ...q, retrievedAt: q.analysis!.timestamp }, "post-run", workflow));
  save(uuid(6), completion);
  save(uuid(7), qualityReport(q, "standalone", null));
  save(uuid(8), "{");
  save(uuid(9), JSON.stringify(earlier) + " ".repeat(128 * 1024));
  save("not-a-uuid", earlier);
  const reports = loadSupplements();
  assert.equal(reports.length, 3);
  assert.deepEqual(qualityFor(workflow, completion, reports), { completion, supplement: newest });
  assert.deepEqual(qualityFor(workflow, undefined, reports.reverse()), { completion: null, supplement: newest });
});

test("ignore symlinked roots, report directories and files, and non-private reports", async t => {
  workspace(t);
  const report = qualityReport(await observed(), "post-run", workflow);
  const file = save(uuid(1), report);
  symlinkSync(uuid(1), join(root, uuid(2)));
  mkdirSync(join(root, uuid(3)), { mode: 0o700 });
  symlinkSync(join("..", uuid(1), "quality.json"), join(root, uuid(3), "quality.json"));
  assert.deepEqual(loadSupplements(), [report]);
  chmodSync(file, 0o644);
  assert.deepEqual(loadSupplements(), []);
  chmodSync(file, 0o600);
  chmodSync(join(root, uuid(1)), 0o755);
  assert.deepEqual(loadSupplements(), []);
  chmodSync(join(root, uuid(1)), 0o700);
  mkdirSync("nested", { mode: 0o700 });
  symlinkSync(join("..", root), join("nested", root));
  process.chdir("nested");
  assert.deepEqual(loadSupplements(), []);
});

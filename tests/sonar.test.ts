import assert from "node:assert/strict";
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { morning, summary } from "../agents/nightshiftReport.ts";
import { jobId, shiftDirectory, type Shift, type Target } from "../agents/nightshiftStorage.ts";
import { qualityReport, renderQuality, workflowEvidence } from "../agents/qualityReport.ts";
import { exitCodes, parseOptions, publishQuality, readWorkflow } from "../agents/sonar.ts";
import { inspectQuality, type GitState, type Transport } from "../integrations/sonarCloud.ts";
import { metricKeys, project } from "../integrations/sonarPayload.ts";

const unexpected = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected live HTTP"); });
after(() => {
  unexpected.mock.restore();
  assert.equal(unexpected.mock.callCount(), 0);
});

const revision = "a".repeat(40);
const id = "f".repeat(32);
const date = "2026-01-02T03:04:05+0000";
const clean = (): GitState => ({ revision, dirty: false });
const analysis = { key: "example-id", date, revision };
const latest = { analyses: [analysis] };
const ok = { projectStatus: { status: "OK", conditions: [] } };
const failure = { status: "ERROR", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "2" };
const failed = { projectStatus: { status: "ERROR", conditions: [failure] } };
const metrics = { component: { key: project.key, measures: [
  { metric: "bugs", value: "0" }, { metric: "reliability_rating", value: "2.0" },
] } };
const sequence = [latest, ok, metrics, latest];

function fixture(bodies: unknown[] = sequence, git = clean, token = "") {
  const calls: { url: URL; init: RequestInit }[] = [];
  const request: Transport = async (url, init) => {
    const body = bodies[calls.length];
    calls.push({ url, init });
    return body instanceof Response ? body : Response.json(body);
  };
  return { calls, result: inspectQuality({ request, token }, git) };
}

test("GET main, pin gate to the analysis ID, read measures and recheck main anonymously", async () => {
  const f = fixture();
  const q = await f.result;
  assert.equal(q.status, "PASSED");
  assert.equal(q.revisionMatch, true);
  assert.equal(q.analysis?.timestamp, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(f.calls.map(c => c.url.pathname), ["/api/project_analyses/search", "/api/qualitygates/project_status",
    "/api/measures/component", "/api/project_analyses/search"]);
  for (const { url, init } of f.calls) {
    assert.equal(url.origin, "https://sonarcloud.io");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    assert.ok(init.signal);
  }
  const params = f.calls.map(c => Object.fromEntries(c.url.searchParams));
  assert.deepEqual(params[0], { project: project.key, branch: "main", p: "1", ps: "1" });
  assert.deepEqual(params[1], { analysisId: analysis.key });
  assert.deepEqual(params[2], { component: project.key, branch: "main", metricKeys: metricKeys.join(",") });
  assert.deepEqual(params[3], params[0]);
});

test("missing coverage and optional measures are not zero; present coverage is retained", async () => {
  const q = await fixture().result;
  assert.deepEqual(q.availableMetrics, ["bugs", "reliability_rating"]);
  assert.equal(q.metrics.bugs, 0);
  assert.equal(q.metrics.code_smells, null);
  assert.equal(q.metrics.coverage, null);
  const md = renderQuality(qualityReport(q, "standalone", null));
  assert.match(md, /Coverage \(%\): unavailable/);
  assert.match(md, /Reliability rating: B/);
  const covered = { component: { key: project.key, measures: [{ metric: "coverage", value: "93.1" }] } };
  assert.equal((await fixture([latest, ok, covered, latest]).result).metrics.coverage, 93.1);
});

test("failed conditions retain public numeric evidence and block release", async () => {
  const q = await fixture([latest, failed, metrics, latest]).result;
  assert.equal(q.status, "FAILED");
  assert.deepEqual(q.gate?.failedConditions, [{ metric: "new_bugs", comparator: "GT", threshold: 0, actual: 2 }]);
  const report = qualityReport(q, "standalone", null);
  assert.equal(report.readiness, "BLOCKED");
  assert.match(renderQuality(report), /new_bugs: 2 GT 0/);
});

test("empty main history is pending; missing HEAD or analyzed revision is unknown", async () => {
  const pending = fixture([{ analyses: [] }]);
  assert.equal((await pending.result).status, "PENDING");
  assert.equal(pending.calls.length, 1);
  const missing = { analyses: [{ key: analysis.key, date }] };
  for (const q of [await fixture([missing, ok, metrics, missing]).result,
    await fixture(sequence, () => ({ revision: null, dirty: null })).result]) {
    assert.equal(q.status, "UNKNOWN");
    assert.equal(q.revisionMatch, null);
  }
});

test("stale, ambiguous and changing analyses cannot pass even at the same SHA", async () => {
  const stale = await fixture(sequence, () => ({ revision: "b".repeat(40), dirty: false })).result;
  assert.equal(stale.status, "STALE");
  assert.equal(stale.revisionMatch, false);
  const changed = { analyses: [{ ...analysis, key: "second-id" }] };
  const q = await fixture([latest, ok, metrics, changed]).result;
  assert.equal(q.problem, "ANALYSIS_CHANGED");
  assert.equal(q.status, "UNKNOWN");
  assert.equal(q.gate, null);
  assert.deepEqual(q.availableMetrics, []);
  const none = { projectStatus: { status: "NONE", conditions: [] } };
  assert.equal((await fixture([latest, none, metrics, latest]).result).status, "UNKNOWN");
});

test("a HEAD change invalidates the check; dirty status stays separate from the gate", async () => {
  const states = [clean(), { revision: "b".repeat(40), dirty: false }];
  const changed = await fixture(sequence, () => states.shift()!).result;
  assert.equal(changed.status, "UNKNOWN");
  assert.equal(changed.problem, "HEAD_CHANGED");
  const dirty = await fixture(sequence, () => ({ revision, dirty: true })).result;
  assert.equal(dirty.status, "PASSED");
  assert.equal(dirty.git.dirty, true);
});

test("impossible analysis dates, times and offsets fail closed on either Cloud observation", async () => {
  for (const date of ["2026-02-30T03:04:05+0000", "2026-02-29T03:04:05Z", "2100-02-29T00:00:00Z",
    "2026-04-31T01:02:03-04:00", "2026-01-01T24:00:00Z", "2026-01-01T12:60:00Z",
    "2026-01-01T12:00:60Z", "2026-01-01T00:00:00+2400", "2026-01-01T00:00:00-01:60"]) {
    const invalid = { analyses: [{ ...analysis, date }] };
    for (const first of [invalid, latest]) {
      const q = await fixture([first, ok, metrics, invalid]).result;
      assert.equal(q.status, "UNKNOWN", date);
      assert.equal(q.problem, "INVALID_RESPONSE", date);
    }
  }
});

test("valid leap days, subsecond precision and offsets crossing midnight remain supported", async () => {
  for (const [date, expected] of [
    ["2000-02-29T00:00:00Z", "2000-02-29T00:00:00.000Z"],
    ["2024-02-29T00:15:00.123456789+05:30", "2024-02-28T18:45:00.123Z"],
    ["2024-02-29T23:59:59.5-0400", "2024-03-01T03:59:59.500Z"],
  ]) {
    const valid = { analyses: [{ ...analysis, date }] };
    const q = await fixture([valid, ok, metrics, valid]).result;
    assert.equal(q.status, "PASSED", date);
    assert.equal(q.analysis?.timestamp, expected);
  }
});

test("malformed, oversized, wrong-project or contradictory data cannot pass", async () => {
  const badCoverage = { metric: "coverage", value: "101" };
  for (const bodies of [
    [new Response("{")], [new Response("x".repeat(524289))], [new Response(null)],
    [{ analyses: [null] }], [{ analyses: [{ ...analysis, revision: "abc" }] }],
    [{ analyses: [{ ...analysis, date: "yesterday" }] }], [latest, {}],
    [latest, { projectStatus: { status: "OK", conditions: [failure] } }],
    [latest, ok, { component: { key: "wrong", measures: [] } }],
    [latest, ok, { component: { key: project.key, measures: [badCoverage] } }],
    [latest, ok, metrics, { analyses: [], paging: { pageIndex: 1, total: 2 } }],
  ]) {
    const q = await fixture(bodies).result;
    assert.equal(q.status, "UNKNOWN");
    assert.equal(q.problem, "INVALID_RESPONSE");
  }
});

for (const status of [401, 403, 404, 429, 503]) {
  test(`HTTP ${status} is unavailable; only transient errors retry once`, async () => {
    const error = () => new Response("private HTTP detail", { status });
    const f = fixture([latest, ok, error(), error()]);
    const q = await f.result;
    assert.equal(q.status, "UNAVAILABLE");
    assert.equal(q.problem, `HTTP_${status}`);
    assert.equal(f.calls.length, status === 429 || status === 503 ? 4 : 3);
    assert.doesNotMatch(JSON.stringify(q), /private HTTP detail/);
  });
}

test("temporary service recovery and long Retry-After are bounded", async () => {
  const recovered = fixture([new Response(null, { status: 500 }), ...sequence]);
  assert.equal((await recovered.result).status, "PASSED");
  assert.equal(recovered.calls.length, 5);
  const slow = fixture([new Response(null, { status: 429, headers: { "Retry-After": "60" } })]);
  assert.equal((await slow.result).status, "UNAVAILABLE");
  assert.equal(slow.calls.length, 1);
});

test("network timeout aborts both attempts and never emits transport details", async () => {
  let calls = 0;
  const request: Transport = async (_url, init) => new Promise((_resolve, reject) => {
    calls++;
    const timer = setTimeout(() => reject(new Error("no abort")), 500);
    init.signal!.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("private connection detail"));
    });
  });
  const q = await inspectQuality({ request, timeoutMs: 10 }, clean);
  assert.equal(q.status, "UNAVAILABLE");
  assert.equal(q.problem, "TIMEOUT");
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(q), /private connection detail/);
});

test("credentials stay in the authorization header; reflected values are rejected", async () => {
  const token = "offline_credential_marker";
  const f = fixture(sequence, clean, token);
  const passed = await f.result;
  assert.equal(passed.status, "PASSED");
  assert.ok(f.calls.every(c => new Headers(c.init.headers).get("Authorization") === `Bearer ${token}`
    && !c.url.href.includes(token)));
  const reflected = await fixture([{ analyses: [{ ...analysis, key: token }] }], clean, token).result;
  assert.equal(reflected.status, "UNKNOWN");
  for (const q of [passed, reflected]) {
    const report = qualityReport(q, "standalone", null);
    assert.ok(!(renderQuality(report) + JSON.stringify(report)).includes(token));
  }
});

const startIso = "2026-01-02T03:04:05.000Z";
const endIso = "2026-01-02T03:05:05.250Z";
const snap = "c".repeat(64);
const auditDigest = "e".repeat(64);
const mutA = "1".repeat(20);
const mutB = "2".repeat(20);
const reportIds: Record<Target, string> = {
  isolation: "11".repeat(16), policies: "22".repeat(16), scoring: "33".repeat(16),
  mutations: "44".repeat(16), verification: "55".repeat(16), regression: "66".repeat(16), omega_reports: "77".repeat(16),
};
const appIds: Record<Target, string> = {
  isolation: "88".repeat(16), policies: "99".repeat(16), scoring: "aa".repeat(16),
  mutations: "bb".repeat(16), verification: "cc".repeat(16), regression: "dd".repeat(16), omega_reports: "ee".repeat(16),
};

function completed(): Shift {
  const base: Shift = {
    id, snapshot: snap, pythonSnapshot: "d".repeat(64), mode: "live", status: "completed",
    gitAtStart: clean(), startedAt: startIso, updatedAt: endIso, pid: 1, restarts: [], events: [],
    config: { durationMinutes: 1, intervalMinutes: 1, targets: ["isolation", "policies"], maxModelCalls: 0, maxAuthorCalls: 0 },
    operatingMs: 60100, auditMs: 1000, idleMs: 59000, agentMs: 0, nextDueMs: 60000, round: 1,
    calls: { scout: 0, reviewer: 0, author: 0 },
    jobs: [],
  };
  base.jobs = (["isolation", "policies"] as const).map((target, index) => ({
    id: jobId(base, 1, target), round: 1, target, snapshot: snap, scheduledAt: startIso, completedAt: endIso, stage: "done",
    result: "NO_CANDIDATE", candidates: [], offered: [], changes: [], reportId: reportIds[target], applicationId: appIds[target],
    audit: {
      status: "COMPLETED", baseline: "PASSED", detected: 1, survived: 0, inconclusive: 0, digest: auditDigest,
      trials: [{ id: index === 0 ? mutA : mutB, classification: "DETECTED", outcome: "ASSERTION_FAILED" }],
    },
  }));
  return base;
}

function survivorWithAltVerified(): Shift {
  const s = completed();
  s.config.maxModelCalls = 4;
  s.config.maxAuthorCalls = 2;
  s.calls = { scout: 1, reviewer: 2, author: 2 };
  const job = s.jobs[0]!;
  job.candidates = [mutA];
  job.offered = [mutA];
  job.result = "VERIFIED";
  job.audit = {
    status: "COMPLETED", baseline: "PASSED", detected: 0, survived: 1, inconclusive: 0, digest: auditDigest,
    trials: [{ id: mutA, classification: "SURVIVED", outcome: "PASSED" }],
  };
  job.primary = {
    verdict: "INCONCLUSIVE", reference: `reports/${job.applicationId}/repair-tirion.json`,
    checks: 18, candidate: mutA, timeouts: 0, errors: 0, canRetry: true, failure: null,
  };
  job.alternative = {
    verdict: "VERIFIED", reference: `reports/${job.applicationId}/repair-tirion-alternative.json`,
    checks: 18, candidate: mutA, timeouts: 0, errors: 0, canRetry: false, failure: null,
  };
  return s;
}

test("readiness needs clean, same-revision, complete workflow and quality evidence", async () => {
  const q = await fixture().result;
  const report = summary(completed());
  const w = workflowEvidence(report, id);
  assert.equal(qualityReport(q, "shift-completion", w).readiness, "READY");
  assert.equal(qualityReport(q, "standalone", null).readiness, "NEEDS_REVIEW");
  assert.equal(qualityReport(q, "post-run", { ...w, failures: 1 }).readiness, "BLOCKED");
  for (const change of [{ unresolved: 1 }, { verifiedGaps: 1 }, { outstandingVerifications: 1 },
    { inconclusiveMutations: 1 }, { cleanStart: false }, { revision: null }, { complete: false }]) {
    assert.equal(qualityReport(q, "post-run", { ...w, ...change }).readiness, "NEEDS_REVIEW");
  }
  for (const status of ["UNKNOWN", "PENDING", "STALE", "UNAVAILABLE"] as const) {
    assert.equal(qualityReport({ ...q, status }, "post-run", w).readiness, "NEEDS_REVIEW");
  }
  assert.equal(qualityReport({ ...q, git: { revision, dirty: true } }, "post-run", w).readiness, "NEEDS_REVIEW");
  const invalid = completed();
  invalid.jobs[0]!.audit!.trials = [];
  assert.equal(workflowEvidence(summary(invalid), id).complete, false);
  assert.throws(() => workflowEvidence({ ...report, status: "paused" }, id));
  assert.throws(() => workflowEvidence({ ...report, failures: undefined }, id));
});

function workspace(t: TestContext) {
  const previous = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "falsegreen-sonar-"));
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  return join("runs", "nightshift", id);
}

test("a new morning report projects the saved result without making another request", async t => {
  const dir = workspace(t);
  const s = completed();
  assert.equal(summary(s).codeQuality, null);
  s.quality = await fixture([latest, failed, metrics, latest]).result;
  morning(s);
  const data = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  assert.equal(data.codeQuality.scope, "shift-completion");
  assert.equal(data.codeQuality.readiness, "BLOCKED");
  const text = readFileSync(join(dir, "morning-report.md"), "utf8");
  assert.match(text, /Code Quality and Release Readiness/);
  assert.match(text, /Checked at shift completion/);
  assert.ok(text.includes(project.url));
  assert.ok(text.includes(revision));
});

test("post-run pair is published atomically, never infers Git from snapshot or rewrites history", async t => {
  const dir = workspace(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = completed();
  delete old.gitAtStart;
  const original = { "events.jsonl": "{}\n", "morning-report.md": "original", "summary.json": JSON.stringify(summary(old)) };
  for (const [name, body] of Object.entries(original)) writeFileSync(join(dir, name), body);
  const w = readWorkflow(id);
  assert.equal(w.revision, null);
  const q = await fixture().result;
  const report = qualityReport(q, "post-run", w);
  assert.equal(report.readiness, "NEEDS_REVIEW");
  const first = publishQuality(report);
  const second = publishQuality(report);
  assert.notEqual(first, second);
  const broken = { ...report, quality: { ...q, metrics: null } };
  assert.throws(() => publishQuality(broken as unknown as typeof report));
  assert.equal(readdirSync("quality-reports").length, 2);
  assert.deepEqual(readdirSync(first).sort(), ["quality.json", "quality.md"]);
  assert.equal(statSync(first).mode & 0o077, 0);
  assert.equal(statSync(join(first, "quality.json")).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(first, "quality.json"), "utf8")), report);
  const text = readFileSync(join(first, "quality.md"), "utf8");
  assert.match(text, /Post-run supplement. This check did not run during the shift/);
  assert.ok(text.includes(q.retrievedAt) && text.includes(revision));
  for (const [name, body] of Object.entries(original)) assert.equal(readFileSync(join(dir, name), "utf8"), body);
  assert.deepEqual(readdirSync(".").sort(), ["quality-reports", "runs"]);
});

test("refuse symlinks in source and destination and reject arbitrary CLI paths", async t => {
  const dir = workspace(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "other"), JSON.stringify(summary(completed())));
  symlinkSync("other", join(dir, "summary.json"));
  symlinkSync(dir, "quality-reports");
  assert.throws(() => readWorkflow(id));
  const q = await fixture().result;
  assert.throws(() => publishQuality(qualityReport(q, "standalone", null)));
  assert.deepEqual(readdirSync(dir).sort(), ["other", "summary.json"]);
  for (const args of [["status", "--json", "--json"], ["report", "--shift", "../runs"], ["publish"],
    ["status", "--host", "other"], ["report", "--shift"], ["report", "--output", "runs"]]) {
    assert.throws(() => parseOptions(args));
  }
  assert.deepEqual(parseOptions(["report", "--json", "--shift", id]), { command: "report", json: true, shift: id });
  assert.deepEqual(exitCodes, { PASSED: 0, FAILED: 1, PENDING: 2, STALE: 3, UNAVAILABLE: 4, UNKNOWN: 5 });
});

test("dashboard contract names every public field, metric and gate status", async () => {
  const schema = JSON.parse(readFileSync(new URL("../docs/quality-v1.schema.json", import.meta.url), "utf8"));
  const report = qualityReport(await fixture().result, "post-run", workflowEvidence(summary(completed()), id));
  assert.equal(schema.properties.schemaVersion.const, report.schemaVersion);
  assert.deepEqual(schema.required.sort(), Object.keys(report).sort());
  assert.deepEqual(schema.properties.workflow.required.sort(), Object.keys(report.workflow!).sort());
  const quality = schema.properties.quality;
  assert.deepEqual(quality.required.sort(), Object.keys(report.quality).sort());
  assert.deepEqual(quality.properties.metrics.required.sort(), [...metricKeys].sort());
  assert.deepEqual(quality.properties.status.enum.sort(), Object.keys(exitCodes).sort());
});

test("Draft 2020-12 accepts generated quality reports across gate states, scopes and legacy evidence", async () => {
  const schema = JSON.parse(readFileSync(new URL("../docs/quality-v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  formats.default(ajv);
  const validate = ajv.compile(schema);
  const live = completed();
  const workflow = workflowEvidence(summary(live), id);
  const legacy = completed();
  delete legacy.gitAtStart;
  const historical = workflowEvidence(summary(legacy), id);
  assert.equal(historical.revision, null);
  const cases = {
    PASSED: fixture(),
    FAILED: fixture([latest, failed, metrics, latest]),
    PENDING: fixture([{ analyses: [] }]),
    STALE: fixture(sequence, () => ({ revision: "b".repeat(40), dirty: false })),
    UNAVAILABLE: fixture([new Response(null, { status: 403 })]),
    UNKNOWN: fixture([{}]),
  };
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(exitCodes).sort());
  for (const [status, { result }] of Object.entries(cases)) {
    const quality = await result;
    assert.equal(quality.status, status);
    const completion = summary({ ...live, quality }).codeQuality;
    assert.ok(completion);
    for (const report of [qualityReport(quality, "standalone", null), completion,
      qualityReport(quality, "post-run", workflow), qualityReport(quality, "post-run", historical)]) {
      const json = JSON.parse(JSON.stringify(report));
      assert.ok(validate(json), `${status} ${report.scope}: ${ajv.errorsText(validate.errors)}`);
    }
  }
  const report = qualityReport(await cases.PASSED.result, "standalone", null);
  for (const invalid of [{ revisionMatch: "true" }, { revisionMatch: undefined }, { unexpected: 1 }]) {
    assert.equal(validate({ ...report, quality: { ...report.quality, ...invalid } }), false);
  }
});

// --- M6.1 regression tests: workflow evidence validation ---

function twoRounds(): Shift {
  const s = completed();
  s.config.durationMinutes = 2;
  s.updatedAt = "2026-01-02T03:06:05.250Z";
  s.operatingMs = 120100;
  s.nextDueMs = 120000;
  s.round = 2;
  const second = structuredClone(s.jobs);
  for (const [index, job] of second.entries()) {
    job.round = 2;
    job.id = jobId(s, 2, job.target);
    job.reportId = String(index + 3).repeat(32);
    job.applicationId = String(index + 5).repeat(32);
    job.scheduledAt = endIso;
    job.completedAt = s.updatedAt;
  }
  s.jobs.push(...second);
  return s;
}

async function assertIncomplete(input: unknown) {
  const w = workflowEvidence(input, id);
  const report = qualityReport(await fixture().result, "post-run", w);
  assert.equal(report.readiness, "NEEDS_REVIEW");
  assert.equal(w.complete, false);
}

test("model and author reservations cannot exceed configured budgets", async () => {
  const s = completed();
  s.calls = { scout: 4, reviewer: 2, author: 2 };
  await assertIncomplete(summary(s));
});

test("per-target audits and coverage must reconcile even when global totals match", async () => {
  const r = summary(completed());
  r.byTarget[0]!.audits = 0;
  r.byTarget[0]!.trials = 0;
  await assertIncomplete(r);
});

test("a round cannot be admitted at or beyond the configured horizon", async () => {
  const s = twoRounds();
  const q = await fixture().result;
  assert.equal(qualityReport(q, "post-run", workflowEvidence(summary(s), id)).readiness, "READY");
  s.config.durationMinutes = 1;
  await assertIncomplete(summary(s));
});

test("Git-bound ledgers require the published counters, ID lists and timing evidence", async () => {
  for (const field of ["calls", "modelCalls", "authorCalls", "jsonRetries", "byTarget", "coverage",
    "verifiedMutations", "unresolved", "completedIds", "verified", "inconclusive", "changedObservations",
    "nextDueMs", "auditMs", "agentMs", "idleMs", "restarts"]) {
    const r = summary(completed());
    Reflect.deleteProperty(r, field);
    await assertIncomplete(r);
  }
  const r = summary(completed());
  for (const changes of [{ modelCalls: 1 }, { authorCalls: 1 }, { jsonRetries: 1 },
    { calls: { scout: 1, reviewer: 0, author: 0 }, modelCalls: 1, config: { ...r.config, maxModelCalls: 2 } }]) {
    await assertIncomplete({ ...r, ...changes });
  }
  await assertIncomplete({ ...r, jobs: r.jobs.map(job => ({ ...job, failure: false })) });
});

test("legitimate retries count against separate model and author limits", async () => {
  const s = survivorWithAltVerified();
  s.calls.scout++;
  const r = { ...summary(s), jsonRetries: 1 };
  assert.equal(workflowEvidence(r, id).complete, true);
  for (const config of [{ ...r.config, maxModelCalls: 3 }, { ...r.config, maxAuthorCalls: 1 }]) {
    await assertIncomplete({ ...r, config });
  }
  await assertIncomplete({ ...r, jsonRetries: 2 });
  const second = s.jobs[1]!;
  second.audit = { ...s.jobs[0]!.audit!, trials: [{ id: mutB, classification: "SURVIVED", outcome: "PASSED" }] };
  second.candidates = [mutB];
  second.offered = [mutB];
  // One additional offer needs its own Reviewer reservation, not the first job's.
  await assertIncomplete(summary(s));
  s.calls.reviewer++;
  s.config.maxModelCalls++;
  s.config.maxAuthorCalls++;
  const w = workflowEvidence(summary(s), id);
  assert.equal(w.complete, true);
  assert.equal(w.unresolved, 1);
});

test("each configured target has one independently reconciled row", async () => {
  const r = summary(twoRounds());
  const [first, second] = r.byTarget;
  assert.ok(first && second);
  for (const byTarget of [[], null, [first], [first, first], [first, second, first], [null, second],
    ...[{ target: "scoring" }, { unique: 2 }, { repeated: 0 }, { changed: 1 }, { trials: 1 },
      { audits: 0 }, { survivors: [mutA] }, { inconclusive: [mutB] }].map(change => [{ ...first, ...change }, second])]) {
    await assertIncomplete({ ...r, byTarget });
  }
  assert.equal(workflowEvidence({ ...r, byTarget: [second, first] }, id).complete, true);
});

test("changed observations are derived from successive audits, not declared lists", async () => {
  const s = twoRounds();
  s.jobs[2]!.changes = [mutA];
  await assertIncomplete(summary(s));
  const audit = s.jobs[2]!.audit!;
  audit.trials[0] = { id: mutA, classification: "INCONCLUSIVE", outcome: "ERROR" };
  audit.inconclusive = 1;
  audit.detected = 0;
  const r = summary(s);
  assert.equal(workflowEvidence(r, id).complete, true);
  assert.equal(r.byTarget[0]!.changed, 1);
  s.jobs[2]!.changes = [];
  await assertIncomplete(summary(s));
});

test("live timing permits delayed work and final drain but not overlapping rounds or invented deadlines", async () => {
  const s = twoRounds();
  const r = summary(s);
  for (const nextDueMs of [60000, 130000, 180000]) await assertIncomplete({ ...r, nextDueMs });
  await assertIncomplete({ ...r, restarts: [endIso, startIso] });
  const early = twoRounds();
  for (const job of early.jobs) {
    if (job.round === 1) job.completedAt = startIso;
    else job.scheduledAt = "2026-01-02T03:04:10.000Z";
  }
  await assertIncomplete(summary(early));
  const overlap = twoRounds();
  overlap.jobs[1]!.completedAt = overlap.updatedAt;
  await assertIncomplete(summary(overlap));
  const reversed = twoRounds();
  reversed.jobs[1]!.completedAt = startIso;
  await assertIncomplete(summary(reversed));
  const invalidDay = completed();
  invalidDay.startedAt = "2026-02-30T03:04:05.000Z";
  invalidDay.updatedAt = "2026-03-02T03:05:05.250Z";
  for (const job of invalidDay.jobs) {
    job.scheduledAt = "2026-03-02T03:04:05.000Z";
    job.completedAt = invalidDay.updatedAt;
  }
  await assertIncomplete(summary(invalidDay));
  // The first round can consume the entire shift, even with a short interval.
  s.jobs.splice(2);
  s.jobs[1]!.completedAt = s.updatedAt;
  s.nextDueMs = 60000;
  assert.equal(workflowEvidence(summary(s), id).complete, true);
  s.config.intervalMinutes = 3;
  s.nextDueMs = 180000;
  assert.equal(workflowEvidence(summary(s), id).complete, true);
});

test("a standalone result or incomplete projection cannot pass as release evidence", async () => {
  const q = await fixture().result;
  const w = workflowEvidence(summary(completed()), id);
  assert.equal(qualityReport(q, "standalone", w).readiness, "NEEDS_REVIEW");
  assert.equal(qualityReport(q, "post-run", { ...w, revision: "b".repeat(40) }).readiness, "NEEDS_REVIEW");
  for (const field of ["failures", "verifiedGaps", "unresolved", "outstandingVerifications", "inconclusiveMutations"]) {
    const partial = { ...w };
    Reflect.deleteProperty(partial, field);
    assert.equal(qualityReport(q, "post-run", partial).readiness, "NEEDS_REVIEW");
  }
  const sha256 = "a".repeat(64);
  const bound = { ...q, git: { revision: sha256, dirty: false }, analysis: { ...q.analysis!, revision: sha256 } };
  const s = completed();
  s.gitAtStart = bound.git;
  assert.equal(qualityReport(bound, "post-run", workflowEvidence(summary(s), id)).readiness, "READY");
});

test("malformed job identities, ordering, duplicates and missing audits never produce READY", async () => {
  const q = await fixture().result;
  const cases: [string, (r: ReturnType<typeof summary>) => void][] = [
    ["duplicate job identity", r => { r.jobs[1]!.id = r.jobs[0]!.id; r.completedIds = r.jobs.map(j => j.id); }],
    ["missing job identity", r => { Reflect.deleteProperty(r.jobs[0]!, "id"); }],
    ["invalid job identity", r => { r.jobs[0]!.id = "not-a-job-id"; }],
    ["wrong reconstructed job identity", r => { r.jobs[0]!.id = "9".repeat(64); r.completedIds[0] = "9".repeat(64); }],
    ["wrong target", r => { (r.jobs[0] as { target: string }).target = "unknown"; }],
    ["target outside config", r => { (r.jobs[0] as { target: string }).target = "scoring"; }],
    ["invalid round", r => { r.jobs[0]!.round = 2; }],
    ["reversed job ordering", r => { r.jobs.reverse(); r.completedIds = r.jobs.map(j => j.id); }],
    ["duplicate reportId", r => { r.jobs[1]!.reportId = r.jobs[0]!.reportId; }],
    ["duplicate applicationId", r => { r.jobs[1]!.applicationId = r.jobs[0]!.applicationId; }],
    ["missing audit evidence", r => { Reflect.deleteProperty(r.jobs[0]!, "audit"); }],
    ["incomplete job count", r => { r.completed = 1; }],
    ["mismatched scheduled count", r => { r.scheduled = 3; }],
    ["incomplete round", r => { r.jobs.pop(); r.scheduled = 1; r.completed = 1; r.audits = 1; r.completedIds = r.jobs.map(j => j.id); }],
  ];
  for (const [label, mutate] of cases) {
    const r = summary(completed());
    mutate(r);
    const w = workflowEvidence(r, id);
    assert.equal(w.complete, false, label);
    assert.notEqual(qualityReport(q, "post-run", w).readiness, "READY", label);
  }
});

test("null, malformed and inconsistent mutation trials are rejected", async () => {
  const q = await fixture().result;
  const throwing: [string, (r: ReturnType<typeof summary>) => void][] = [
    ["null trial", r => { (r.jobs[0]!.audit!.trials as unknown[]).push(null); }],
    ["primitive trial", r => { (r.jobs[0]!.audit!.trials as unknown[])[0] = "bad"; }],
    ["missing trial outcome", r => { delete (r.jobs[0]!.audit!.trials[0] as { outcome?: string }).outcome; }],
  ];
  for (const [label, mutate] of throwing) {
    const r = summary(completed());
    mutate(r);
    assert.throws(() => workflowEvidence(r, id), label);
  }

  const invalidCombos: [string, (r: ReturnType<typeof summary>) => void][] = [
    ["invalid mutation id", r => { r.jobs[0]!.audit!.trials[0]!.id = "short"; }],
    ["duplicate trial inside one audit", r => {
      const a = r.jobs[0]!.audit!;
      a.trials.push({ id: mutA, classification: "DETECTED", outcome: "ASSERTION_FAILED" });
      a.detected = 2;
      r.mutations.detected = 3;
    }],
    ["DETECTED with PASSED outcome", r => { r.jobs[0]!.audit!.trials[0]!.outcome = "PASSED"; }],
    ["DETECTED with legacy FAILED outcome", r => { r.jobs[0]!.audit!.trials[0]!.outcome = "FAILED"; }],
    ["SURVIVED with ASSERTION_FAILED outcome", r => {
      r.jobs[0]!.audit!.trials[0] = { id: mutA, classification: "SURVIVED", outcome: "ASSERTION_FAILED" };
      r.jobs[0]!.audit!.detected = 0; r.jobs[0]!.audit!.survived = 1;
      r.mutations.detected = 1; r.mutations.survived = 1;
      r.jobs[0]!.candidates = [mutA]; r.unresolved = [mutA];
    }],
    ["BASELINE_FAILED inside completed audit", r => {
      r.jobs[0]!.audit!.trials[0] = { id: mutA, classification: "BASELINE_FAILED", outcome: "ERROR" };
    }],
    ["SURVIVED trial with aggregate claiming DETECTED", r => {
      r.jobs[0]!.audit!.trials[0] = { id: mutA, classification: "SURVIVED", outcome: "PASSED" };
    }],
    ["contradictory audit counts", r => {
      r.jobs[0]!.audit!.detected = 2;
      r.mutations.detected = 3;
    }],
    ["contradictory aggregate counts", r => { r.mutations.detected = 1; }],
    ["contradictory coverage counts", r => { r.coverage.repeated = 5; }],
  ];
  for (const [label, mutate] of invalidCombos) {
    const r = summary(completed());
    mutate(r);
    const w = workflowEvidence(r, id);
    assert.equal(w.complete, false, label);
    assert.notEqual(qualityReport(q, "post-run", w).readiness, "READY", label);
  }
});

test("complete rounds retain the same ordered mutation identities despite reconciled totals", async () => {
  const extra = "3".repeat(20);
  const replacement = "4".repeat(20);
  for (const [ids, changes] of [
    [[mutA], [extra]], [[mutA, replacement], [extra, replacement]],
    [[mutA, extra, replacement], [replacement]], [[extra, mutA], []],
  ] as const) {
    const s = twoRounds();
    for (const job of [s.jobs[0]!, s.jobs[2]!]) {
      const selected = job.round === 1 ? [mutA, extra] : ids;
      job.audit!.trials = selected.map(id => ({ id, classification: "DETECTED", outcome: "ASSERTION_FAILED" }));
      job.audit!.detected = selected.length;
    }
    s.jobs[2]!.changes = [...changes];
    await assertIncomplete(summary(s));
  }
});

test("distinct targets cannot claim the same path-bound mutation", async () => {
  const s = completed();
  s.jobs[1]!.audit!.trials[0]!.id = mutA;
  await assertIncomplete(summary(s));
});

test("audit selection respects both catalog limits and never promotes a partial prefix", async () => {
  for (const target of ["isolation", "regression", "omega_reports"] as const) {
    const s = completed();
    const job = structuredClone(s.jobs[0]!);
    if (target === "isolation") s.jobs[0] = job;
    else {
      s.config.targets.push(target);
      s.jobs.push(job);
      Object.assign(job, { target, id: jobId(s, 1, target), reportId: reportIds[target],
        applicationId: appIds[target], result: "DETERMINISTIC_ONLY" });
    }
    const limit = target === "isolation" ? 10 : 32;
    const audit = job.audit!;
    audit.trials = Array.from({ length: limit }, (_, i) => ({
      id: i.toString(16).padStart(20, "0"), classification: "DETECTED", outcome: "ASSERTION_FAILED",
    }));
    audit.detected = limit;
    assert.equal(workflowEvidence(summary(s), id).complete, true);
    audit.trials.push({ id: mutA, classification: "DETECTED", outcome: "ASSERTION_FAILED" });
    audit.detected++;
    await assertIncomplete(summary(s));
  }
  const partial = completed();
  const job = partial.jobs[0]!;
  job.audit!.status = "BUDGET_EXHAUSTED";
  job.result = job.failure = "BUDGET_EXHAUSTED";
  const w = workflowEvidence(summary(partial), id);
  assert.equal(w.complete, false);
  assert.equal(w.failures, 1);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "BLOCKED");
});

test("legitimate INCONCLUSIVE collection mismatches and repeated observations across rounds remain valid", async () => {
  const s = twoRounds();
  s.jobs[0]!.audit = {
    status: "COMPLETED", baseline: "PASSED", detected: 0, survived: 0, inconclusive: 1, digest: auditDigest,
    trials: [{ id: mutA, classification: "INCONCLUSIVE", outcome: "PASSED" }],
  };
  s.jobs[2]!.audit = {
    status: "COMPLETED", baseline: "PASSED", detected: 0, survived: 0, inconclusive: 1, digest: auditDigest,
    trials: [{ id: mutA, classification: "INCONCLUSIVE", outcome: "ASSERTION_FAILED" }],
  };
  s.jobs[2]!.changes = [mutA];
  const r = summary(s);
  assert.equal(r.byTarget[0]!.unique, 1);
  assert.equal(r.byTarget[0]!.repeated, 1);
  assert.equal(r.coverage.unique, 2);
  assert.equal(r.coverage.repeated, 2);
  const w = workflowEvidence(r, id);
  assert.equal(w.complete, true);
  assert.equal(w.inconclusiveMutations, 2);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "NEEDS_REVIEW");
});

test("final admission leaves enough wall time for remaining operation, including recovery and drain", async () => {
  const at = (ms: number) => new Date(Date.parse(startIso) + ms).toISOString();
  function delayed(start: number, finish: number) {
    const s = twoRounds();
    s.updatedAt = at(finish);
    for (const job of s.jobs.slice(2)) {
      job.scheduledAt = at(start);
      job.completedAt = s.updatedAt;
    }
    return s;
  }
  // nextDueMs fixes final admission at 60s of operation, leaving 60.1s to account for.
  for (const start of [120000, 135000]) await assertIncomplete(summary(delayed(start, start + 5000)));
  const split = delayed(60250, 121000);
  split.jobs[3]!.scheduledAt = at(120000);
  await assertIncomplete(summary(split));
  const recovery = delayed(150000, 210100);
  recovery.restarts = [at(149900)];
  assert.equal(workflowEvidence(summary(recovery), id).complete, true);
  const drain = delayed(110000, 165000);
  drain.nextDueMs = 170000;
  drain.operatingMs = 165000;
  assert.equal(workflowEvidence(summary(drain), id).complete, true);
  assert.equal(workflowEvidence(summary(delayed(61000, 120100)), id).complete, true);
  await assertIncomplete(summary(delayed(61001, 120100)));
});

test("duration and timestamp validation rejects zero, negative, insufficient and reversed times", async () => {
  const q = await fixture().result;
  const cases: [string, (r: ReturnType<typeof summary>) => void][] = [
    ["zero operatingMs", r => { r.operatingMs = 0; }],
    ["negative operatingMs", r => { r.operatingMs = -100; }],
    ["insufficient operatingMs for configured shift", r => { r.operatingMs = 59_999; }],
    ["operatingMs exceeds elapsedMs in live mode", r => { r.operatingMs = 90_000; }],
    ["non-integer operatingMs", r => { r.operatingMs = 60_000.5; }],
    ["elapsedMs mismatch", r => { r.elapsedMs = 1; }],
    ["reversed shift timestamps", r => { r.startedAt = endIso; r.updatedAt = startIso; r.elapsedMs = 0; }],
    ["reversed job timestamps", r => { r.jobs[0]!.scheduledAt = endIso; r.jobs[0]!.completedAt = startIso; }],
    ["invalid timestamp format", r => { r.jobs[0]!.completedAt = "not-a-date"; }],
    ["restart outside shift window", r => { r.restarts = ["2025-01-01T00:00:00.000Z"]; }],
    ["stage durations exceed operatingMs", r => { r.auditMs = 90_000; }],
  ];
  for (const [label, mutate] of cases) {
    const r = summary(completed());
    mutate(r);
    const w = workflowEvidence(r, id);
    assert.equal(w.complete, false, label);
    assert.notEqual(qualityReport(q, "post-run", w).readiness, "READY", label);
  }
});

test("verification receipt, candidate and mutation list validation enforces full consistency", async () => {
  const q = await fixture().result;
  const badReceipts: [string, (r: ReturnType<typeof summary>) => void][] = [
    ["offered candidate without resolution evidence", r => {
      const s = survivorWithAltVerified();
      delete s.jobs[0]!.primary;
      delete s.jobs[0]!.alternative;
      Object.assign(r, summary(s));
    }],
    ["offered candidate claiming NO_CANDIDATE without calls", r => {
      const s = survivorWithAltVerified();
      s.calls = { scout: 0, reviewer: 0, author: 0 };
      delete s.jobs[0]!.primary;
      delete s.jobs[0]!.alternative;
      s.jobs[0]!.result = "NO_CANDIDATE";
      Object.assign(r, summary(s));
    }],
    ["wrong verified candidate id", r => {
      r.jobs[0]!.alternative!.candidate = mutB;
    }],
    ["wrong application id in receipt reference", r => {
      r.jobs[0]!.alternative!.reference = `reports/${appIds.policies}/repair-tirion-alternative.json`;
    }],
    ["insufficient checks for supervised Tirion receipt", r => {
      r.jobs[0]!.alternative!.checks = 6;
    }],
    ["non-zero timeout on VERIFIED receipt", r => {
      r.jobs[0]!.alternative!.timeouts = 1;
    }],
    ["inconsistent verifiedMutations list", r => {
      r.verifiedMutations = [];
    }],
    ["inconsistent unresolved list", r => {
      r.unresolved = [mutA];
    }],
    ["survival alone claimed as VERIFIED without receipt", r => {
      const s = completed();
      s.jobs[0]!.audit = {
        status: "COMPLETED", baseline: "PASSED", detected: 0, survived: 1, inconclusive: 0, digest: auditDigest,
        trials: [{ id: mutA, classification: "SURVIVED", outcome: "PASSED" }],
      };
      s.jobs[0]!.candidates = [mutA];
      s.jobs[0]!.result = "VERIFIED";
      Object.assign(r, summary(s));
      r.verifiedMutations = [mutA];
      r.unresolved = [];
    }],
    ["alternative without eligible INCONCLUSIVE primary", r => {
      r.jobs[0]!.primary!.canRetry = false;
    }],
    ["alternative with canRetry true", r => {
      r.jobs[0]!.alternative!.canRetry = true;
    }],
  ];
  for (const [label, mutate] of badReceipts) {
    const r = summary(survivorWithAltVerified());
    mutate(r);
    const w = workflowEvidence(r, id);
    assert.equal(w.complete, false, label);
    assert.notEqual(qualityReport(q, "post-run", w).readiness, "READY", label);
  }
});

test("valid primary INCONCLUSIVE followed by alternative VERIFIED is accepted and requires human review", async () => {
  const r = summary(survivorWithAltVerified());
  const w = workflowEvidence(r, id);
  assert.equal(w.complete, true);
  assert.equal(w.verifiedGaps, 1);
  assert.equal(w.unresolved, 0);
  assert.equal(w.outstandingVerifications, 0);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "NEEDS_REVIEW");
});

test("a claimed gap without a matching receipt never counts as verified, including in legacy summaries", async () => {
  const s = survivorWithAltVerified();
  delete s.gitAtStart;
  delete s.jobs[0]!.alternative;
  const r = summary(s);
  r.verifiedMutations = [mutA];
  r.unresolved = [];
  const w = workflowEvidence(r, id);
  assert.equal(w.verifiedGaps, 0);
  assert.equal(w.unresolved, 1);
  assert.equal(w.complete, false);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "NEEDS_REVIEW");
});

test("historical pre-M6 summary without Git binding or coverage fields stays readable and never READY", async () => {
  const old = completed();
  delete old.gitAtStart;
  const r = summary(old) as Record<string, unknown>;
  delete r.coverage;
  delete r.byTarget;
  delete r.jsonRetries;
  delete r.verifiedMutations;
  delete r.unresolved;
  const w = workflowEvidence(r, id);
  assert.equal(w.revision, null);
  assert.equal(w.cleanStart, null);
  assert.equal(w.complete, true);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "NEEDS_REVIEW");

  // Snapshot digest must never be treated as a Git revision even if copied into gitAtStart.
  const spoofed = summary(completed());
  spoofed.gitAtStart = { revision: spoofed.snapshot, dirty: false };
  const sw = workflowEvidence(spoofed, id);
  assert.equal(sw.revision, null);
  assert.equal(sw.complete, false);
  assert.equal(qualityReport(await fixture().result, "post-run", sw).readiness, "NEEDS_REVIEW");
});

// --- M6.1 regression tests: fresh checkout compatibility & permissions ---

test("reads 0755 checkout directories and 0644 published summaries without modifying them", async t => {
  const dir = workspace(t);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync("runs", 0o755);
  chmodSync(join("runs", "nightshift"), 0o755);
  chmodSync(dir, 0o755);
  const s = completed();
  delete s.gitAtStart;
  const contents = JSON.stringify(summary(s), null, 2) + "\n";
  const file = join(dir, "summary.json");
  writeFileSync(file, contents, { mode: 0o644 });
  chmodSync(file, 0o644);
  const before = readFileSync(file);

  const w = readWorkflow(id);
  assert.equal(w.revision, null);
  assert.equal(qualityReport(await fixture().result, "post-run", w).readiness, "NEEDS_REVIEW");
  assert.deepEqual(readFileSync(file), before);
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.equal(statSync(file).mode & 0o777, 0o644);

  // Published 0755 directory must never become a writable runtime destination.
  assert.throws(() => shiftDirectory(id, true, true));
  assert.deepEqual(readFileSync(file), before);

  // A new runtime shift beneath 0755 parents gets a new owner-only 0700 directory.
  const freshId = "b".repeat(32);
  const freshDir = shiftDirectory(freshId, true, true);
  assert.equal(statSync(freshDir).mode & 0o777, 0o700);
  assert.equal(statSync("runs").mode & 0o777, 0o755);
  assert.equal(statSync(join("runs", "nightshift")).mode & 0o777, 0o755);
});

test("rejects group/world-writable evidence, symlinks and loosened private checkpoints", async t => {
  const dir = workspace(t);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "summary.json");
  writeFileSync(file, JSON.stringify(summary(completed())), { mode: 0o644 });

  // Group-writable and world-writable summary files rejected.
  for (const mode of [0o664, 0o646, 0o666]) {
    chmodSync(file, mode);
    assert.throws(() => readWorkflow(id), `file mode ${mode.toString(8)}`);
  }
  chmodSync(file, 0o644);

  // Group-writable and world-writable public evidence directories rejected.
  for (const mode of [0o775, 0o757, 0o777]) {
    chmodSync(dir, mode);
    assert.throws(() => readWorkflow(id), `dir mode ${mode.toString(8)}`);
  }
  chmodSync(dir, 0o755);

  // Group-writable parent rejected.
  chmodSync(join("runs", "nightshift"), 0o775);
  assert.throws(() => readWorkflow(id));
  chmodSync(join("runs", "nightshift"), 0o755);

  // Symlinked shift directory rejected.
  const linked = "e".repeat(32);
  symlinkSync(dir, join("runs", "nightshift", linked));
  assert.throws(() => readWorkflow(linked));

  // Private .omega checkpoint directories keep strict 0700 requirements.
  const priv = join(".omega", "nightshift", id);
  mkdirSync(priv, { recursive: true, mode: 0o700 });
  assert.throws(() => shiftDirectory(id, true, false)); // existing dir must fail exclusive create
  chmodSync(priv, 0o755);
  assert.throws(() => shiftDirectory(id, false, false));
  chmodSync(priv, 0o700);
  chmodSync(join(".omega", "nightshift"), 0o755);
  assert.throws(() => shiftDirectory(id, false, false));
  chmodSync(join(".omega", "nightshift"), 0o700);
  chmodSync(".omega", 0o755);
  assert.throws(() => shiftDirectory(id, false, false));

  // quality-reports stays strictly owner-only.
  mkdirSync("quality-reports", { mode: 0o755 });
  chmodSync("quality-reports", 0o755);
  const q = await fixture().result;
  assert.throws(() => publishQuality(qualityReport(q, "standalone", null)));
});

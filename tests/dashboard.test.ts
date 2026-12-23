import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import { summary } from "../agents/nightshiftReport.ts";
import { qualityReport } from "../agents/qualityReport.ts";
import { emptyMeasures, project } from "../integrations/sonarPayload.ts";
import { inspectWorkflow, workflowEvidence } from "../agents/workflowEvidence.ts";
import { jobId, type Shift } from "../agents/nightshiftStorage.ts";
import { publish, selection, snapshot } from "../dashboard/export.ts";
import { readText } from "../dashboard/files.ts";
import { projectShift } from "../dashboard/project.ts";
import { qualityFor } from "../dashboard/quality.ts";
import { judgeEvidence, serve } from "../dashboard/server.ts";
import type { Snapshot } from "../dashboard/types.ts";
import { detection, duration, observations, shiftLabel, sortedFilterOptions } from "../dashboard/ui/format.ts";

const network = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected request"); });
after(() => { network.mock.restore(); assert.equal(network.mock.callCount(), 0); });
const id = "a".repeat(32);
const dir = `runs/nightshift/${id}`;
const file = `${dir}/summary.json`;
const log = `${dir}/events.jsonl`;
const output = "dashboard/snapshots/evidence.json";
const stamp = (seconds: number) => new Date(seconds * 1000).toISOString();

function workspace(t: TestContext) {
  const cwd = process.cwd();
  const temp = mkdtempSync(join(tmpdir(), "falsegreen-dashboard-"));
  t.after(() => { process.chdir(cwd); rmSync(temp, { recursive: true, force: true }); });
  process.chdir(temp);
  mkdirSync("dashboard");
}

function fixture(t: TestContext, mode: Shift["mode"] = "live") {
  workspace(t);
  mkdirSync(dir, { recursive: true });
  const s: Shift = {
    id, snapshot: "a".repeat(64), pythonSnapshot: "b".repeat(64), mode, status: "completed",
    gitAtStart: { revision: "c".repeat(40), dirty: false }, startedAt: stamp(0), updatedAt: stamp(120),
    pid: 1, restarts: [], events: [], jobs: [], round: 2, nextDueMs: 120000,
    config: { durationMinutes: 2, intervalMinutes: 1, targets: ["isolation", "policies"], maxModelCalls: 4, maxAuthorCalls: 2 },
    operatingMs: 120000, auditMs: 4000, agentMs: 0, idleMs: 116000, calls: { scout: 0, reviewer: 0, author: 0 },
  };
  function event(time: number, stage: string, result: string, durationMs = 0, jobId: string | null = null) {
    s.events.push({ utc: stamp(time), stage, result, durationMs, jobId });
  }
  event(0, "start", "running");
  for (const round of [1, 2]) {
    const start = 60 * (round - 1);
    event(start, "schedule", "queued");
    for (const [index, target] of s.config.targets.entries()) {
      const key = jobId(s, round, target);
      const mutation = String(index + 1).repeat(20);
      const changed = index === 0 && round === 2;
      const n = s.jobs.length + 1;
      s.jobs.push({ id: key, round, target, snapshot: s.snapshot, scheduledAt: stamp(start),
        completedAt: stamp(start + index + 1), stage: "done", result: "NO_CANDIDATE", candidates: [], offered: [],
        changes: changed ? [mutation] : [], reportId: String(n).repeat(32), applicationId: String(n + 4).repeat(32),
        audit: { status: "COMPLETED", baseline: "PASSED", detected: changed ? 0 : 1, survived: 0,
          inconclusive: changed ? 1 : 0, digest: "d".repeat(64), trials: [{ id: mutation,
            classification: changed ? "INCONCLUSIVE" : "DETECTED", outcome: changed ? "TIMEOUT" : "ASSERTION_FAILED" }] } });
      event(start + index, "audit", "started", 0, key);
      event(start + index + 1, "audit", "NO_CANDIDATE", 1000, key);
    }
    event(start + 32, "idle", "scheduled_wait", 30000);
    event(start + 60, "idle", "scheduled_wait", 28000);
  }
  event(120, "shift", "completed");
  save(s);
  return s;
}

function save(s: Shift) {
  writeFileSync(file, JSON.stringify(summary(s)));
  writeFileSync(log, s.events.map(e => JSON.stringify({ shift_id: id, mode: s.mode, ...e })).join("\n") + "\n");
}

test("completed live shift groups repeats by identity and target, preserving outcome changes", t => {
  fixture(t);
  const data = projectShift(id);
  assert.equal(shiftLabel(data.mode), "Live shift · Completed");
  assert.equal(data.workflow.complete, true);
  assert.equal(data.events?.length, 16);
  assert.equal(data.completed, 4);
  assert.equal(observations(data.counts), 4);
  assert.equal(data.mutations.length, 2);
  assert.deepEqual(data.mutations[0]?.history.map(o => o.changed), [false, true]);
  assert.deepEqual(data.targets.map(row => [row.target, row.unique, row.detected, row.inconclusive]),
    [["isolation", 1, 1, 1], ["policies", 1, 2, 0]]);
  assert.equal(detection(data.counts), 100);
});

test("historical pre-M6 data does not invent a revision, timeline or quality", t => {
  const s = fixture(t);
  delete s.gitAtStart;
  save(s);
  rmSync(log);
  const d = projectShift(id);
  assert.equal(d.workflow.revision, null);
  assert.equal(d.events, null);
  assert.equal(d.completion, null);
  assert.equal(d.supplement, null);
});

test("offline tests are not live completion evidence", t => {
  fixture(t, "offline-test");
  const d = projectShift(id);
  assert.equal(shiftLabel(d.mode), "Offline test · Completed");
  assert.equal(d.workflow.complete, false);
});

test("accelerated offline clocks are explorable but never live evidence; live clocks stay bounded", t => {
  const s = fixture(t, "offline-test");
  // The injected clock advances minutes during a few wall-clock seconds.
  s.updatedAt = stamp(4);
  for (const [i, job] of s.jobs.entries()) {
    job.scheduledAt = stamp(job.round === 1 ? 0 : 2);
    job.completedAt = stamp(i + 1);
  }
  const offline = summary(s);
  assert.equal(inspectWorkflow(offline, id).consistent, true);
  assert.equal(workflowEvidence(offline, id).complete, false);
  const live = { ...offline, mode: "live" };
  assert.equal(inspectWorkflow(live, id).consistent, false);
  assert.equal(workflowEvidence(live, id).complete, false);
  assert.equal(inspectWorkflow({ ...offline, scheduled: 0 }, id).consistent, false);
});

test("no evidence is empty; unsafe paths and invalid explicit selections fail closed", t => {
  workspace(t);
  assert.deepEqual(snapshot(), { version: 1, shifts: [], rejected: 0 });
  assert.deepEqual(selection(["--shift", id]), [id]);
  for (const value of ["../x", "a".repeat(33), "/etc/passwd", ".omega", "A".repeat(32), id]) {
    if (value !== id) assert.throws(() => selection(["--shift", value]));
    assert.throws(() => snapshot([value]));
  }
  assert.throws(() => selection(["--shift", id, "--shift", id]));
});

test("shift and reservation contradictions, invalid trials, duplicates and malformed JSON are rejected", t => {
  const s = fixture(t);
  const data = summary(s);
  const trial = data.jobs[0]!.audit!.trials[0]!;
  for (const patch of [{ shift_id: "e".repeat(32) }, { status: "running" }, { scheduled: 5 },
    { calls: { scout: 1, reviewer: 0, author: 0 }, modelCalls: 1 }, { mode: "preview" }, { audited: 1, audits: 1 },
    { startedAt: "2026-02-31T00:00:00Z" }, { agentMs: -1 }, { pending: [data.jobs[0]!.id] }]) {
    writeFileSync(file, JSON.stringify({ ...data, ...patch }));
    assert.throws(() => projectShift(id));
  }
  trial.outcome = "PASSED";
  save(s);
  assert.throws(() => projectShift(id));
  trial.outcome = "ASSERTION_FAILED";
  s.jobs[0]!.audit!.trials.push(trial);
  s.jobs[0]!.audit!.detected++;
  save(s);
  assert.throws(() => projectShift(id));
  writeFileSync(file, "{");
  assert.equal(snapshot().rejected, 1);
});

test("invalid JSONL, mismatched events, duration, stages, reservations and job references fail closed", t => {
  fixture(t);
  const text = readFileSync(log, "utf8");
  for (const bad of ["", "{\n", text + "{", text.replace(id, "b".repeat(32)), text.replace("live", "offline-test"),
    text.replace('"jobId":null', `"jobId":"${"a".repeat(64)}"`), text.replace("1000", "1001"),
    text.replace('"durationMs":1000', '"durationMs":999').replace('"durationMs":30000', '"durationMs":30001'),
    text.replace("running", "reserved"), text.replace("queued", "VERIFIED"), text.replace("started", "reserved"),
    text.replace("schedule", "Authorization"), text.replace("1970-01-01", "1970-02-31"),
    text.replace('"audit","result":"started"', '"scout","result":"reserved"')]) {
    writeFileSync(log, bad);
    assert.throws(() => projectShift(id), /./);
  }
});

function verifiedCase(t: TestContext) {
  const s = fixture(t);
  const job = s.jobs[0]!;
  const candidate = job.audit!.trials[0]!.id;
  job.audit = { ...job.audit!, detected: 0, survived: 1, trials: [{ id: candidate, outcome: "PASSED", classification: "SURVIVED" }] };
  job.candidates = job.offered = [candidate];
  job.result = "VERIFIED";
  s.calls = { scout: 1, reviewer: 2, author: 2 };
  job.primary = { verdict: "INCONCLUSIVE", reference: `reports/${job.applicationId}/repair-tirion.json`,
    checks: 18, candidate, timeouts: 0, errors: 0, canRetry: true, failure: null };
  job.alternative = { ...job.primary, verdict: "VERIFIED", canRetry: false,
    reference: `reports/${job.applicationId}/repair-tirion-alternative.json` };
  s.events[3]!.result = "completed";
  const stages = [["review", "started"], ["scout", "reserved"], ["reviewer", "reserved"], ["review", "completed"],
    ["primary", "started"], ["author", "reserved"], ["verification", "primary"], ["primary", "INCONCLUSIVE"],
    ["alternative", "started"], ["reviewer", "reserved"], ["author", "reserved"], ["verification", "alternative"],
    ["alternative", "VERIFIED"]] as const;
  s.events.splice(4, 0, ...stages.map(([stage, result]) => ({ utc: stamp(1), stage, result, durationMs: 0, jobId: job.id })));
  save(s);
  return { s, job, candidate, alternative: job.alternative, last: 3 + stages.length };
}

test("verified case is linked to the offered mutation; absent matrices remain absent", t => {
  const { s, job, candidate, alternative, last } = verifiedCase(t);
  const d = projectShift(id);
  assert.equal(d.mutations.find(m => m.verified)?.id, candidate);
  assert.equal(d.investigations[0]?.primary?.verdict, "INCONCLUSIVE");
  assert.equal(d.investigations[0]?.alternative?.matrix, null);
  assert.equal(d.workflow.verifiedGaps, 1);
  assert.deepEqual(d.calls, s.calls);
  job.result = alternative.verdict = "INCONCLUSIVE";
  s.events[last]!.result = "INCONCLUSIVE";
  save(s);
  const unresolved = projectShift(id);
  assert.equal(unresolved.workflow.verifiedGaps, 0);
  assert.equal(unresolved.workflow.unresolved, 1);
  assert.equal(unresolved.workflow.outstandingVerifications, 1);
  alternative.candidate = "d".repeat(20);
  save(s);
  assert.throws(() => projectShift(id));
});

function rejects(s: Shift) {
  save(s);
  assert.throws(() => projectShift(id));
}

test("the alternative verdict cannot validate a contradictory primary VERIFIED event", t => {
  const { s } = verifiedCase(t);
  s.events.find(e => e.stage === "primary" && e.result === "INCONCLUSIVE")!.result = "VERIFIED";
  rejects(s);
});

test("the alternative must match its own receipt, not a primary verdict or budget notice", t => {
  const { s, last } = verifiedCase(t);
  for (const result of ["INCONCLUSIVE", "BUDGET_EXHAUSTED"]) {
    s.events[last]!.result = result;
    rejects(s);
  }
});

test("completed audit events require their own starts", t => {
  const s = fixture(t);
  s.events = s.events.filter(e => e.stage !== "audit" || e.result !== "started");
  rejects(s);
});

test("stage starts, reservations and verification markers cannot move across handoffs", t => {
  const { s } = verifiedCase(t);
  const original = structuredClone(s.events);
  for (const [a, b] of [[4, 8], [6, 9], [10, 15], [11, 12], [2, 4], [5, 6], [13, 14]] as const) {
    s.events = structuredClone(original);
    const first = s.events[a]!;
    const second = s.events[b]!;
    s.events[a] = { ...second, utc: first.utc };
    s.events[b] = { ...first, utc: second.utc };
    rejects(s);
  }
  for (const index of [1, 4, 7, 8, 10, 12, 15]) {
    s.events = original.filter((_, i) => i !== index);
    rejects(s);
  }
  s.events = [...original.slice(0, 9), original[8]!, ...original.slice(9)];
  rejects(s);
});

test("recovery retries only the interrupted stage and retains reservations and verification attempts", t => {
  const { s } = verifiedCase(t);
  const original = s.events;
  for (const [start, interrupted] of [[2, 2], [4, 6], [8, 10], [12, 15]] as const) {
    const utc = original[interrupted]!.utc;
    const recovery = { stage: "recovery", result: "running", utc, jobId: null, durationMs: 0 };
    s.restarts = [utc];
    s.events = [...original.slice(0, interrupted + 1), recovery, { ...original[start]!, utc },
      ...original.slice(interrupted >= 10 ? interrupted : interrupted + 1)];
    save(s);
    assert.equal(projectShift(id).workflow.verifiedGaps, 1);
    s.events.splice(interrupted + 2, 1);
    rejects(s);
  }
});

test("a paused shift can resume between jobs, but cannot continue without recovery", t => {
  const s = fixture(t);
  const paused = { utc: stamp(1), stage: "shift", result: "paused", jobId: null, durationMs: 0 };
  s.events.splice(4, 0, paused);
  rejects(s);
  s.events.splice(5, 0, { ...paused, stage: "recovery", result: "running" });
  s.restarts.push(paused.utc);
  save(s);
  assert.equal(projectShift(id).restarts.length, 1);
});

test("budget notice precedes the primary verdict and reserved JSON retries stay paired", t => {
  const { s, job, last } = verifiedCase(t);
  delete job.alternative;
  job.result = "INCONCLUSIVE";
  s.calls = { scout: 2, reviewer: 1, author: 1 };
  s.config.maxModelCalls = 3;
  const reservation = s.events[5]!;
  s.events.splice(12, last - 11);
  s.events.splice(11, 0, { ...reservation, stage: "alternative", result: "BUDGET_EXHAUSTED" });
  s.events.splice(6, 0, { ...reservation, result: "retry_json_validate_failed" }, reservation);
  save(s);
  assert.equal(projectShift(id).jsonRetries, 1);
  s.events[6]!.stage = "reviewer";
  rejects(s);
});

test("a failed review can end before a receipt, but cannot claim a proposal verdict", t => {
  const { s, job, last } = verifiedCase(t);
  delete job.primary;
  delete job.alternative;
  s.calls = { scout: 1, reviewer: 1, author: 0 };
  job.failure = "invalid_context";
  job.result = "REJECTED";
  s.events.splice(8, last - 7);
  s.events[7]!.result = job.failure;
  save(s);
  assert.equal(projectShift(id).events?.[7]?.result, "Failure");
  s.events[7]!.result = "VERIFIED";
  rejects(s);
});

test("a failed alternative uses its own redacted rejection diagnostic, not the job verdict", t => {
  const { s, job, last, alternative } = verifiedCase(t);
  job.result = "REJECTED";
  job.failure = "AUTHOR_TIMEOUT";
  job.alternative = { ...alternative, verdict: job.result, failure: job.failure, checks: 0,
    reference: `reports/${job.applicationId}/rejection-tirion-alternative.json` };
  s.events[last]!.result = job.failure;
  s.events.splice(last - 1, 1);
  save(s);
  assert.equal(projectShift(id).events?.[last - 1]?.result, "Failure");
  s.events[last - 1]!.result = "REJECTED";
  rejects(s);
});

function sonarEvent(s: Shift, result = "PASSED") {
  return { utc: s.updatedAt, stage: "sonar", result, durationMs: 0, jobId: null };
}

function checkedShift(t: TestContext) {
  const s = fixture(t);
  const git = s.gitAtStart!;
  s.quality = { retrievedAt: s.updatedAt, project, git, revisionMatch: true, status: "PASSED", problem: null,
    analysis: { id: "analysis-1", timestamp: stamp(90), revision: git.revision }, gate: { status: "OK", failedConditions: [] },
    metrics: emptyMeasures(), availableMetrics: [] };
  s.events.splice(-1, 0, sonarEvent(s));
  return s;
}

test("offline ledgers cannot contain a Sonar completion event even with a matching report", t => {
  const s = checkedShift(t);
  s.mode = "offline-test";
  const quality = s.quality!;
  delete s.quality;
  rejects(s);
  s.quality = quality;
  rejects(s);
});

test("a Sonar event requires validated embedded evidence, never a post-run supplement", t => {
  const s = checkedShift(t);
  const workflow = workflowEvidence(summary(s), id);
  const post = qualityReport(s.quality!, "post-run", workflow);
  delete s.quality;
  save(s);
  assert.throws(() => projectShift(id, [post]));
  assert.throws(() => projectShift(id));
  writeFileSync(file, JSON.stringify({ ...summary(s), codeQuality: post }));
  assert.throws(() => projectShift(id));
});

test("a valid completion check requires exactly one matching Sonar event at the end", t => {
  const s = checkedShift(t);
  save(s);
  assert.equal(projectShift(id).completion?.quality.status, "PASSED");
  const original = s.events;
  const before = original.slice(0, -2);
  const done = original.at(-1)!;
  const sonar = sonarEvent(s);
  for (const events of [[...before, done], [...before, sonarEvent(s, "FAILED"), done], [...before, sonar, sonar, done],
    [...before.slice(0, -1), sonar, before.at(-1)!, done], [...original, done]]) {
    s.events = events;
    rejects(s);
  }
});

test("quality errors, unavailability and recovery after a persisted Sonar check remain loadable", t => {
  const s = checkedShift(t);
  const quality = s.quality!;
  const sonar = s.events.at(-2)!;
  s.restarts.push(s.updatedAt);
  s.events.splice(-1, 0, { ...sonar, stage: "recovery", result: "running" });
  for (const status of ["FAILED", "UNAVAILABLE", "UNKNOWN"] as const) {
    sonar.result = status;
    s.quality = status === "FAILED" ? { ...quality, status, gate: { status: "ERROR", failedConditions: [] } }
      : { ...quality, status, gate: null, analysis: null, revisionMatch: null,
        problem: status === "UNAVAILABLE" ? "NETWORK" : "INVALID_RESPONSE" };
    save(s);
    const result = projectShift(id);
    assert.equal(result.completion?.quality.status, status);
    assert.equal(result.completion?.readiness, status === "FAILED" ? "BLOCKED" : "NEEDS_REVIEW");
  }
});

test("invalid or incomplete quality evidence cannot substantiate a passing event", t => {
  const s = checkedShift(t);
  const quality = s.quality!;
  s.quality = { ...quality, revisionMatch: false };
  rejects(s);
  s.quality = { ...quality, retrievedAt: stamp(119) };
  rejects(s);
  s.quality = quality;
  save(s);
  rmSync(log);
  assert.throws(() => projectShift(id));
});

test("pre-M6 timelines need no completion report and cannot acquire one from a supplement", t => {
  const s = checkedShift(t);
  delete s.gitAtStart;
  rejects(s);
  const post = qualityReport(s.quality!, "post-run", workflowEvidence(summary(s), id));
  delete s.quality;
  s.events.splice(-2, 1);
  save(s);
  const result = projectShift(id, [post]);
  assert.equal(result.completion, null);
  assert.equal(result.supplement?.quality.status, "PASSED");
  assert.equal(result.supplement?.readiness, "NEEDS_REVIEW");
  assert.equal(result.events?.some(e => e.stage === "sonar"), false);
});

test("atomic projection excludes sensitive free text and never modifies its inputs", t => {
  const s = fixture(t);
  const note = "<script>private_prompt</script> Authorization: Bearer unsafe";
  writeFileSync(file, JSON.stringify({ ...summary(s), recommendations: [note], prompt: note }));
  const inputs = () => [file, log].map(name => [readFileSync(name), statSync(name).mtimeMs]);
  const before = inputs();
  const result = publish([id]);
  const text = readFileSync(output, "utf8");
  assert.deepEqual(JSON.parse(text), result);
  assert.doesNotMatch(text, /script|prompt|Bearer|Authorization|snapshot|\.omega|\.env|private/i);
  assert.deepEqual(inputs(), before);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync("dashboard/snapshots"), ["evidence.json"]);
  assert.throws(() => publish(["b".repeat(32)]));
  assert.equal(readFileSync(output, "utf8"), text);
});

test("symlinks, permissive files, oversized reads and traversal are rejected", t => {
  fixture(t);
  assert.throws(() => readText(file, 10));
  assert.throws(() => readText(`${dir}/../summary.json`, 10));
  chmodSync(file, 0o666);
  assert.throws(() => projectShift(id));
  rmSync(file);
  symlinkSync("events.jsonl", file);
  assert.throws(() => projectShift(id));
  symlinkSync(id, `runs/nightshift/${"b".repeat(32)}`);
  assert.throws(() => readText(`runs/nightshift/${"b".repeat(32)}/events.jsonl`, 10000));
  symlinkSync("../runs", "dashboard/snapshots");
  assert.throws(() => publish([]));
  assert.deepEqual(readdirSync("runs"), ["nightshift"]);
});

test("loopback handler never dispatches arbitrary paths, origins or writes", t => {
  workspace(t);
  const host = "127.0.0.1:5173";
  const request = { headers: { host }, method: "GET", url: "/evidence.json" };
  assert.deepEqual(serve(request, "{}"), { status: 200, mime: "application/json", text: "{}" });
  assert.equal(serve({ ...request, url: "/favicon.ico" }, "{}").mime, "image/svg+xml");
  for (const url of ["/.env", "/@fs/README.md", "/.omega/", "/runs/", "/reports/", "/assets/../main.tsx",
    "/assets/%2e%2e/private.js", "/assets/index.js.map", "/evidence.json?shift=1", "/package.json"]) {
    assert.deepEqual(serve({ ...request, url }, "{}"), { status: 404 });
  }
  for (const override of [{ method: "POST" }, { headers: { host: "different" } }, { headers: { host, origin: "null" } }]) {
    assert.deepEqual(serve({ ...request, ...override }, "{}"), { status: 403 });
  }
  mkdirSync("dashboard/ui/dist/assets", { recursive: true });
  writeFileSync("dashboard/ui/dist/index.html", "page");
  symlinkSync("../index.html", "dashboard/ui/dist/assets/link.js");
  assert.equal(serve({ ...request, url: "/" }, "{}").text, "page");
  assert.deepEqual(serve({ ...request, url: `/?shift=${id}` }, "{}"), { status: 200, mime: "text/html", text: "page" });
  for (const url of [`/?shift=${id}&file=secret`, "/?shift=../runs", `/?shift=${id}/summary.json`, "/?shift="]) {
    assert.equal(serve({ ...request, url }, "{}").status, 404);
  }
  assert.equal(serve({ ...request, url: "/assets/link.js" }, "{}").status, 404);
});

test("reviewed overnight artifact matches every original execution log entry in order", () => {
  const archive: Snapshot = JSON.parse(judgeEvidence());
  const [shift] = archive.shifts;
  assert.ok(shift?.events);
  const shiftId = "f662dddd75326b8297ffcca6efd45591";
  const raw = readText(`runs/nightshift/${shiftId}/events.jsonl`, 1_000_000);
  assert.equal(createHash("sha256").update(raw).digest("hex"),
    "0300973ff5729775afdeddc759944832f4a1eaf4ecfff0b478a7c4651aca30b3");
  const lines = raw.trimEnd().split("\n");
  assert.equal(lines.length, shift.events.length);
  for (const [index, event] of shift.events.entries()) {
    assert.deepEqual(JSON.parse(lines[index]!), { shift_id: shiftId, mode: shift.mode, ...event });
  }
  for (const role of ["scout", "reviewer", "author"] as const) {
    assert.equal(shift.events.filter(e => e.stage === role && e.result === "reserved").length, shift.calls[role]);
  }
});

test("reviewed overnight artifact reconciles jobs, observations, both matrices and saved quality offline", () => {
  const archive: Snapshot = JSON.parse(judgeEvidence());
  assert.equal(archive.version, 1);
  assert.equal(archive.rejected, 0);
  assert.equal(archive.shifts.length, 1);
  const [shift] = archive.shifts;
  assert.ok(shift?.events && shift.supplement);
  assert.equal(shift.workflow.shiftId, "f662dddd75326b8297ffcca6efd45591");
  assert.equal(shift.workflow.complete, true);
  assert.equal(shift.events.at(-1)?.result, "completed");
  assert.equal(shift.events.reduce((ms, e) => ms + e.durationMs, 0), shift.operatingMs);
  assert.equal(shift.events.length, 1309);
  const audits = shift.events.filter(e => e.stage === "audit" && e.result !== "started");
  const trials = shift.mutations.flatMap(m => m.history);
  assert.equal(shift.completed, 259);
  assert.equal(audits.length, shift.completed);
  assert.deepEqual(new Set(audits.map(e => e.jobId)), new Set(trials.map(o => o.jobId)));
  assert.equal(new Set(trials.map(o => o.jobId)).size, shift.completed);
  assert.equal(new Set(shift.mutations.map(m => m.id)).size, 59);
  assert.equal(trials.length, 2183);
  assert.equal(trials.filter(o => o.classification === "INCONCLUSIVE").length, 1480);
  const survivors = shift.mutations.filter(m => m.history.some(o => o.classification === "SURVIVED"));
  assert.equal(survivors.length, 14);
  assert.equal(survivors.filter(m => !m.verified).length, shift.workflow.unresolved);
  const [investigation] = shift.investigations;
  assert.ok(investigation?.primary?.matrix && investigation.alternative?.matrix);
  assert.deepEqual(survivors.filter(m => m.verified).map(m => m.id), [investigation.mutationId]);
  assert.equal(investigation.mutationId, "11a0af6ebf7e836999dc");
  assert.equal(investigation.primary.verdict, "INCONCLUSIVE");
  assert.equal(investigation.alternative.verdict, "VERIFIED");
  for (const matrix of [investigation.primary.matrix, investigation.alternative.matrix]) {
    assert.equal(matrix.length, 18);
    assert.equal(new Set(matrix.map(row => `${row.repetition}:${row.run}`)).size, 18);
    for (const row of matrix) assert.equal(row.matches, row.outcome === row.expected);
  }
  assert.equal(investigation.primary.matrix.filter(row => row.matches).length, 12);
  assert.ok(investigation.alternative.matrix.every(row => row.matches));
  assert.equal(shift.completion, null);
  assert.equal(shift.workflow.revision, null);
  assert.equal(shift.supplement.readiness, "NEEDS_REVIEW");
  assert.deepEqual(qualityFor(shift.workflow, null, [shift.supplement]).supplement, shift.supplement);
});

test("judge evidence is isolated from local runs and rejects missing, changed or linked copies", t => {
  const reviewed = judgeEvidence();
  fixture(t);
  mkdirSync("docs");
  const archive = "docs/overnight.json";
  assert.throws(judgeEvidence);
  writeFileSync(archive, reviewed);
  assert.equal(judgeEvidence(), reviewed);
  assert.equal(snapshot().shifts[0]?.workflow.shiftId, id);
  writeFileSync(archive, reviewed.replace("INCONCLUSIVE", "VERIFIED"));
  assert.throws(judgeEvidence, /checksum mismatch/);
  rmSync(archive);
  symlinkSync(`../${file}`, archive);
  assert.throws(judgeEvidence, /Unsafe file/);
});

test("target and stage filters list distinct names alphabetically without reordering evidence", () => {
  const targets = Object.freeze(["regression", "omega_reports", "isolation", "regression", "policies"]);
  const stages = Object.freeze(["start", "audit", "reviewer", "review", "audit", "alternative"]);
  assert.deepEqual(sortedFilterOptions(targets), ["isolation", "omega_reports", "policies", "regression"]);
  assert.deepEqual(sortedFilterOptions(stages), ["alternative", "audit", "review", "reviewer", "start"]);
  assert.deepEqual(sortedFilterOptions([]), []);
});

test("format durations and exclude inconclusive observations from score denominators", () => {
  assert.equal(duration(999), "999 ms");
  assert.equal(duration(61000), "1m 1s");
  assert.equal(duration(7260000), "2h 1m");
  assert.equal(detection({ detected: 0, survived: 0, inconclusive: 7 }), null);
  assert.equal(detection({ detected: 3, survived: 1, inconclusive: 7 }), 75);
});

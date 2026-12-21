import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { nextSurvivor, parseStart } from "../agents/nightshift.ts";
import { newId, type Shift, type ShiftEvent } from "../agents/nightshiftStorage.ts";
import type { summary } from "../agents/nightshiftReport.ts";

function options(duration = 1, models = 3, authors = 2) {
  return ["--duration-minutes", String(duration), "--interval-minutes", "1", "--author", "tirion",
    "--max-model-calls", String(models), "--max-author-calls", String(authors)];
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "falsegreen-nightshift-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["engine", "integrations"]) {
    cpSync(name, join(root, name), { recursive: true, filter: path => path === name || path.endsWith(".py") });
  }
  mkdirSync(join(root, "tests"));
  for (const file of ["test_isolation.py", "test_policies.py", "test_scoring.py", "test_mutations.py",
    "test_verification.py", "test_regression.py", "test_omega_reports.py"]) {
    copyFileSync(join("tests", file), join(root, "tests", file));
  }
  const id = newId();
  const dir = join(root, ".omega", "nightshift", id);
  const reports = join(root, "runs", "nightshift", id);
  const privateFile = join(dir, "state.json");
  function invoke(scenario: string, args: string[] = []) {
    const child = spawnSync(process.execPath, [resolve("tests/nightshift.harness.ts"), id, scenario, ...args], {
      cwd: root, encoding: "utf8", timeout: 100_000,
      env: { PATH: "/usr/bin:/bin", OMEGA_API_KEY: "offline-only-marker",
        OMEGA_MODEL: scenario.startsWith("groq") ? "qwen/qwen3.8-27b" : "fixture",
        OMEGA_BASE_URL: scenario.startsWith("groq") ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1" },
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /offline-only-marker|SCOUT_PRIVATE|WORKER_PRIVATE/);
    return child;
  }
  function report(): ReturnType<typeof summary> {
    for (const file of ["events.jsonl", "summary.json", "morning-report.md"]) {
      assert.doesNotMatch(readFileSync(join(reports, file), "utf8"),
        /SCOUT_PRIVATE|WORKER_PRIVATE|REVIEWER_PRIVATE|offline-only-marker|def test_|graphFingerprint|"messages"/);
    }
    return JSON.parse(readFileSync(join(reports, "summary.json"), "utf8"));
  }
  const state = (): Shift => JSON.parse(readFileSync(privateFile, "utf8")).state;
  const events = (): ShiftEvent[] => readFileSync(join(reports, "events.jsonl"), "utf8").trim()
    .split("\n").map(line => JSON.parse(line));
  return { root, id, dir, reports, privateFile, invoke, report, state, events };
}

test("strict option parsing admits only catalog names, integers and the supervised author", () => {
  assert.deepEqual(parseStart([...options(), "--include", "scoring"]).targets, ["isolation", "policies", "scoring"]);
  for (const args of [[], options(0), options(1, -1), options(1, 1, 1001), options(1441),
    [...options(), "--include", "../engine/scoring.py"], [...options(), "--include", "isolation"],
    [...options(), "--duration-minutes", "2"], [...options(), "--command", "echo"],
    options().map(v => v === "tirion" ? "scripted" : v), options().map(v => v === "1" ? "1.5" : v)]) {
    assert.throws(() => parseStart(args));
  }
});

test("one Scout opportunity per distinct candidate, independent of report ordering", () => {
  const jobs = [{ offered: ["first"] }];
  assert.equal(nextSurvivor(["first", "second"], jobs), "second");
  assert.equal(nextSurvivor(["second", "first"], jobs), "second");
  jobs.push({ offered: ["second"] });
  assert.equal(nextSurvivor(["second", "first"], jobs), undefined);
});

test("expanded catalog completes real isolated audits without routing unsupported survivors to agents", t => {
  const f = project(t);
  const extra = ["verification", "mutations", "scoring", "regression", "omega_reports"];
  const child = f.invoke("insufficient", [...options(), ...extra.flatMap(name => ["--include", name])]);
  assert.equal(child.status, 0, child.stderr);
  const s = f.report();
  assert.equal(s.audits, 7);
  assert.equal(s.failures.length, 0);
  assert.deepEqual(s.calls, { scout: 1, reviewer: 1, author: 0 });
  for (const job of s.jobs.slice(2)) {
    assert.equal(job.result, "DETERMINISTIC_ONLY");
    assert.equal(job.audit?.baseline, "PASSED");
    assert.ok(job.audit!.trials.length > 0);
    assert.deepEqual(job.offered, []);
  }
  assert.equal(s.coverage.unique, s.coverage.trials);
  assert.equal(s.coverage.repeated, 0);
});

test("offline shift runs real matrices and alternative, deduplicates observations and reopens completed state", t => {
  const f = project(t);
  const first = f.invoke("alternative", [...options(2), "--include", "scoring"]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, new RegExp(`shift_id=${f.id}\\npid=\\d+`));
  const s = f.report();
  assert.equal(s.mode, "offline-test");
  assert.equal(s.status, "completed");
  assert.equal(s.completed, 6);
  assert.equal(new Set(s.jobs.map(j => j.id)).size, 6);
  assert.deepEqual(s.calls, { scout: 1, reviewer: 2, author: 2 });
  assert.equal(s.jobs[0]!.primary?.verdict, "INCONCLUSIVE");
  assert.equal(s.jobs[0]!.primary?.checks, 18);
  assert.equal(s.jobs[0]!.alternative?.verdict, "VERIFIED");
  assert.equal(s.jobs[0]!.alternative?.checks, 18);
  assert.equal(s.jobs[1]!.result, "NO_CANDIDATE");
  assert.equal(s.jobs[2]!.result, "DETERMINISTIC_ONLY");
  assert.equal(s.jobs[3]!.result, "ALREADY_OBSERVED");
  assert.equal(s.verified.length, 1);
  assert.equal(s.coverage.unique, s.coverage.repeated);
  assert.equal(s.coverage.trials, s.coverage.unique * 2);
  assert.deepEqual(s.verifiedMutations, [s.jobs[0]!.alternative!.candidate]);
  assert.equal(s.unresolved.length, 0);
  const markdown = readFileSync(join(f.reports, "morning-report.md"), "utf8");
  assert.match(markdown, /Executive summary/);
  assert.match(markdown, /Recommended next actions/);
  assert.match(markdown, /INCONCLUSIVE \| VERIFIED/);
  assert.ok(markdown.includes(s.jobs[0]!.alternative!.reference));
  assert.equal(f.invoke("error").status, 0);
  assert.deepEqual(f.report(), s);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(statSync(f.privateFile).mode & 0o777, 0o600);
  assert.ok(!readdirSync(f.dir).some(name => name.endsWith(".tmp")));
  assert.ok(f.events().every(e => Number.isFinite(Date.parse(e.utc)) && e.durationMs >= 0));
  const status = spawnSync(process.execPath, [resolve("agents/nightshift.ts"), "status", f.id], {
    cwd: f.root, encoding: "utf8", env: { PATH: "/usr/bin:/bin" },
  });
  assert.equal(status.status, 0);
  assert.deepEqual(JSON.parse(status.stdout), s);
});

test("SIGKILL after completed work resumes the same shift without repeating its jobs, reservations or evidence", t => {
  const f = project(t);
  const killed = f.invoke("kill-after-round", options(2));
  assert.equal(killed.signal, "SIGKILL");
  const before = f.report();
  assert.equal(before.completed, 2);
  assert.equal(before.operatingMs, 30_000);
  const primary = before.jobs[0]!.primary!;
  assert.equal(primary.verdict, "VERIFIED");
  const path = join(f.root, primary.reference);
  const evidence = readFileSync(path);
  const calls = readFileSync(join(f.root, "calls.jsonl"));
  const resumed = f.invoke("error");
  assert.equal(resumed.status, 0);
  const after = f.report();
  assert.equal(after.shift_id, f.id);
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.restarts.length, 1);
  assert.equal(after.operatingMs, 120_000);
  assert.equal(after.completed, 4);
  assert.deepEqual(after.jobs.slice(0, 2), before.jobs);
  assert.deepEqual(after.calls, before.calls);
  assert.deepEqual(readFileSync(path), evidence);
  assert.deepEqual(readFileSync(join(f.root, "calls.jsonl")), calls);
  assert.equal(f.events().filter(e => e.stage === "audit" && e.result === "started").length, 4);
  assert.equal(f.events().filter(e => e.stage === "recovery").length, 1);
  assert.ok(readFileSync(join(f.reports, "morning-report.md"), "utf8").includes(after.restarts[0]!));
});

test("SIGKILL during Reviewer preserves the bound application, audit, Scout and call reservations", t => {
  const f = project(t);
  const child = f.invoke("crash", options());
  assert.equal(child.signal, "SIGKILL");
  const interrupted = f.state();
  assert.equal(interrupted.jobs[0]!.stage, "review");
  assert.deepEqual(interrupted.calls, { scout: 1, reviewer: 1, author: 0 });
  const { reportId, applicationId } = interrupted.jobs[0]!;
  const evidence = join(f.root, "runs", reportId, "summary.json");
  const before = readFileSync(evidence);
  assert.equal(f.invoke("normal").status, 0);
  const recovered = f.report();
  assert.deepEqual(recovered.calls, { scout: 1, reviewer: 2, author: 1 });
  assert.equal(recovered.jobs[0]!.applicationId, applicationId);
  assert.equal(recovered.jobs[0]!.primary?.verdict, "VERIFIED");
  assert.equal(recovered.restarts.length, 1);
  assert.deepEqual(readFileSync(evidence), before);
  assert.equal(f.events().filter(e => e.jobId === interrupted.jobs[0]!.id && e.stage === "audit").length, 2);
});

test("Groq recovery respects the shift limit and leaves deterministic observations running", t => {
  for (const limit of [2, 3]) {
    const f = project(t);
    assert.equal(f.invoke("groq-scout", options(1, limit)).status, 0);
    const s = f.report();
    assert.equal(s.audits, 2);
    assert.equal(s.calls.scout, limit === 2 ? 1 : 2);
    assert.equal(s.calls.reviewer, limit === 2 ? 0 : 1);
    assert.equal(s.jobs[0]!.result, limit === 2 ? "REJECTED" : "VERIFIED");
    assert.equal(f.events().filter(e => e.result === "retry_json_validate_failed").length, limit - 2);
  }
});

test("persistent model limit blocks an uncertain retry; no later cycle purchases another call", t => {
  const f = project(t);
  assert.equal(f.invoke("crash", options(2, 2, 1)).signal, "SIGKILL");
  assert.equal(f.invoke("normal").status, 0);
  const s = f.report();
  assert.equal(s.modelCalls, 2);
  assert.equal(s.authorCalls, 0);
  assert.equal(s.audits, 4);
  assert.equal(s.jobs[0]!.result, "REJECTED");
  assert.equal(readFileSync(join(f.root, "calls.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("offline time never advances the schedule; writer lock, stale state and corrupt state fail closed", t => {
  const f = project(t);
  assert.equal(f.invoke("pause", options(2, 0, 0)).status, 0);
  const paused = f.report();
  assert.equal(paused.status, "paused");
  assert.equal(paused.operatingMs, 30_000);
  assert.equal(paused.idleMs, 30_000);
  assert.equal(paused.audits, 2);
  assert.equal(paused.jobs[0]!.result, "BUDGET_EXHAUSTED");
  assert.equal(f.invoke("contend").status, 1);
  assert.deepEqual(f.report(), paused);
  assert.equal(f.invoke("crash-idle").signal, "SIGKILL");
  assert.equal(f.state().operatingMs, 30_000);
  assert.equal(f.invoke("pause").status, 0);
  assert.equal(f.report().operatingMs, 60_000);
  assert.equal(f.report().audits, 2);
  writeFileSync(join(f.root, "tests", "new.py"), "pass\n");
  assert.match(f.invoke("normal").stdout, /status=stale/);
  assert.equal(f.report().audits, 2);
  assert.equal(f.report().modelCalls, 0);
  const data = JSON.parse(readFileSync(f.privateFile, "utf8"));
  data.state.config.maxModelCalls++;
  writeFileSync(f.privateFile, JSON.stringify(data));
  assert.equal(f.invoke("normal").status, 1);
  rmSync(f.privateFile);
  symlinkSync(join(f.reports, "summary.json"), f.privateFile);
  assert.equal(f.invoke("normal").status, 1);
});

for (const [scenario, reason, models, authors] of [
  ["http", /rate_limit_exceeded/, 1, 0], ["author-fail", /AUTHOR_FAILED/, 2, 1],
  ["insufficient", /NO_CANDIDATE/, 2, 0],
] as const) {
  test(`terminal ${scenario} is sanitized and does not stop deterministic audits`, t => {
    const f = project(t);
    assert.equal(f.invoke(scenario, options()).status, 0);
    const s = f.report();
    assert.equal(s.audits, 2);
    assert.equal(s.modelCalls, models);
    assert.equal(s.authorCalls, authors);
    assert.match(s.jobs[0]!.failure ?? s.jobs[0]!.result!, reason);
    assert.equal(s.verified.length, 0);
  });
}

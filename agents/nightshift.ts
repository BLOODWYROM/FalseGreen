import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { scheduledReview } from "./cli.ts";
import { checkout, liveQuality } from "../integrations/sonarGit.ts";
import { reviewReport } from "./contracts.ts";
import { Diagnostic } from "./diagnostics.ts";
import { runAdapter } from "./python.ts";
import { repair } from "./repair.ts";
import type { Worker } from "./author.ts";
import { morning, summary } from "./nightshiftReport.ts";
import {
  catalog, digest, exclusive, jobId, loadShift, newId, persist, shiftDirectory, validId, validateConfig,
  type Audit, type Call, type Config, type Job, type Shift, type Target,
} from "./nightshiftStorage.ts";

const minute = 60_000;
const fields = ["--duration-minutes", "--interval-minutes", "--author", "--max-model-calls", "--max-author-calls"];

export function parseStart(args: string[]): Config {
  const options = new Map<string, string>();
  const targets: Target[] = ["isolation", "policies"];
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (!value) throw new Error("Missing option");
    if (flag === "--include") {
      const target = catalog.find(name => name === value);
      if (!target || targets.includes(target)) throw new Error("Invalid audit target");
      targets.push(target);
    } else {
      if (!fields.includes(flag) || options.has(flag)
          || (flag === "--author" ? value !== "tirion" : !/^(0|[1-9]\d*)$/.test(value))) {
        throw new Error("Invalid option");
      }
      options.set(flag, value);
    }
  }
  if (fields.some(key => !options.has(key))) throw new Error("Missing required option");
  const config = {
    targets, durationMinutes: Number(options.get("--duration-minutes")),
    intervalMinutes: Number(options.get("--interval-minutes")),
    maxModelCalls: Number(options.get("--max-model-calls")), maxAuthorCalls: Number(options.get("--max-author-calls")),
  };
  validateConfig(config);
  return config;
}

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };
const realClock: Clock = { now: () => performance.now(), sleep: async ms => { await delay(ms); } };
const utc = () => new Date().toISOString();

function snapshot() {
  const pythonSnapshot = runAdapter("integrations.nightshift", ["snapshot"], 15_000).trim();
  if (!/^[a-f0-9]{64}$/.test(pythonSnapshot)) throw new Error("Invalid source identity");
  const modules = ["cli", "team", "contracts", "python", "alternative", "author", "repair", "repairReport",
    "diagnostics", "storage", "nightshift", "nightshiftStorage", "nightshiftReport", "qualityReport",
    "workflowEvidence", "../integrations/sonarCloud", "../integrations/sonarGit", "../integrations/sonarPayload"];
  const sources = modules.map(name => readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8"));
  return { pythonSnapshot, snapshot: digest([pythonSnapshot, ...sources]) };
}

function initial(id: string, config: Config, mode: Shift["mode"]): Shift {
  validateConfig(config);
  const startedAt = utc();
  return {
    ...snapshot(), id, config, mode, startedAt, updatedAt: startedAt, pid: process.pid, status: "running",
    ...(mode === "live" ? { gitAtStart: checkout() } : {}),
    operatingMs: 0, idleMs: 0, auditMs: 0, agentMs: 0, round: 0, nextDueMs: 0,
    jobs: [], events: [], restarts: [], calls: { scout: 0, reviewer: 0, author: 0 },
  };
}

function enqueue(s: Shift) {
  s.round++;
  s.nextDueMs = s.operatingMs + s.config.intervalMinutes * minute;
  for (const target of s.config.targets) {
    s.jobs.push({ id: jobId(s, s.round, target), round: s.round, target, snapshot: s.snapshot,
      scheduledAt: utc(), stage: "audit", reportId: newId(), applicationId: newId(), candidates: [], offered: [], changes: [] });
  }
}

function audit(s: Shift, job: Job, replay: boolean): Audit {
  const receipt: Audit = JSON.parse(runAdapter("integrations.nightshift",
    [replay ? "replay" : "audit", job.target, job.reportId, s.pythonSnapshot], 65_000));
  if (replay && digest(receipt) !== digest(job.audit)) throw new Error("Stale audit");
  return receipt;
}

function finish(job: Job, result: string, failure?: string) {
  job.stage = "done";
  job.result = result;
  if (failure) job.failure = failure;
  job.completedAt = utc();
}

export function nextSurvivor(candidates: string[], jobs: Pick<Job, "offered">[]) {
  const seen = new Set(jobs.flatMap(j => j.offered));
  return candidates.find(id => !seen.has(id));
}

function planReview(s: Shift, job: Job, a: Audit) {
  job.audit = a;
  const previous = s.jobs.findLast(j => j.target === job.target && j.round < job.round && j.audit)?.audit;
  if (previous) {
    if (previous.baseline !== a.baseline) job.changes.push("baseline");
    const ids = new Set([...previous.trials, ...a.trials].map(t => t.id));
    for (const id of ids) {
      const prior = previous.trials.find(t => t.id === id);
      const current = a.trials.find(t => t.id === id);
      if (prior?.outcome !== current?.outcome || prior?.classification !== current?.classification) job.changes.push(id);
    }
  }
  if (a.status !== "COMPLETED") return finish(job, a.status, a.status);
  if (job.target !== "isolation" && job.target !== "policies") return finish(job, "DETERMINISTIC_ONLY");
  const { rows, digest: identity } = reviewReport(job.reportId);
  if (identity !== a.digest) throw new Error("Report mismatch");
  job.candidates = rows.map(row => row.mutation_id);
  if (!rows.length) return finish(job, "NO_CANDIDATE");
  // One application can select only one mutation. Offer one fresh survivor per
  // observation, leaving the others eligible if they survive a later round.
  const unseen = nextSurvivor(job.candidates, s.jobs);
  if (!unseen) return finish(job, "ALREADY_OBSERVED");
  if (s.calls.scout + s.calls.reviewer + 2 > s.config.maxModelCalls || s.calls.author >= s.config.maxAuthorCalls) {
    return finish(job, "BUDGET_EXHAUSTED");
  }
  job.offered = [unseen];
  job.stage = "review";
}

class StorageFailure extends Error {}
class Stale extends Error {}

function requireSnapshot(state: Shift) {
  try {
    if (snapshot().snapshot === state.snapshot) return;
  } catch {
    // A deleted or newly excluded selection is not safe to resume either.
  }
  throw new Stale();
}

// Only monotonic deltas inside this process count. The anchor is never restored
// from a wall timestamp, even if resume happens days after the last checkpoint.
class Session {
  readonly state: Shift;
  readonly dir: string;
  readonly clock: Clock;
  private tick: number;
  private bucket: "idleMs" | "auditMs" | "agentMs" | undefined;

  constructor(state: Shift, dir: string, clock: Clock) {
    this.state = state;
    this.dir = dir;
    this.clock = clock;
    this.tick = clock.now();
  }

  record(stage: string, result: string, job?: Job, project = false) {
    const s = this.state;
    const now = this.clock.now();
    const durationMs = Math.max(0, Math.round(now - this.tick));
    this.tick = now;
    s.operatingMs += durationMs;
    if (this.bucket) s[this.bucket] += durationMs;
    s.updatedAt = utc();
    s.events.push({ utc: s.updatedAt, stage, result, durationMs, jobId: job?.id ?? null });
    try {
      persist(this.dir, s);
      if (project) morning(s);
    } catch {
      throw new StorageFailure();
    }
  }

  async idle(ms: number) {
    this.bucket = "idleMs";
    await this.clock.sleep(Math.min(ms, 30_000));
    this.record("idle", "scheduled_wait", undefined, true);
    this.bucket = undefined;
  }

  reserve(job: Job, role: Call, retry = false) {
    const { calls, config, events } = this.state;
    // A shift reservation can outlive an interrupted application-state write.
    const consumed = events.filter(e => e.jobId === job.id && e.stage === role && e.result === "reserved").length;
    if (retry) {
      // A Scout recovery must leave enough capacity for the first Reviewer request.
      if (consumed >= 2 || config.maxModelCalls - calls.scout - calls.reviewer < (role === "scout" ? 2 : 1)) return false;
      events.push({ utc: utc(), stage: role, jobId: job.id, result: "retry_json_validate_failed", durationMs: 0 });
    }
    if (consumed >= 2) throw new Diagnostic("workflow", "budget_exhausted");
    if (role === "author" ? calls.author >= config.maxAuthorCalls
      : calls.scout + calls.reviewer >= config.maxModelCalls) {
      throw new Diagnostic("workflow", "budget_exhausted");
    }
    calls[role]++;
    // A killed supervisor cannot be assumed to have stopped the external CLI.
    // Its 90s deadline is shorter than this conservative restart fence.
    if (role === "author") this.state.authorUntil = Date.now() + 100_000;
    this.record(role, "reserved", job);
    return true;
  }

  async step(job: Job, worker: Worker) {
    const s = this.state;
    const stage = job.stage;
    this.record(stage, "started", job, true);
    this.bucket = stage === "audit" ? "auditMs" : "agentMs";
    try {
      requireSnapshot(s);
      if (stage === "audit") planReview(s, job, audit(s, job, false));
      else await this.agentStep(job, worker);
    } catch (error) {
      if (error instanceof StorageFailure || error instanceof Stale) throw error;
      requireSnapshot(s);
      const reason = error instanceof Diagnostic ? error.detail
        : (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "TIMEOUT" : `${stage}_failed`;
      finish(job, "REJECTED", reason);
    }
    delete s.authorUntil;
    this.record(stage, job.failure ?? job.result ?? job.primary?.verdict ?? "completed", job, true);
    this.bucket = undefined;
  }

  private async agentStep(job: Job, worker: Worker) {
    const s = this.state;
    const reserve = (role: Call, retry = false) => this.reserve(job, role, retry);
    const a = audit(s, job, true);
    if (job.stage === "review") {
      const eligible = await scheduledReview(job.applicationId, job.reportId, a.digest, job.offered, reserve);
      if (!eligible) return finish(job, "NO_CANDIDATE");
      job.stage = "primary";
      return;
    }
    const alternative = job.stage === "alternative";
    const receipt = await repair(job.applicationId, worker, alternative, {
      snapshot: s.pythonSnapshot, reserve,
      verifying: () => {
        delete s.authorUntil;
        this.record("verification", alternative ? "alternative" : "primary", job);
      },
    });
    job[alternative ? "alternative" : "primary"] = receipt;
    if (receipt.canRetry) {
      if (s.calls.author < s.config.maxAuthorCalls && s.calls.scout + s.calls.reviewer < s.config.maxModelCalls) {
        job.stage = "alternative";
        return;
      }
      this.record("alternative", "BUDGET_EXHAUSTED", job);
    }
    finish(job, receipt.verdict, receipt.failure ?? undefined);
  }
}

async function schedule(session: Session, worker: Worker, signal: AbortSignal) {
  const s = session.state;
  const end = s.config.durationMinutes * minute;
  try {
    requireSnapshot(s);
    while (!signal.aborted) {
      const job = s.jobs.find(j => j.stage !== "done");
      // Never start a new round past the horizon. Drain an admitted round so a
      // final observation isn't left with a half-verified candidate.
      if (job) {
        await session.step(job, worker);
      } else if (s.operatingMs >= end) {
        // One read at completion for new live shifts only. Never fetch on status,
        // re-render, offline tests, or recovery of a pre-M6 checkpoint.
        if (s.gitAtStart && s.mode === "live" && !s.quality) {
          s.quality = await liveQuality();
          session.record("sonar", s.quality.status);
        }
        s.status = "completed";
        session.record("shift", s.status, undefined, true);
        return;
      } else if (s.operatingMs >= s.nextDueMs) {
        enqueue(s);
        session.record("schedule", "queued", undefined, true);
      } else {
        await session.idle(Math.min(end, s.nextDueMs) - s.operatingMs);
      }
    }
    s.status = "paused";
  } catch (error) {
    if (!(error instanceof Stale)) throw error;
    s.status = "stale";
  }
  session.record("shift", s.status, undefined, true);
}

export async function runShift(id: string, config: Config | undefined, signal: AbortSignal,
  worker: Worker, clock: Clock = realClock) {
  const mode = worker.mode === "scripted" ? "offline-test" : "live";
  if (mode === "live" && (clock !== realClock || realpathSync(".") !== fileURLToPath(new URL("..", import.meta.url)).slice(0, -1))) {
    throw new Error("Run from the trusted checkout");
  }
  const dir = shiftDirectory(id, !!config);
  return exclusive(dir, async () => {
    const state = config ? initial(id, config, mode) : loadShift(id);
    if (state.mode !== mode) throw new Error("Shift mode mismatch");
    if (state.status === "completed" || state.status === "stale") {
      morning(state);
      return state;
    }
    if (state.authorUntil && state.authorUntil > Date.now()) {
      const remaining = state.authorUntil - Date.now();
      if (remaining > 100_000) throw new Error("Invalid author reservation");
      console.log(`shift_id=${id}\npid=${process.pid}\nstatus=waiting_for_prior_author`);
      await delay(remaining, undefined, { signal });
    }
    const session = new Session(state, dir, clock);
    state.status = "running";
    state.pid = process.pid;
    if (!config) state.restarts.push(utc());
    session.record(config ? "start" : "recovery", "running", undefined, true);
    console.log(`shift_id=${id}\npid=${process.pid}`);
    await schedule(session, worker.mode === "tirion" ? { mode: "tirion", unattended: true } : worker, signal);
    return state;
  });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = command === "start" ? parseStart(args) : undefined;
  const id = config ? newId() : args[0];
  if (!id || !validId(id) || (!config && (args.length !== 1 || !["status", "resume"].includes(command ?? "")))) {
    throw new Error("Invalid arguments");
  }
  if (command === "status") {
    console.log(JSON.stringify(summary(loadShift(id)), null, 2));
    return;
  }
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const state = await runShift(id, config, controller.signal, { mode: "tirion" });
  console.log(`status=${state.status} report=runs/nightshift/${id}/morning-report.md`);
  if (state.status === "stale") process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error("Night shift unavailable: check arguments, trusted checkout, private state and active workers.");
    process.exitCode = 1;
  }
}

import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AgentWorkflowRunner } from "@future-agi/omega-core";
import { reviewReport } from "./contracts.ts";
import { repair } from "./repair.ts";
import { Diagnostic } from "./diagnostics.ts";
import { claim, directory, readPrivate, restore, save, type State } from "./storage.ts";
import { createTeam, scoutStep, team } from "./team.ts";

type Reservation = (role: "scout" | "reviewer", retry?: boolean) => boolean;

async function execute(dir: string, state: State, pause: boolean, reserve?: Reservation,
  rows = state.rows) {
  const { runId, decisions, calls, checkpoint } = state;
  if (!rows.length) {
    state.status = "no-candidate";
    save(dir, state, state.status);
    return;
  }
  const pending = decisions.scout ? "reviewer" : "scout";
  if (!decisions[pending] && calls[pending] >= 2) throw new Diagnostic("workflow", "budget_exhausted");
  // Omega may return a failed result instead of throwing the provider's error. Keep
  // only this invocation's safe diagnostic; never parse or print checkpoint errors.
  let failure: Diagnostic | undefined;
  const app = createTeam(rows, decisions, (role, event) => {
    if (event instanceof Diagnostic) {
      event.agent = role;
      failure = event;
      save(dir, state, `${role}.failed ${event.detail}`);
      return;
    }
    if (event === "calling") {
      if (calls[role] >= 2) throw new Diagnostic("workflow", "budget_exhausted");
      reserve?.(role);
      calls[role]++;
    }
    save(dir, state, `${role}.${event}`);
  }, role => {
    if (calls[role] >= 2 || (reserve && !reserve(role, true))) return false;
    calls[role]++;
    save(dir, state, `${role}.retry json_validate_failed`);
    return true;
  });
  state.status = "running";
  save(dir, state, checkpoint ? "resume" : "start");
  const runner = new AgentWorkflowRunner({
    // A failed step consumes a round. On explicit resume the four-node graph still
    // needs its output step; the persisted two-call limit per agent never resets.
    ...app, maxConcurrency: 1, maxSupersteps: 4, superstepBudget: "per-invocation",
    ...(pause ? { breakpoints: { after: [scoutStep] } } : {}),
    onCheckpoint(snapshot) {
      state.checkpoint = snapshot;
      if (snapshot.phase === "finished") state.status = "succeeded";
      save(dir, state, `checkpoint.${snapshot.phase}.${snapshot.superstep}`);
    },
  });
  const input = { sessionId: runId, input: JSON.stringify(rows), signal: AbortSignal.timeout(70_000) };
  const result = checkpoint
    ? await runner.resume(team, input, { checkpoint })
    : await runner.run(team, input);
  state.status = result.status;
  save(dir, state, result.status);
  if (result.status !== "waiting" && result.status !== "succeeded") {
    throw failure ?? new Diagnostic("workflow", "failed");
  }
}

// The scheduler reserves the application ID before dispatch. The original Omega
// graph and its native checkpoint remain the authority for completed decisions.
export async function scheduledReview(runId: string, reportId: string, digest: string,
  offered: string[], reserve: Reservation) {
  const report = reviewReport(reportId);
  if (report.digest !== digest) throw new Diagnostic("workflow", "invalid_context");
  const dir = directory(runId, !lstatSync(join(".omega", runId), { throwIfNoEntry: false }));
  const release = claim(dir);
  try {
    const saved = readPrivate(dir, "state.json") as State | undefined;
    const state: State = saved ?? {
      runId, report: reportId, rows: report.rows, reportDigest: digest,
      decisions: {}, calls: { scout: 0, reviewer: 0 }, activity: [], status: "running",
    };
    if (state.runId !== runId || state.report !== reportId || state.reportDigest !== digest
        || !isDeepStrictEqual(state.rows, report.rows)
        || (saved && !state.checkpoint?.graphFingerprint && (state.calls.scout || state.calls.reviewer))) {
      throw new Diagnostic("checkpoint", "read_failed");
    }
    const rows = report.rows.filter(row => offered.includes(row.mutation_id));
    if (!rows.length || rows.length !== offered.length || (state.decisions.scout
        && !offered.includes(state.decisions.scout.candidate.mutation_id))) throw new Diagnostic("workflow", "invalid_context");
    if (state.status === "failed") throw new Diagnostic("workflow", "failed");
    if (state.status !== "succeeded" && state.status !== "no-candidate") await execute(dir, state, false, reserve, rows);
    if (state.status !== "succeeded" && state.status !== "no-candidate") throw new Diagnostic("workflow", "failed");
    return state.decisions.reviewer?.kind === "case";
  } finally {
    release();
  }
}

async function main() {
  const [action, id, flag, ...extra] = process.argv.slice(2);
  if (action === "repair" && id) {
    const args = process.argv.slice(4);
    const alternative = args.at(-1) === "--alternative";
    if (alternative) args.pop();
    if (!args.length) return void await repair(id, undefined, alternative);
    if (args.length === 2 && args[0] === "--author" && args[1] === "tirion") {
      return void await repair(id, { mode: "tirion" }, alternative);
    }
    throw new Diagnostic("input", "failed");
  }
  const start = action === "start";
  const validFlag = flag === undefined || (start && flag === "--pause-after-scout");
  if ((!start && action !== "resume") || !id || extra.length || !validFlag) {
    throw new Diagnostic("input", "failed");
  }
  const runId = start ? randomBytes(16).toString("hex") : id;
  const report = start ? reviewReport(id) : undefined;
  const dir = directory(runId, start);
  const release = claim(dir);
  try {
    const state: State = report ? {
      runId, report: id, rows: report.rows, reportDigest: report.digest,
      decisions: {}, calls: { scout: 0, reviewer: 0 }, activity: [], status: "running",
    } : restore(dir, runId);
    if (!start) {
      const current = reviewReport(state.report);
      if (!isDeepStrictEqual(current.rows, state.rows)
          || (state.reportDigest !== undefined && current.digest !== state.reportDigest)) {
        throw new Error("Report changed");
      }
    }
    console.log(`run_id=${runId}`);
    if (state.status !== "succeeded" && state.status !== "no-candidate") {
      await execute(dir, state, flag !== undefined);
    }
    console.log(`status=${state.status}`);
  } finally {
    release();
  }
}

if (import.meta.main) try {
  await main();
} catch (error) {
  const failure = error instanceof Diagnostic ? error : new Diagnostic("workflow", "failed");
  const role = failure.agent ? ` agent=${failure.agent}` : "";
  console.error(`Omega run failed: ${failure.detail}${role}`);
  process.exitCode = 1;
}

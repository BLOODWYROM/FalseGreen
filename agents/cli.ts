import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AgentWorkflowRunner } from "@future-agi/omega-core";
import { candidates } from "./contracts.ts";
import { Diagnostic } from "./diagnostics.ts";
import { claim, directory, restore, save, type State } from "./storage.ts";
import { createTeam, scoutStep, team } from "./team.ts";

async function execute(dir: string, state: State, pause: boolean) {
  const { runId, rows, decisions, calls, checkpoint } = state;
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
      calls[role]++;
    }
    save(dir, state, `${role}.${event}`);
  });
  state.status = "running";
  save(dir, state, checkpoint ? "resume" : "start");
  const runner = new AgentWorkflowRunner({
    ...app, maxConcurrency: 1, maxSupersteps: 4,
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

async function main() {
  const [action, id, flag, ...extra] = process.argv.slice(2);
  const start = action === "start";
  const validFlag = flag === undefined || (start && flag === "--pause-after-scout");
  if ((!start && action !== "resume") || !id || extra.length || !validFlag) {
    throw new Diagnostic("input", "failed");
  }
  const runId = start ? randomBytes(16).toString("hex") : id;
  const rows = start ? candidates(id) : [];
  const dir = directory(runId, start);
  const release = claim(dir);
  try {
    const state: State = start ? {
      runId, report: id, rows, decisions: {}, calls: { scout: 0, reviewer: 0 }, activity: [], status: "running",
    } : restore(dir, runId);
    if (!start && !isDeepStrictEqual(candidates(state.report), state.rows)) throw new Error("Report changed");
    console.log(`run_id=${runId}`);
    if (state.status !== "succeeded" && state.status !== "no-candidate") {
      await execute(dir, state, flag !== undefined);
    }
    console.log(`status=${state.status}`);
  } finally {
    release();
  }
}

try {
  await main();
} catch (error) {
  const failure = error instanceof Diagnostic ? error : new Diagnostic("workflow", "failed");
  const role = failure.agent ? ` agent=${failure.agent}` : "";
  console.error(`Omega run failed: ${failure.detail}${role}`);
  process.exitCode = 1;
}

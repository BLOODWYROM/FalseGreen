import { parseTimestamp } from "../integrations/sonarPayload.ts";
import type { Job, ShiftEvent, Stage } from "../agents/nightshiftStorage.ts";
import { readText, record } from "./files.ts";
import type { Evidence } from "./types.ts";

const shiftResults = new Map<string, string[]>([
  ["start", ["running"]], ["recovery", ["running"]], ["schedule", ["queued"]], ["idle", ["scheduled_wait"]],
  ["shift", ["paused", "completed"]], ["sonar", ["PASSED", "FAILED", "UNKNOWN", "UNAVAILABLE", "STALE", "PENDING"]],
]);
const stages = new Set(["audit", "review", "primary", "alternative"]);

function resultFor(stage: string, result: string, job: Job | undefined) {
  if (!job) return shiftResults.get(stage)?.includes(result) ? result : null;
  if (stage !== "audit" && !job.offered.length) return null;
  if (stage === "scout" || stage === "reviewer" || stage === "author") {
    return result === "reserved" || (stage !== "author" && result === "retry_json_validate_failed") ? result : null;
  }
  if (stage === "verification") return result === "primary" || result === "alternative" ? result : null;
  if (!stages.has(stage)) return null;
  if (result === "started") return result;
  if (stage === "audit") return result === (job.offered.length ? "completed" : job.result) ? result : null;
  if (stage === "review") {
    if (result === "completed" && (job.primary || job.failure)) return result;
    if (job.primary) return null;
    if (result === job.failure && job.result === "REJECTED") return "Failure";
    return result === "NO_CANDIDATE" && job.result === result ? result : null;
  }
  // An exhausted alternative budget is a notice *inside* the primary step.
  if (stage === "alternative" && result === "BUDGET_EXHAUSTED" && job.primary?.canRetry && !job.alternative) return result;
  const receipt = stage === "primary" ? job.primary : job.alternative;
  if (receipt?.failure || !receipt) {
    // Session.step can also fail before repair returns a receipt.
    return result === job.failure && job.result === "REJECTED" && (!receipt || receipt.failure === result) ? "Failure" : null;
  }
  return result === receipt.verdict ? result : null;
}

type Ledger = Pick<Evidence, "workflow" | "mode" | "startedAt" | "calls" | "operatingMs" | "restarts" | "jsonRetries"
  | "auditMs" | "idleMs" | "agentMs">;

function parseEvent(line: string, data: Ledger, jobs: Map<string, Job>): ShiftEvent {
  if (!line || line.length > 2048) throw new Error("Invalid event size");
  const row = record(JSON.parse(line));
  const { utc, stage, durationMs, jobId, result } = row;
  if (row.shift_id !== data.workflow.shiftId || row.mode !== data.mode || typeof utc !== "string"
      || parseTimestamp(utc) === null || typeof stage !== "string"
      || typeof result !== "string" || (jobId !== null && (typeof jobId !== "string" || !jobs.has(jobId)))
      || typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new Error("Invalid timeline entry");
  }
  // Diagnostics may contain text: expose a category only, never that text.
  const safe = resultFor(stage, result, jobId ? jobs.get(jobId) : undefined);
  if (!safe) throw new Error("Unexpected timeline result");
  return { utc, stage, durationMs, jobId, result: safe };
}

function requireOrder(ok: unknown): asserts ok {
  if (!ok) throw new Error("Inconsistent stage order");
}

// A restart discards an in-flight attempt, not the job's durable handoff or
// reservations. The scheduler always resumes the first unfinished job.
function progress() {
  return { stage: "audit" as Stage, active: false, verifying: false, budgetNotice: false,
    scout: 0, reviewer: 0, author: 0 };
}

type Progress = ReturnType<typeof progress>;

function activity(state: Progress, event: ShiftEvent, next: ShiftEvent | undefined) {
  const { stage, result } = event;
  requireOrder(!state.budgetNotice);
  if (stage === "alternative" && result === "BUDGET_EXHAUSTED") {
    requireOrder(state.stage === "primary" && state.verifying);
    state.budgetNotice = true;
    return;
  }
  requireOrder(!state.verifying);
  if (stage === "verification") {
    requireOrder(result === state.stage && state.author >= (state.stage === "alternative" ? 2 : 1));
    state.verifying = true;
    return;
  }
  if (stage === "scout") requireOrder(state.stage === "review" && !state.reviewer);
  else if (stage === "reviewer") requireOrder((state.stage === "review" || state.stage === "alternative") && state.scout);
  else requireOrder(stage === "author" && (state.stage === "primary" || (state.stage === "alternative" && state.reviewer === 2)));
  if (result === "retry_json_validate_failed") {
    requireOrder(state[stage] && !event.durationMs && next?.jobId === event.jobId && next.stage === stage && next.result === "reserved");
  } else requireOrder(++state[stage] <= 2);
}

function advance(state: Progress, job: Job, event: ShiftEvent, next: ShiftEvent | undefined) {
  const { stage, result } = event;
  if (result === "started") {
    requireOrder(!state.active && state.stage === stage);
    state.active = true;
    state.verifying = state.budgetNotice = false;
    return;
  }
  requireOrder(state.active);
  if (stage !== state.stage) return activity(state, event, next);
  state.active = false;
  if (stage === "audit") state.stage = job.offered.length ? "review" : "done";
  else if (stage === "review") {
    requireOrder(result === "Failure" || (state.scout && state.reviewer));
    state.stage = result === "completed" ? "primary" : "done";
  } else {
    const receipt = stage === "primary" ? job.primary : job.alternative;
    // Supervised repairs record the verification hook before running checks.
    if (receipt?.checks && !receipt.failure && /-(tirion|scripted)/.test(receipt.reference)) requireOrder(state.verifying);
    if (stage === "primary" && receipt?.canRetry) {
      requireOrder(state.budgetNotice === !job.alternative);
    }
    state.stage = stage === "primary" && job.alternative ? "alternative" : "done";
  }
}

function reconcileStages(events: ShiftEvent[], data: Ledger, jobs: Map<string, Job>) {
  const ordered = [...jobs.values()];
  let index = 0;
  let round = 0;
  let state = progress();
  let audit = 0;
  let agent = 0;
  let idle = 0;
  for (const [i, event] of events.entries()) {
    const { jobId, stage, result, durationMs } = event;
    const job = ordered[index];
    if (jobId) {
      requireOrder(job?.id === jobId && job.round === round);
      advance(state, job, event, events[i + 1]);
      // Session.record charges a stage only after its start marker.
      if (result !== "started") {
        if (stage === "audit") audit += durationMs;
        else agent += durationMs;
      }
      if (state.stage === "done") {
        index++;
        state = progress();
      }
    } else if (stage === "recovery") state.active = false;
    else {
      requireOrder(!state.active);
      if (stage === "start") requireOrder(i === 0);
      if (stage === "schedule") requireOrder(job?.round === ++round);
      if (stage === "idle") {
        requireOrder(!job || job.round > round);
        idle += durationMs;
      }
      if (stage === "shift") requireOrder(result === "paused" ? events[i + 1]?.stage === "recovery" : i === events.length - 1);
    }
  }
  if (index !== ordered.length || audit !== data.auditMs || agent !== data.agentMs || idle !== data.idleMs) {
    throw new Error("Inconsistent job timeline");
  }
}

export function timeline(data: Ledger, jobs: Map<string, Job>, completion: Evidence["completion"],
  durationMinutes: number): ShiftEvent[] | null {
  let text: string;
  try {
    text = readText(`runs/nightshift/${data.workflow.shiftId}/events.jsonl`, 16_000_000);
  } catch (error) {
    if (!completion && error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const lines = text.replace(/\r?\n$/, "").split("\n");
  if (lines.length > 50_000) throw new Error("Timeline too large");
  const events = lines.map(line => parseEvent(line, data, jobs));
  let last = Date.parse(data.startedAt);
  let total = 0;
  let checked = false;
  for (const [i, event] of events.entries()) {
    const time = Date.parse(event.utc);
    if (time < last || time > Date.parse(data.workflow.completedAt)) throw new Error("Invalid event order");
    if (event.stage === "sonar") {
      // The scheduler persists quality after draining the last round. A crash
      // can leave recovery markers before completion, but never a second read.
      if (checked || !completion || event.result !== completion.quality.status || total < durationMinutes * 60_000) {
        throw new Error("Unmatched Sonar completion event");
      }
      const retrieved = Date.parse(completion.quality.retrievedAt);
      if (retrieved < last || retrieved > time) throw new Error("Invalid Sonar retrieval time");
      checked = true;
    } else if (checked && event.stage !== "recovery") {
      requireOrder(event.stage === "shift" && (event.result === "completed" || events[i - 1]?.stage === "recovery"));
    }
    last = time;
    total += event.durationMs;
  }
  reconcileStages(events, data, jobs);
  const final = events.at(-1);
  if (checked !== !!completion || events[0]?.stage !== "start" || final?.stage !== "shift" || final.result !== "completed"
      || last !== Date.parse(data.workflow.completedAt) || total !== data.operatingMs
      || events.filter(e => e.stage === "recovery").length !== data.restarts.length
      || (data.jsonRetries !== null && events.filter(e => e.result === "retry_json_validate_failed").length !== data.jsonRetries)) {
    throw new Error("Timeline disagrees with shift");
  }
  for (const role of ["scout", "reviewer", "author"] as const) {
    if (events.filter(e => e.stage === role && e.result === "reserved").length !== data.calls[role]) {
      throw new Error("Inconsistent reservations");
    }
  }
  return events;
}

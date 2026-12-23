import { inspectWorkflow } from "../agents/workflowEvidence.ts";
import { validId, type Job, type Config, type Shift } from "../agents/nightshiftStorage.ts";
import type { QualityReport } from "../agents/qualityReport.ts";
import { metadataFor, receiptFor } from "./details.ts";
import { timeline } from "./events.ts";
import { readText, record } from "./files.ts";
import { qualityFor } from "./quality.ts";
import type { Counts, Evidence, Investigation, Mutation, TargetStats } from "./types.ts";

type Summary = Pick<Shift, "mode" | "startedAt" | "operatingMs" | "agentMs" | "auditMs" | "idleMs" | "calls" | "restarts" | "gitAtStart">
  & { jobs: Job[]; snapshot: string; elapsedMs: number; config: Config; jsonRetries?: number; codeQuality?: unknown };

// Narrow only the fields established by inspectWorkflow. The public job omits
// snapshot, so supply the checked, shared identity when projecting details.
function validated(raw: unknown, id: string): { summary: Summary; workflow: Evidence["workflow"] } {
  const row = record(raw);
  if (!validId(id) || !Array.isArray(row.jobs) || row.jobs.length > 1500 || !row.calls) throw new Error("Invalid shift");
  const { workflow, consistent } = inspectWorkflow(row, id);
  if (!consistent) throw new Error("Inconsistent or incomplete evidence");
  const summary = row as Summary;
  return { summary, workflow };
}

const emptyCounts = (): Counts => ({ detected: 0, survived: 0, inconclusive: 0 });

function investigate(job: Job): Investigation[] {
  const mutationId = job.offered[0];
  if (!mutationId || !job.result) return [];
  return [{ jobId: job.id, applicationId: job.applicationId, mutationId, result: job.result,
    primary: receiptFor(job, "primary"), alternative: receiptFor(job, "alternative") }];
}

function aggregate(jobs: Job[], investigations: Investigation[]) {
  const counts = emptyCounts();
  const verified = new Set(investigations.filter(i => i.result === "VERIFIED").map(i => i.mutationId));
  const grouped = new Map<string, Mutation>();
  const targets = new Map<string, TargetStats>();
  for (const job of jobs) {
    const stats: TargetStats = targets.get(job.target) ?? { target: job.target, audits: 0, unique: 0,
      survivors: 0, ...emptyCounts() };
    const metadata = stats.audits ? null : metadataFor(job);
    stats.audits++;
    targets.set(job.target, stats);
    for (const trial of job.audit!.trials) {
      const { id, classification, outcome } = trial;
      if (classification !== "DETECTED" && classification !== "SURVIVED" && classification !== "INCONCLUSIVE") {
        throw new Error("Invalid classification");
      }
      const item: Mutation = grouped.get(id) ?? { id, target: job.target, metadata: metadata?.get(id) ?? null,
        history: [], verified: verified.has(id), ...emptyCounts() };
      if (!item.history.length) stats.unique++;
      if (!item.survived && classification === "SURVIVED") stats.survivors++;
      const key = classification === "DETECTED" ? "detected" : classification === "SURVIVED" ? "survived" : "inconclusive";
      item[key]++;
      stats[key]++;
      counts[key]++;
      item.history.push({ jobId: job.id, round: job.round, completedAt: job.completedAt!, reportId: job.reportId,
        classification, outcome, changed: job.changes.includes(id) });
      grouped.set(id, item);
    }
  }
  return { counts, targets: [...targets.values()], mutations: [...grouped.values()] };
}

export function projectShift(id: string, supplements: QualityReport[] = []): Evidence {
  if (!validId(id)) throw new Error("Invalid shift ID");
  const raw: unknown = JSON.parse(readText(`runs/nightshift/${id}/summary.json`, 32_000_000));
  const { summary: s, workflow } = validated(raw, id);
  const jobs = s.jobs.map(job => ({ ...job, snapshot: s.snapshot }));
  const investigations = jobs.flatMap(investigate);
  const { scout, reviewer, author } = s.calls;
  const ledger = { workflow, mode: s.mode, startedAt: s.startedAt, calls: { scout, reviewer, author },
    restarts: s.restarts, operatingMs: s.operatingMs, jsonRetries: s.jsonRetries ?? null,
    auditMs: s.auditMs, idleMs: s.idleMs, agentMs: s.agentMs };
  const reports = qualityFor(workflow, s.codeQuality, supplements);
  if (reports.completion && (s.mode !== "live" || !s.gitAtStart)) throw new Error("Unexpected completion check");
  const events = timeline(ledger, new Map(jobs.map(j => [j.id, j])), reports.completion, s.config.durationMinutes);
  return {
    ...ledger, events, investigations, ...aggregate(jobs, investigations),
    completed: jobs.length, scheduled: jobs.length, elapsedMs: s.elapsedMs,
    maxModelCalls: s.config.maxModelCalls, maxAuthorCalls: s.config.maxAuthorCalls,
    ...reports,
  };
}

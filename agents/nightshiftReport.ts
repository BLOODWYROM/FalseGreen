import { shiftDirectory, type Job, type Shift } from "./nightshiftStorage.ts";
import { writeAtomic } from "./storage.ts";
import { qualityReport, renderQuality, workflowEvidence } from "./qualityReport.ts";

function jobSummary(job: Job) {
  const { id, round, target, stage, scheduledAt, completedAt, result, failure, candidates, offered, changes,
    reportId, applicationId, audit, primary, alternative } = job;
  return { id, round, target, stage, scheduledAt, completedAt, result, failure, candidates, offered, changes,
    reportId, applicationId, audit, primary, alternative };
}

function observations(jobs: ReturnType<typeof jobSummary>[]) {
  const ids = new Set<string>();
  const survivors = new Set<string>();
  const inconclusive = new Set<string>();
  let trials = 0;
  for (const job of jobs) {
    for (const trial of job.audit?.trials ?? []) {
      trials++;
      ids.add(trial.id);
      if (trial.classification === "SURVIVED") survivors.add(trial.id);
      if (trial.classification === "INCONCLUSIVE") inconclusive.add(trial.id);
    }
  }
  return { trials, unique: ids.size, repeated: trials - ids.size, survivors: [...survivors],
    inconclusive: [...inconclusive], changed: jobs.filter(j => j.changes.length).length };
}

function nextActions(s: Shift, verified: number, unresolved: string[], ambiguous: number) {
  const actions: string[] = [];
  if (s.status === "stale") actions.push("Start a new shift on the current snapshot; do not reuse stale receipts.");
  if (s.status === "paused") actions.push(`Resume with npm run nightshift:resume -- ${s.id}.`);
  if (verified) actions.push("Review the linked verified assertions and add the relevant boundary cases to the maintained suites after human review.");
  if (s.jobs.some(j => j.changes.length)) actions.push("Compare changed outcome IDs with their previous audit before attributing them to code changes.");
  if (s.jobs.some(j => j.failure?.includes("provider_"))) actions.push("Check provider availability and JSON mode before another paid shift. See the safe failure codes below.");
  if (s.jobs.some(j => j.failure)) actions.push("Inspect the failed job receipts and resolve baseline or workflow failures before trusting coverage.");
  if (unresolved.length) actions.push("Review surviving IDs without verified gaps against their target suites; prioritize missing boundary assertions.");
  if (ambiguous) actions.push("Inspect inconclusive mutation attempts for exceptions, timeouts or collection changes. Do not count them as detections.");
  if (s.jobs.some(j => j.result === "BUDGET_EXHAUSTED") || s.events.some(e => e.result === "BUDGET_EXHAUSTED")) {
    actions.push("Check the exhausted budget and unreviewed survivors before authorizing more calls.");
  }
  return actions.length ? actions : ["Compare the next scheduled observation with this snapshot for instability."];
}

export function summary(s: Shift) {
  const jobs = s.jobs.map(jobSummary);
  const finished = jobs.filter(j => j.stage === "done");
  const verified = finished.filter(j => j.primary?.verdict === "VERIFIED" || j.alternative?.verdict === "VERIFIED");
  const coverage = observations(jobs);
  const byTarget = s.config.targets.map(target => {
    const group = jobs.filter(j => j.target === target);
    return { target, audits: group.filter(j => j.audit).length, ...observations(group) };
  });
  const gaps = [...new Set(verified.flatMap(j => [j.primary, j.alternative]
    .flatMap(r => r?.verdict === "VERIFIED" && r.candidate ? [r.candidate] : [])))];
  const unresolved = coverage.survivors.filter(id => !gaps.includes(id));
  const totals = { detected: 0, survived: 0, inconclusive: 0 };
  for (const { audit } of jobs) {
    if (!audit) continue;
    totals.detected += audit.detected;
    totals.survived += audit.survived;
    totals.inconclusive += audit.inconclusive;
  }
  const report = {
    shift_id: s.id, mode: s.mode, status: s.status, pid: s.pid, snapshot: s.snapshot,
    ...(s.gitAtStart ? { gitAtStart: s.gitAtStart } : {}),
    startedAt: s.startedAt, updatedAt: s.updatedAt, restarts: s.restarts,
    elapsedMs: Math.max(0, Date.parse(s.updatedAt) - Date.parse(s.startedAt)), operatingMs: s.operatingMs,
    auditMs: s.auditMs, agentMs: s.agentMs, idleMs: s.idleMs, nextDueMs: s.nextDueMs,
    scheduled: jobs.length, audits: jobs.filter(j => j.audit).length, completed: finished.length,
    pending: jobs.filter(j => j.stage !== "done").map(j => j.id),
    completedIds: finished.map(j => j.id),
    inconclusive: jobs.filter(j => j.primary?.verdict === "INCONCLUSIVE" || j.alternative?.verdict === "INCONCLUSIVE").map(j => j.id),
    changedObservations: jobs.filter(j => j.changes.length).map(j => j.id),
    failures: jobs.filter(j => j.failure).map(j => ({ jobId: j.id, failure: j.failure })),
    verified: verified.map(j => j.id), mutations: totals, config: s.config, calls: s.calls,
    coverage, byTarget, verifiedMutations: gaps, unresolved,
    recommendations: nextActions(s, gaps.length, unresolved, coverage.inconclusive.length),
    jsonRetries: s.events.filter(e => e.result === "retry_json_validate_failed").length,
    modelCalls: s.calls.scout + s.calls.reviewer, authorCalls: s.calls.author, jobs,
  };
  const codeQuality = s.quality && s.status === "completed"
    ? qualityReport(s.quality, "shift-completion", workflowEvidence(report, s.id)) : null;
  return { ...report, codeQuality };
}

const seconds = (ms: number) => (ms / 1000).toFixed(2);

export function morning(s: Shift) {
  const report = summary(s);
  const dir = shiftDirectory(s.id, true, true);
  const md = [
    `# FalseGreen night shift ${s.id} — ${s.mode}`, "",
    `Status: ${s.status}. Started ${s.startedAt}; last recorded ${s.updatedAt}.`,
    `Snapshot: ${s.snapshot}`, "", "## Executive summary", "",
    `${report.coverage.trials} mutation observations covered ${report.coverage.unique} unique mutations and ${report.coverage.repeated} repeated observations.`,
    `${report.coverage.survivors.length} distinct mutations survived at least once; ${report.verifiedMutations.length} have verified regression gaps.`,
    "Survival alone is not a defect. A repeat checks stability, not another discovery.", "",
    `- Elapsed: ${seconds(report.elapsedMs)} s; operating: ${seconds(s.operatingMs)} s (${s.config.durationMinutes} min requested)`,
    `- Audit stages: ${seconds(s.auditMs)} s; agent/verification stages: ${seconds(s.agentMs)} s; idle: ${seconds(s.idleMs)} s`,
    `- Scheduled: ${report.scheduled}; audit receipts: ${report.audits}; jobs finished: ${report.completed}; pending: ${report.pending.length}`,
    `- Mutations: ${report.mutations.detected} detected, ${report.mutations.survived} survived, ${report.mutations.inconclusive} inconclusive`,
    `- Jobs with inconclusive verification: ${report.inconclusive.length}; failures: ${report.failures.length}`,
    `- Jobs differing from the previous observation: ${report.changedObservations.length}`,
    `- Model reservations: ${report.modelCalls}/${s.config.maxModelCalls} (Scout ${s.calls.scout}, Reviewer ${s.calls.reviewer})`,
    `- Author reservations: ${report.authorCalls}/${s.config.maxAuthorCalls}`,
    `- Reserved JSON retries: ${report.jsonRetries}`, "",
    report.codeQuality ? renderQuality(report.codeQuality)
      : "## Code Quality and Release Readiness\n\nNot checked. No release decision is available.", "",
    "## Recommended next actions", "", ...report.recommendations.map(action => `- ${action}`), "",
    "## Verified regression gaps", "",
    ...(report.verifiedMutations.length ? report.verifiedMutations.map(id => `- ${id}`) : ["None confirmed."]), "",
    "## Coverage and stability", "",
    "| Target | Audits | Unique | Repeats | Unique survivors | Unique inconclusive | Changed audits |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...report.byTarget.map(t => `| ${t.target} | ${t.audits} | ${t.unique} | ${t.repeated} | ${t.survivors.length} | ${t.inconclusive.length} | ${t.changed} |`),
    "", `Surviving IDs without verified evidence: ${report.unresolved.join(", ") || "none"}.`,
    "", `Inconclusive mutation IDs: ${report.coverage.inconclusive.join(", ") || "none"}.`, "",
    "## Recovery history", "", ...(s.restarts.length ? s.restarts.map(at => `- Resumed ${at}`) : ["No restarts recorded."]), "",
    "## Verification, failures and changed observations", "",
    "Primary and alternative results are independent. Unchanged deterministic observations are listed in summary.json.", "",
    "| Round | Target | Baseline | Detected / survived / inconclusive | Offered IDs | Primary | Alternative | Result | Changed outcomes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...s.jobs.filter(j => j.primary || j.failure || j.changes.length || j.offered.length || j.round === 1).map(j => {
      const a = j.audit;
      const counts = a ? `${a.detected} / ${a.survived} / ${a.inconclusive}` : "—";
      return `| ${j.round} | ${j.target} | ${a?.baseline ?? "—"} | ${counts} | ${j.offered.join(", ")} | ${j.primary?.verdict ?? "—"} | ${j.alternative?.verdict ?? "—"} | ${j.failure ?? j.result ?? j.stage} | ${j.changes.join(", ")} |`;
    }), "", "## Evidence", "",
    ...s.jobs.flatMap(j => [
      `- Round ${j.round}, ${j.target} (${j.id}): ${j.audit ? `runs/${j.reportId}/` : "no validated audit"}`,
      ...[j.primary, j.alternative].flatMap(r => r ? [`  - ${r.reference}: ${r.verdict}, ${r.checks} checks, ${r.timeouts} timeouts, ${r.errors} errors`] : []),
    ]), "", "## Limits", "",
    "Repeated observations check stability, not independent discoveries. Calls count reservations, including interrupted requests. A survivor is not proof of a defect. No test was installed.",
    "Operating time excludes downtime between sessions and may omit work since the last checkpoint. See events.jsonl for stage durations, idle periods and recovery.", "",
  ];
  // Regenerate projections from the atomic ledger: a crash between writes cannot
  // duplicate events or turn an incomplete stage into a receipt.
  writeAtomic(dir, "events.jsonl", s.events.map(e => JSON.stringify({ shift_id: s.id, mode: s.mode, ...e }) + "\n").join(""));
  writeAtomic(dir, "summary.json", JSON.stringify(report, null, 2) + "\n");
  writeAtomic(dir, "morning-report.md", md.join("\n"));
}

import type { Quality } from "../integrations/sonarCloud.ts";
import { metrics, metricKeys, sha } from "../integrations/sonarPayload.ts";
import { workflowEvidence, type Workflow } from "./workflowEvidence.ts";

export { workflowEvidence, type Workflow };

type Scope = "standalone" | "shift-completion" | "post-run";
export type QualityReport = {
  schemaVersion: "1.0.0"; scope: Scope; quality: Quality; workflow: Workflow | null;
  readiness: "BLOCKED" | "NEEDS_REVIEW" | "READY"; actions: string[];
};

export function qualityReport(quality: Quality, scope: Scope, workflow: Workflow | null): QualityReport {
  const actions: string[] = [];
  const { status, git, revisionMatch, gate, analysis } = quality;
  const failed = status === "FAILED" || gate?.status === "ERROR" || !!gate?.failedConditions.length;
  if (failed) actions.push("Resolve failed SonarQube conditions and reanalyze main.");
  if (status === "STALE" || revisionMatch === false) actions.push("Wait for a main analysis of this exact HEAD.");
  if (status === "PENDING") actions.push("Wait for the first completed main analysis, then check again.");
  if (status === "UNAVAILABLE") actions.push("Check Cloud access, Browse permission and rate limits before retrying.");
  if (status === "UNKNOWN" || !git.revision || !analysis?.revision) actions.push("Confirm Git and analysis revisions and repeat the check.");
  if (git.dirty !== false) actions.push("Verify a clean working tree; the gate describes a commit, not local edits.");
  if (!workflow) actions.push("Supply a completed live shift for release readiness.");
  else {
    if (workflow.failures) actions.push("Resolve workflow failures before release.");
    if (!workflow.complete || workflow.revision !== git.revision || !workflow.cleanStart) {
      actions.push("Obtain complete workflow evidence from a clean checkout of this revision.");
    }
    if (workflow.verifiedGaps) actions.push("Review verified regression gaps; generated tests were not installed.");
    if (workflow.outstandingVerifications || workflow.unresolved || workflow.inconclusiveMutations) {
      actions.push("Review unresolved survivors and inconclusive mutation or verification evidence.");
    }
  }
  const passed = status === "PASSED" && gate?.status === "OK" && !gate.failedConditions.length
    && revisionMatch === true && sha(git.revision) && analysis?.revision === git.revision
    && git.dirty === false && quality.problem === null;
  const workflowReady = (scope === "shift-completion" || scope === "post-run")
    && workflow?.complete === true && workflow.cleanStart === true && workflow.revision === git.revision
    && workflow.failures === 0 && workflow.verifiedGaps === 0 && workflow.outstandingVerifications === 0
    && workflow.unresolved === 0 && workflow.inconclusiveMutations === 0;
  const readiness = failed || workflow?.failures ? "BLOCKED"
    : passed && workflowReady && !actions.length ? "READY" : "NEEDS_REVIEW";
  if (!actions.length) actions.push(readiness === "READY" ? "Proceed to human release review." : "Check incomplete quality evidence.");
  return { schemaVersion: "1.0.0", scope, quality, workflow, readiness, actions };
}

export function renderQuality(report: QualityReport) {
  const { quality: q, workflow: w } = report;
  const missing = "unavailable";
  const statement = report.scope === "post-run" ? "Post-run supplement. This check did not run during the shift."
    : report.scope === "standalone" ? "Standalone check." : "Checked at shift completion.";
  const lines = ["## Code Quality and Release Readiness", "", statement,
    `Retrieved: ${q.retrievedAt}`, `Project: [${q.project.name}](${q.project.url}) (${q.project.key}, ${q.project.branch})`,
    `Expected Git HEAD: ${q.git.revision ?? missing}`, `Dirty working tree: ${q.git.dirty ?? missing}`,
    `Analyzed revision: ${q.analysis?.revision ?? missing}`, `Revision match: ${q.revisionMatch ?? missing}`,
    `Analysis: ${q.analysis?.id ?? missing} at ${q.analysis?.timestamp ?? missing}`,
    `Quality gate: ${q.status} (Cloud: ${q.gate?.status ?? missing})`, `Release readiness: ${report.readiness}`];
  if (q.problem) lines.push(`Problem: ${q.problem}`);
  if (w) lines.push(`Shift: ${w.shiftId} (completed ${w.completedAt}; Git revision: ${w.revision ?? missing})`,
    `Workflow failures: ${w.failures}; verified gaps: ${w.verifiedGaps}; unresolved survivors: ${w.unresolved}; inconclusive mutations: ${w.inconclusiveMutations}; outstanding verifications: ${w.outstandingVerifications}`);
  lines.push("", "### Main branch measures", "");
  for (const key of metricKeys) {
    const n = q.metrics[key];
    const display = n !== null && key.endsWith("_rating") ? "ABCDE"[n - 1] : n;
    lines.push(`- ${metrics[key]}: ${display ?? missing}`);
  }
  lines.push("", "### Failed gate conditions", "");
  if (!q.gate?.failedConditions.length) lines.push(q.gate ? "None reported." : "Unavailable.");
  for (const c of q.gate?.failedConditions ?? []) {
    lines.push(`- ${c.metric}: ${c.actual ?? missing} ${c.comparator ?? "vs"} ${c.threshold ?? missing}`);
  }
  lines.push("", "### Recommended actions", "", ...report.actions.map(action => `- ${action}`), "",
    "A passing gate does not establish mutation coverage. Branch measures are not analysis-pinned.", "");
  return lines.join("\n");
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { qualityReport, type QualityReport, type Workflow } from "../agents/qualityReport.ts";
import type { Quality } from "../integrations/sonarCloud.ts";
import { metricKeys, parseTimestamp, project } from "../integrations/sonarPayload.ts";
import { directories, readText } from "./files.ts";

const ajv = new Ajv2020({ strict: true, ownProperties: true });
formats.default(ajv);
const schema = JSON.parse(readFileSync(new URL("../docs/quality-v1.schema.json", import.meta.url), "utf8"));
const validShape = ajv.compile<QualityReport>(schema);

function canonicalTime(value: string) {
  const ms = parseTimestamp(value);
  return ms !== null && new Date(ms).toISOString() === value;
}

// Check what inspectQuality could have emitted, including partial observations
// where the request failed after the analysis or the gate, but before recheck.
function consistent(q: Quality): boolean {
  const { analysis, gate, git, problem, status } = q;
  if (!isDeepStrictEqual(q.project, project) || !canonicalTime(q.retrievedAt)
      || (analysis && (!canonicalTime(analysis.timestamp) || analysis.timestamp > q.retrievedAt))) return false;
  const match = git.revision && analysis?.revision ? git.revision === analysis.revision : null;
  if (q.revisionMatch !== match || (git.revision && git.dirty === null && problem !== "HEAD_CHANGED")) return false;

  const available = metricKeys.filter(key => q.metrics[key] !== null);
  if (!isDeepStrictEqual(q.availableMetrics, available) || (available.length && !gate)
      || [q.metrics.bugs, q.metrics.vulnerabilities, q.metrics.code_smells].some(n => n !== null && !Number.isSafeInteger(n))) {
    return false;
  }
  if (gate && (!analysis || gate.failedConditions.length > 200 || (gate.status === "OK" && gate.failedConditions.length)
      || gate.failedConditions.some(c => !/^[a-z][a-z0-9_]{0,99}$/.test(c.metric)))) return false;

  // A changed HEAD overrides even a successful read; a changed analysis
  // discards the entire observation. Transport and decode errors discard measures.
  if (problem === "HEAD_CHANGED") return status === "UNKNOWN";
  if (problem === "ANALYSIS_CHANGED") return status === "UNKNOWN" && !analysis;
  if (problem === "INVALID_RESPONSE") return status === "UNKNOWN" && !available.length;
  if (status === "UNAVAILABLE") {
    return !available.length && (problem === "NETWORK" || problem === "TIMEOUT"
      || (problem !== null && /^HTTP_[2-5]\d\d$/.test(problem) && problem !== "HTTP_200"));
  }
  if (!analysis) return status === "PENDING" && problem === "NO_ANALYSIS";
  if (!gate) return false;
  if (!git.revision) return status === "UNKNOWN" && problem === "NO_HEAD";
  if (!analysis.revision) return status === "UNKNOWN" && problem === "NO_REVISION";
  if (!match) return status === "STALE" && problem === null;
  if (gate.status === "OK") return status === "PASSED" && problem === null;
  if (gate.status === "ERROR") return status === "FAILED" && problem === null;
  return status === "UNKNOWN" && problem === "UNDECIDED_GATE";
}

function checked(input: unknown, scope: "shift-completion" | "post-run"): QualityReport | null {
  if (!validShape(input) || input.scope !== scope || !input.workflow) return null;
  const { quality, workflow } = input;
  if (!canonicalTime(workflow.completedAt) || !consistent(quality)
      || Object.values(workflow).some(v => typeof v === "number" && !Number.isSafeInteger(v))) return null;
  if (scope === "post-run" ? quality.retrievedAt < workflow.completedAt : quality.retrievedAt > workflow.completedAt) return null;

  // The closed schema and checks above constrain all fields except action text.
  // Never publish supplied prose or accept a saved decision at face value.
  const derived = qualityReport(quality, scope, workflow);
  return derived.readiness === input.readiness && isDeepStrictEqual(derived.actions, input.actions) ? derived : null;
}

export function loadSupplements(): QualityReport[] {
  const root = "quality-reports";
  const reports: QualityReport[] = [];
  let entries: string[];
  try {
    entries = directories(root, true);
  } catch {
    return reports;
  }
  for (const id of entries) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) continue;
    try {
      const input: unknown = JSON.parse(readText(join(root, id, "quality.json"), 128 * 1024, true));
      const report = checked(input, "post-run");
      if (report) reports.push(report);
    } catch {
      // A missing, unsafe or malformed optional artifact cannot hide other reports.
    }
  }
  return reports;
}

export function qualityFor(workflow: Workflow, embedded: unknown, supplements: QualityReport[]): {
  completion: QualityReport | null; supplement: QualityReport | null;
} {
  const completion = checked(embedded, "shift-completion");
  let supplement: QualityReport | null = null;
  for (const candidate of supplements) {
    if (!isDeepStrictEqual(candidate.workflow, workflow)) continue;
    const report = checked(candidate, "post-run");
    if (report && (!supplement || report.quality.retrievedAt > supplement.quality.retrievedAt)) supplement = report;
  }
  return { completion: isDeepStrictEqual(completion?.workflow, workflow) ? completion : null, supplement };
}

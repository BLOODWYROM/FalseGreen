import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Author } from "../agents/author.ts";
import { catalog, validId, type Job } from "../agents/nightshiftStorage.ts";
import { projectPython } from "../agents/python.ts";
import { finalVerdict, matrix, nondiscriminating, type Verification } from "../agents/repairReport.ts";
import { parseTimestamp } from "../integrations/sonarPayload.ts";
import { readText, record } from "./files.ts";
import type { Check, Metadata, Receipt } from "./types.ts";

// Jobs have already passed workflowEvidence. Resolve only catalog paths and
// reservation IDs; neither the reports nor the discovery helper select files.
export function metadataFor(job: Job): Map<string, Metadata> {
  const { reportId, target, audit } = job;
  if (!validId(reportId) || !catalog.includes(target) || !audit) return new Map();
  const folder = target === "regression" || target === "omega_reports" ? "integrations" : "engine";
  const path = `${folder}/${target}.py`;
  try {
    const input = JSON.stringify({
      reportId, path, audit, source: readText(path, 256_000),
      summary: readText(`runs/${reportId}/summary.json`, 8_000_000),
      mutations: readText(`runs/${reportId}/mutations.json`, 8_000_000),
    });
    const helper = fileURLToPath(new URL("./metadata.py", import.meta.url));
    const output = execFileSync(projectPython(), ["-I", "-B", "-S", helper], {
      input, encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, stdio: "pipe",
      timeout: 3_000, killSignal: "SIGKILL", maxBuffer: 32_768,
    });
    return new Map(Object.entries<Metadata>(JSON.parse(output)));
  } catch {
    // A missing report, changed snapshot or unavailable interpreter does not
    // erase the observed trial. Leave its optional enrichment unavailable.
    return new Map();
  }
}

type Summary = NonNullable<Job["primary"]>;
const authors: Author[] = ["tirion", "scripted", "template"];

function requireEvidence(condition: boolean): asserts condition {
  if (!condition) throw new Error("Inconsistent verification receipt");
}

function checkHeader(report: Record<string, unknown>, job: Job, summary: Summary,
  author: Author, proposal: "primary" | "alternative") {
  const { target_function: fn, generation_attempts: attempts, test_fingerprint: fingerprint } = report;
  requireEvidence(report.run_id === job.applicationId && report.candidate_id === summary.candidate
    && report.verdict === summary.verdict && report.proposal === proposal && report.author === author
    && report.generation_status === "validated" && typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint)
    && (author === "template" ? report.source === "local_template" && attempts === 0
      : report.source === `${author}_worker` && (attempts === 1 || (attempts === 2 && proposal === "primary" && !summary.canRetry)))
    && (job.target === "isolation" ? fn === "validate_selection"
      && (report.selection_category === "individual Python test file" || report.selection_category === "Python test suite directory"
        || (proposal === "primary" && report.selection_category === "same module as target"))
      : job.target === "policies" && proposal === "primary" && report.selection_category === null
        && (fn === "ExecutionPolicy.should_retry" || fn === "ExecutionPolicy.execution_timeout")));
}

// The public report flattens the six observations of each repetition and
// contains only an aggregate verdict. Recover the per-repeat verdict using
// engine.verification's precedence and repairReport's row evidence.
function repeatVerdict(result: Verification, allMatched: boolean): string {
  if (result.original_existing.outcome !== "PASSED") return "BASELINE_FAILED";
  if (result.mutated_existing.outcome === "ASSERTION_FAILED") return "ALREADY_DETECTED";
  if (result.mutated_existing.outcome === "PASSED" && result.original_generated.outcome === "ASSERTION_FAILED") {
    return "INVALID_TEST";
  }
  return allMatched ? "VERIFIED" : "INCONCLUSIVE";
}

function checksFor(report: Record<string, unknown>, summary: Summary, author: Author) {
  const { matrix: raw, baseline } = report;
  const repetitions = author === "template" ? 1 : 3;
  requireEvidence(typeof baseline === "string" && Array.isArray(raw)
    && raw.length === summary.checks && raw.length === repetitions * 6);
  const results: Verification[] = [];
  const checks: Check[] = [];
  let assertion: string | undefined;
  for (let i = 0; i < repetitions; i++) {
    const rows = raw.slice(i * 6, (i + 1) * 6).map(record);
    const observations = Object.fromEntries(rows.map(row => [row.run, row]));
    // matrix() validates all six named observations and reconstructs expected
    // outcomes and matches. Never trust the serialized flags by themselves.
    const result = { ...observations, verification: summary.verdict, baseline } as Verification;
    const rebuilt = matrix(result, author !== "template");
    // Only the first baseline is serialized. If both suites matched the
    // original collection, their outcomes fully determine its classification.
    const { original_existing: original, mutated_existing: mutant } = result;
    if (i === 0 && original.suite_matched && mutant.suite_matched) {
      const classification = original.outcome !== "PASSED" ? "BASELINE_FAILED"
        : mutant.outcome === "PASSED" ? "SURVIVED" : mutant.outcome === "ASSERTION_FAILED" ? "DETECTED" : "INCONCLUSIVE";
      requireEvidence(baseline === classification);
    }
    for (const [index, check] of rebuilt.entries()) {
      const row = rows[index]!;
      const durationMs = Math.round(check.duration_seconds * 1000);
      requireEvidence(row.repetition === i + 1 && row.run === check.run && row.expected === check.expected
        && row.matches === check.matches && Number.isSafeInteger(durationMs)
        && (check.started_at === undefined && check.finished_at === undefined
          || parseTimestamp(check.started_at) !== null && parseTimestamp(check.finished_at) !== null
            && Date.parse(check.started_at!) <= Date.parse(check.finished_at!)));
      const conclusive = check.outcome === "PASSED" || check.outcome === "ASSERTION_FAILED";
      if (conclusive) requireEvidence(check.target_imported && !check.collection_error);
      if (check.intended_assertion) {
        assertion ??= check.assertion_id;
        requireEvidence(!check.run.endsWith("_existing") && conclusive && Number(assertion) > 0 && check.assertion_id === assertion);
      } else requireEvidence(check.assertion_id === undefined);
      checks.push({ repetition: i + 1, run: check.run, expected: check.expected, outcome: check.outcome,
        matches: check.matches, intended: check.intended_assertion, durationMs });
    }
    result.verification = repeatVerdict(result, rebuilt.every(row => row.matches));
    results.push(result);
  }
  const ineffective = nondiscriminating(results, author);
  requireEvidence(finalVerdict(results, author) === summary.verdict && (!summary.canRetry || ineffective)
    && checks.filter(row => row.outcome === "TIMEOUT").length === summary.timeouts
    && checks.filter(row => row.outcome === "ERROR").length === summary.errors);
  return { matrix: checks, nondiscriminating: ineffective };
}

export function receiptFor(job: Job, proposal: "primary" | "alternative"): Receipt | null {
  const summary = job[proposal];
  if (!summary) return null;
  const { reference, verdict, checks, candidate } = summary;
  const prefix = verdict === "REJECTED" ? "rejection" : "repair";
  const suffix = proposal === "alternative" ? "-alternative" : "";
  const author = authors.find(name => reference ===
    `reports/${job.applicationId}/${prefix}${name === "template" ? "" : `-${name}`}${suffix}.json`);
  requireEvidence(validId(job.applicationId) && !!author && candidate === job.offered[0]);
  const receipt: Receipt = { verdict, checks, reference, matrix: null, nondiscriminating: false };
  if (!checks || verdict === "REJECTED") return receipt;
  try {
    const report = record(JSON.parse(readText(reference, 128_000)));
    checkHeader(report, job, summary, author, proposal);
    return { ...receipt, ...checksFor(report, summary, author) };
  } catch {
    // The summary is independently validated. Never simulate missing matrix
    // cells from the aggregate verdict or infer a non-discriminating result.
    return receipt;
  }
}

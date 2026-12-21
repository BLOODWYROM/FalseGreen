import { reportDirectory, writeAtomic } from "./storage.ts";
import type { Candidate } from "./contracts.ts";
import type { Author, Generation } from "./author.ts";

const expected = {
  original_existing: "PASSED", mutated_existing: "PASSED",
  original_generated: "PASSED", mutated_generated: "ASSERTION_FAILED",
  original_augmented: "PASSED", mutated_augmented: "ASSERTION_FAILED",
} as const;
const outcomes = ["PASSED", "ASSERTION_FAILED", "TIMEOUT", "ERROR", "SKIPPED", "OTHER_FAILURE"];
const verdicts = ["VERIFIED", "BASELINE_FAILED", "ALREADY_DETECTED", "INVALID_TEST", "INCONCLUSIVE"];

type Observation = {
  outcome: string; target_imported: boolean; collection_error: boolean; suite_matched: boolean;
  intended_assertion: boolean; duration_seconds: number;
  started_at?: string; finished_at?: string; assertion_id?: string;
};
export type Verification = { verification: string; baseline: string }
  & Record<keyof typeof expected, Observation>;

// Rebuild each row from known fields, including when recovering a completed verification.
export function matrix(result: Verification, supervised = false) {
  if (!verdicts.includes(result.verification)
      || !["SURVIVED", "DETECTED", "BASELINE_FAILED", "INCONCLUSIVE"].includes(result.baseline)) {
    throw new Error("Invalid verification result");
  }
  return (Object.keys(expected) as (keyof typeof expected)[]).map(run => {
    const { outcome, target_imported, collection_error, suite_matched, intended_assertion,
      duration_seconds, started_at, finished_at, assertion_id } = result[run];
    for (const stamp of [started_at, finished_at]) {
      if (!supervised && stamp === undefined) continue;
      if (typeof stamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?\+00:00$/.test(stamp)
          || !Number.isFinite(Date.parse(stamp))) throw new Error("Invalid execution time");
    }
    if ((assertion_id !== undefined || (supervised && intended_assertion))
        && (typeof assertion_id !== "string" || !/^\d{1,4}$/.test(assertion_id))) {
      throw new Error("Invalid assertion evidence");
    }
    if (!outcomes.includes(outcome) || !Number.isFinite(duration_seconds) || duration_seconds < 0
        || ![target_imported, collection_error, suite_matched, intended_assertion].every(v => typeof v === "boolean")) {
      throw new Error("Invalid execution summary");
    }
    const matches = outcome === expected[run] && target_imported && !collection_error && suite_matched
      && (run.endsWith("_existing") || intended_assertion);
    if (result.verification === "VERIFIED" && (!matches || result.baseline !== "SURVIVED")) {
      throw new Error("Inconsistent verification result");
    }
    return { run, expected: expected[run], outcome, target_imported, collection_error, suite_matched,
      intended_assertion, assertion_id, started_at, finished_at, duration_seconds, matches };
  });
}

export type Times = {
  started_at: string; validated_at?: string; prepared_at?: string; verified_at?: string;
  completed_at?: string;
};

// An alternative is appropriate only for a consistently observed pass on both
// implementations, not for flaky tests, infrastructure errors or missing evidence.
export function nondiscriminating(results: Verification[], author: Author) {
  if (results.length !== (author === "template" ? 1 : 3)) return false;
  let assertion: string | undefined;
  return results.every(result => result.verification === "INCONCLUSIVE" && result.baseline === "SURVIVED"
    && matrix(result, author !== "template").every(row => {
      if (row.outcome !== "PASSED" || !row.target_imported || row.collection_error || !row.suite_matched) return false;
      if (row.run.endsWith("_existing")) return !row.intended_assertion;
      assertion ??= row.assertion_id;
      return row.intended_assertion && !!assertion && row.assertion_id === assertion;
    }));
}

export function finalVerdict(results: Verification[], author: Author) {
  if (!results.length) return "NO_CANDIDATE";
  if (results.length !== (author === "template" ? 1 : 3)) return "INCONCLUSIVE";
  const first = results[0]!.verification;
  if (!results.every(result => result.verification === first)) return "INCONCLUSIVE";
  if (first !== "VERIFIED") return first;

  // Require the same observed assertion across all six-run matrices. The Python
  // verdict is necessary, but cached labels alone cannot attest to the rows.
  let assertion: string | undefined;
  for (const result of results) {
    let rows;
    try {
      rows = matrix(result, author !== "template");
    } catch {
      return "INCONCLUSIVE";
    }
    for (const row of rows) {
      if (row.run.endsWith("_existing")) continue;
      assertion ??= row.assertion_id;
      if (row.assertion_id !== assertion) return "INCONCLUSIVE";
    }
  }
  return first;
}

export function publish(runId: string, candidate: Candidate | undefined, times: Times,
  results: Verification[], generation: Generation, rejection?: string,
  alternative = false, category?: string) {
  const { author, attempts, fingerprint } = generation;
  const rows = results.flatMap((result, i) => matrix(result, author !== "template")
    .map(row => ({ repetition: i + 1, ...row })));
  const verdict = rejection ? "REJECTED" : finalVerdict(results, author);
  const mismatch = rows.filter(row => !row.matches).map(row => {
    if (row.outcome !== row.expected) return `${row.run}: ${row.outcome}`;
    return `${row.run}: ${row.suite_matched ? "assertion evidence missing" : "collection mismatch"}`;
  });
  const reason = rejection ?? (verdict === "NO_CANDIDATE"
    ? candidate ? "Reviewer reported insufficient information" : "No eligible survivor"
    : verdict === "VERIFIED" ? null
    : nondiscriminating(results, author) ? "The intended assertion passed on both versions, alone and in the augmented suite."
    : [...new Set(mismatch)].join("; ") || "Inconclusive execution evidence");
  const report = {
    run_id: runId, target_function: candidate?.function ?? null, candidate_id: candidate?.mutation_id ?? null,
    proposal: alternative ? "alternative" : "primary", selection_category: category ?? null,
    author, generation_attempts: attempts, test_fingerprint: fingerprint ?? null,
    generation_status: fingerprint ? "validated" : attempts ? "failed" : "not_requested",
    source: !fingerprint ? null : author === "template" ? "local_template" : `${author}_worker`,
    baseline: results[0]?.baseline ?? null,
    matrix: rows, verdict, reason, timestamps: times,
  };
  const markdown = [
    `# Regression verification: ${verdict}`, "", `- Run ID: ${runId}`,
    `- Target function: ${report.target_function ?? "none"}`, `- Candidate ID: ${report.candidate_id ?? "none"}`,
    `- Proposal: ${report.proposal}`, `- Selection category: ${category ?? "not specified"}`,
    `- Author: ${author}`, `- Generation: ${report.generation_status} (${attempts} worker attempts)`,
    `- Test fingerprint: ${fingerprint ?? "none"}`,
    `- Test source: ${report.source ?? "none"}`, `- Baseline: ${report.baseline ?? "not run"}`,
    ...Object.entries(times).map(([stage, time]) => `- ${stage}: ${time}`),
    "", reason ? `Reason: ${reason}` : "All six runs matched the required evidence.", "",
    "| Repeat | Run | Expected | Actual | Imported | Collection error | Suite matched | Assertion line | Started | Finished | Seconds |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(r => `| ${r.repetition} | ${r.run} | ${r.expected} | ${r.outcome} | ${r.target_imported} | ${r.collection_error} | ${r.suite_matched} | ${r.assertion_id ?? "-"} | ${r.started_at ?? "-"} | ${r.finished_at ?? "-"} | ${r.duration_seconds} |`),
    "",
  ].join("\n");
  const dir = reportDirectory(runId);
  // A stale retry must not replace the last valid report with a rejection.
  const name = (rejection ? "rejection" : "repair") + (author === "template" ? "" : `-${author}`)
    + (alternative ? "-alternative" : "");
  writeAtomic(dir, `${name}.json`, JSON.stringify(report, null, 2) + "\n");
  writeAtomic(dir, `${name}.md`, markdown);
  const reference = `${dir}/${name}.json`;
  console.log(`run_id=${runId} verdict=${verdict} report=${reference}`);
  return { verdict, reference, checks: rows.length, candidate: report.candidate_id,
    timeouts: rows.filter(row => row.outcome === "TIMEOUT").length,
    errors: rows.filter(row => row.outcome === "ERROR").length };
}

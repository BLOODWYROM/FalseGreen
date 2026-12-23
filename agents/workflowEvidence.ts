import { parseTimestamp, sha } from "../integrations/sonarPayload.ts";
import { catalog, jobId, validId, validateConfig, type Config, type Target } from "./nightshiftStorage.ts";

export type Workflow = {
  shiftId: string; completedAt: string; revision: string | null; cleanStart: boolean | null;
  complete: boolean; failures: number; unresolved: number; verifiedGaps: number;
  inconclusiveMutations: number; outstandingVerifications: number;
};

type ValidatedReceipt = {
  verdict: string; candidate: string; checks: number; timeouts: number; errors: number;
  canRetry: boolean; failure: string | null; supervised: boolean;
};

type Calls = { scout: number; reviewer: number; author: number };

const supportedTargets = new Set<string>(["isolation", "policies"]);
const validOutcomes = new Set(["PASSED", "ASSERTION_FAILED", "ERROR", "SKIPPED", "TIMEOUT", "OTHER_FAILURE"]);
const validClassifications = new Set(["DETECTED", "SURVIVED", "INCONCLUSIVE"]);
const validVerdicts = new Set([
  "VERIFIED", "BASELINE_FAILED", "ALREADY_DETECTED", "INVALID_TEST", "INCONCLUSIVE", "NO_CANDIDATE", "REJECTED",
]);
const hex20 = /^[a-f0-9]{20}$/;
const hex64 = /^[a-f0-9]{64}$/;
const liveClockToleranceMs = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown, message = "Invalid summary"): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(message);
  return value;
}

function list(value: unknown, message = "Missing workflow evidence"): unknown[] {
  if (!Array.isArray(value)) throw new Error(message);
  return value;
}

function nonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function posInt(value: unknown): value is number {
  return nonNegInt(value) && value >= 1;
}

function isHex20(value: unknown): value is string {
  return typeof value === "string" && hex20.test(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && hex64.test(value);
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) return null;
  return value;
}

function hasUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function sameArray(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((item, index) => item === expected[index]);
}

function sameSet(actual: readonly string[], expected: ReadonlySet<string>): boolean {
  return hasUnique(actual) && actual.length === expected.size && actual.every(item => expected.has(item));
}

function parseConfig(value: unknown): Config | null {
  if (!isRecord(value)) return null;
  const { durationMinutes, intervalMinutes, maxModelCalls, maxAuthorCalls, targets } = value;
  const targetNames = parseStringArray(targets);
  if (!targetNames || !targetNames.every(name => catalog.includes(name as Target))) return null;
  if (typeof durationMinutes !== "number" || typeof intervalMinutes !== "number"
      || typeof maxModelCalls !== "number" || typeof maxAuthorCalls !== "number") return null;
  const config: Config = {
    durationMinutes, intervalMinutes, maxModelCalls, maxAuthorCalls,
    targets: targetNames as Target[],
  };
  try {
    validateConfig(config);
    return config;
  } catch {
    return null;
  }
}

function parseCalls(value: unknown): Calls | null {
  if (!isRecord(value)) return null;
  const { scout, reviewer, author } = value;
  if (!nonNegInt(scout) || !nonNegInt(reviewer) || !nonNegInt(author)) return null;
  return { scout, reviewer, author };
}

// Reservations may include interrupted calls. Bound them by the per-job ledger
// and configured budgets rather than equating them to successful requests.
function validateReservations(data: Record<string, unknown>, jobs: Record<string, unknown>[],
  config: Config, calls: Calls | null, bound: boolean): boolean {
  if (!calls) return !bound && data.calls === undefined;
  const models = calls.scout + calls.reviewer;
  if (models > config.maxModelCalls || calls.author > config.maxAuthorCalls
      || data.modelCalls !== models || data.authorCalls !== calls.author) return false;

  let offers = 0;
  let reviewers = 0;
  let authors = 0;
  for (const job of jobs) {
    if (!Array.isArray(job.offered) || !job.offered.length) continue;
    offers++;
    if (job.result === "REJECTED") continue;
    reviewers++;
    if (job.primary !== undefined) authors++;
    if (job.alternative !== undefined) {
      reviewers++;
      if (isRecord(job.alternative) && job.alternative.verdict !== "NO_CANDIDATE") authors++;
    }
  }
  if (offers && config.maxAuthorCalls === 0) return false;
  if (calls.scout < offers || calls.reviewer < reviewers || calls.author < authors
      || calls.scout > 2 * offers || calls.reviewer > 2 * offers || calls.author > 2 * offers) return false;
  return (!bound && data.jsonRetries === undefined)
    || (nonNegInt(data.jsonRetries) && data.jsonRetries <= models - offers - reviewers);
}

function checkTrialCombination(classification: string, outcome: string): boolean {
  if (!validClassifications.has(classification) || !validOutcomes.has(outcome)) return false;
  // Mirrors engine/scoring.py: DETECTED requires ASSERTION_FAILED, SURVIVED requires
  // PASSED, and INCONCLUSIVE can carry any Outcome (collection/evidence mismatch).
  if (classification === "DETECTED") return outcome === "ASSERTION_FAILED";
  if (classification === "SURVIVED") return outcome === "PASSED";
  return true;
}

type AuditResult = {
  valid: boolean; detected: number; survived: number; inconclusive: number;
  observations: Map<string, string>; survivorIds: string[]; inconclusiveIds: string[];
};

function validateAudit(raw: unknown): AuditResult {
  const empty: AuditResult = {
    valid: false, detected: 0, survived: 0, inconclusive: 0,
    observations: new Map(), survivorIds: [], inconclusiveIds: [],
  };
  if (!isRecord(raw)) return empty;
  if (!Array.isArray(raw.trials)) return empty;

  let detected = 0;
  let survived = 0;
  let inconclusive = 0;
  const observations = new Map<string, string>();
  const survivorIds: string[] = [];
  const inconclusiveIds: string[] = [];
  let valid = raw.status === "COMPLETED" && raw.baseline === "PASSED"
    && isHex64(raw.digest) && raw.trials.length > 0;

  for (const item of raw.trials) {
    if (!isRecord(item)) throw new Error("Invalid mutation trial");
    const { id, classification, outcome } = item;
    if (typeof id !== "string" || typeof classification !== "string" || typeof outcome !== "string") {
      throw new Error("Invalid mutation trial");
    }
    if (!isHex20(id) || observations.has(id) || !checkTrialCombination(classification, outcome)) {
      valid = false;
    }
    observations.set(id, `${classification}:${outcome}`);
    if (classification === "DETECTED") detected++;
    else if (classification === "SURVIVED") {
      survived++;
      survivorIds.push(id);
    } else if (classification === "INCONCLUSIVE") {
      inconclusive++;
      inconclusiveIds.push(id);
    }
  }

  const declaredOk = nonNegInt(raw.detected) && nonNegInt(raw.survived) && nonNegInt(raw.inconclusive)
    && raw.detected === detected && raw.survived === survived && raw.inconclusive === inconclusive;
  if (!declaredOk) valid = false;

  return { valid, detected, survived, inconclusive, observations, survivorIds, inconclusiveIds };
}

function receiptPathMatches(reference: unknown, appId: string, verdict: string, live: boolean, alternative: boolean): boolean {
  if (typeof reference !== "string") return false;
  const prefix = verdict === "REJECTED" ? "rejection" : "repair";
  const altSuffix = alternative ? "-alternative" : "";
  const allowedAuthors = live ? ["-tirion"] : ["-scripted", ""];
  return allowedAuthors.some(author => reference === `reports/${appId}/${prefix}${author}${altSuffix}.json`);
}

function validateReceipt(raw: unknown, appId: string, candidateId: string, live: boolean,
  alternative: boolean): ValidatedReceipt | null {
  if (!isRecord(raw)) return null;
  const { verdict, reference, checks, candidate, timeouts, errors, canRetry, failure } = raw;
  if (typeof verdict !== "string" || !validVerdicts.has(verdict)) return null;
  if (candidate !== candidateId) return null;
  if (!receiptPathMatches(reference, appId, verdict, live, alternative)) return null;
  if (!nonNegInt(checks) || !nonNegInt(timeouts) || !nonNegInt(errors)) return null;
  if (typeof canRetry !== "boolean") return null;
  if (failure !== null && (typeof failure !== "string" || !failure.length)) return null;

  const supervised = typeof reference === "string" && (reference.includes("-tirion") || reference.includes("-scripted"));
  if (alternative && canRetry) return null;
  if (verdict === "VERIFIED") {
    const expectedChecks = supervised ? 18 : 6;
    if (checks !== expectedChecks || timeouts !== 0 || errors !== 0 || canRetry || failure !== null) {
      return null;
    }
  } else if (verdict === "NO_CANDIDATE" && checks !== 0) {
    return null;
  } else if (verdict === "REJECTED" && failure === null) {
    return null;
  } else if (supervised && verdict === "INCONCLUSIVE" && checks !== 18) {
    return null;
  }
  return { verdict, candidate, checks, timeouts, errors, canRetry, failure, supervised };
}

function checkAlternativeEligible(primary: ValidatedReceipt, live: boolean): boolean {
  return primary.verdict === "INCONCLUSIVE" && primary.canRetry
    && primary.timeouts === 0 && primary.errors === 0 && primary.failure === null
    && (!live || primary.checks === 18);
}

type JobValidation = {
  valid: boolean; id: string | null; failed: boolean; outstanding: boolean;
  verifiedCandidate: string | null; hasInconclusiveReceipt: boolean;
  hasChanges: boolean; audit: AuditResult;
};

function validateNoOffer(job: Record<string, unknown>, target: string, candidates: string[],
  previouslyOffered: ReadonlySet<string>): { valid: boolean; outstanding: boolean } {
  if (job.primary !== undefined || job.alternative !== undefined) return { valid: false, outstanding: true };
  const result = typeof job.result === "string" ? job.result : "";
  if (!supportedTargets.has(target)) return { valid: result === "DETERMINISTIC_ONLY", outstanding: false };
  if (candidates.length === 0) return { valid: result === "NO_CANDIDATE", outstanding: false };
  const hasUnseen = candidates.some(id => !previouslyOffered.has(id));
  if (result === "ALREADY_OBSERVED") return { valid: !hasUnseen, outstanding: false };
  if (result === "BUDGET_EXHAUSTED") return { valid: hasUnseen, outstanding: true };
  return { valid: false, outstanding: ["INCONCLUSIVE", "BUDGET_EXHAUSTED"].includes(result) };
}

function validateOfferedReceipts(job: Record<string, unknown>, appId: string, candidateId: string,
  live: boolean, calls: Calls | null): {
    valid: boolean; outstanding: boolean; verifiedCandidate: string | null; hasInconclusiveReceipt: boolean;
  } {
  const result = typeof job.result === "string" ? job.result : "";
  const hasFailure = typeof job.failure === "string" && job.failure.length > 0;
  if (job.primary === undefined) {
    if (job.alternative !== undefined) {
      return { valid: false, outstanding: true, verifiedCandidate: null, hasInconclusiveReceipt: false };
    }
    const callsOk = !calls || (calls.scout >= 1 && calls.reviewer >= 1);
    const validNoReceipt = (result === "NO_CANDIDATE" && callsOk) || (result === "REJECTED" && hasFailure);
    return { valid: validNoReceipt, outstanding: !validNoReceipt, verifiedCandidate: null, hasInconclusiveReceipt: false };
  }
  const primary = validateReceipt(job.primary, appId, candidateId, live, false);
  if (!primary) return { valid: false, outstanding: true, verifiedCandidate: null, hasInconclusiveReceipt: false };

  const primaryCallsOk = !calls || (calls.scout >= 1 && calls.reviewer >= 1 && (!primary.supervised || calls.author >= 1));
  if (job.alternative === undefined) {
    const failureConsistent = primary.failure === null || hasFailure;
    const valid = primaryCallsOk && failureConsistent && result === primary.verdict;
    return {
      valid,
      outstanding: primary.verdict !== "VERIFIED",
      verifiedCandidate: valid && primary.verdict === "VERIFIED" ? primary.candidate : null,
      hasInconclusiveReceipt: primary.verdict === "INCONCLUSIVE",
    };
  }

  const alternative = validateReceipt(job.alternative, appId, candidateId, live, true);
  if (!alternative || !checkAlternativeEligible(primary, live)) {
    return { valid: false, outstanding: true, verifiedCandidate: null, hasInconclusiveReceipt: primary.verdict === "INCONCLUSIVE" };
  }
  const failureConsistent = alternative.failure === null || hasFailure;
  const altCallsOk = !calls || (calls.scout >= 1 && calls.reviewer >= 2 && (!alternative.supervised || calls.author >= 2));
  const valid = primaryCallsOk && altCallsOk && failureConsistent && result === alternative.verdict;
  return {
    valid,
    outstanding: alternative.verdict !== "VERIFIED",
    verifiedCandidate: valid && alternative.verdict === "VERIFIED" ? alternative.candidate : null,
    hasInconclusiveReceipt: primary.verdict === "INCONCLUSIVE" || alternative.verdict === "INCONCLUSIVE",
  };
}

function validateJob(job: Record<string, unknown>, index: number, shiftId: string, snapshot: string | null,
  config: Config | null, live: boolean, calls: Calls | null,
  seenJobs: Set<string>, seenReports: Set<string>, seenApps: Set<string>, offeredSeen: Set<string>): JobValidation {
  const audit = validateAudit(job.audit);
  // Mirror integrations/nightshift.py MUTANT_LIMITS, not discovery counts.
  const limit = job.target === "regression" || job.target === "omega_reports" ? 32 : 10;
  const failed = Boolean(job.failure) || job.result === "REJECTED"
    || (isRecord(job.audit) && job.audit.status === "BASELINE_FAILED");
  let valid = audit.valid && audit.observations.size <= limit && job.stage === "done"
    && typeof job.result === "string" && job.result.length > 0
    && (job.failure === undefined || (typeof job.failure === "string" && job.failure.length > 0));

  const target = typeof job.target === "string" ? job.target : "";
  const round = job.round;
  if (!posInt(round) || !catalog.includes(target as Target)) valid = false;
  if (config) {
    const expectedRound = Math.floor(index / config.targets.length) + 1;
    const expectedTarget = config.targets[index % config.targets.length];
    if (round !== expectedRound || target !== expectedTarget) valid = false;
  }

  const id = typeof job.id === "string" ? job.id : null;
  if (!id || !isHex64(id) || seenJobs.has(id)) valid = false;
  if (id) seenJobs.add(id);
  if (job.snapshot !== undefined && (snapshot === null || job.snapshot !== snapshot)) valid = false;
  if (snapshot && posInt(round) && catalog.includes(target as Target)) {
    const expectedId = jobId({ id: shiftId, snapshot }, round, target as Target);
    if (id !== expectedId) valid = false;
  } else {
    valid = false;
  }

  const reportId = typeof job.reportId === "string" ? job.reportId : "";
  const appId = typeof job.applicationId === "string" ? job.applicationId : "";
  if (!validId(reportId) || seenReports.has(reportId) || !validId(appId) || seenApps.has(appId)) valid = false;
  if (reportId) seenReports.add(reportId);
  if (appId) seenApps.add(appId);

  const changes = parseStringArray(job.changes);
  if (!changes || !hasUnique(changes) || !changes.every(item => item === "baseline" || isHex20(item))) {
    valid = false;
  }

  const candidates = parseStringArray(job.candidates);
  const offered = parseStringArray(job.offered);
  const expectedCandidates = supportedTargets.has(target) ? new Set(audit.survivorIds) : new Set<string>();
  if (!candidates || !candidates.every(isHex20) || !sameSet(candidates, expectedCandidates)) valid = false;

  let outstanding = false;
  let verifiedCandidate: string | null = null;
  let hasInconclusiveReceipt = false;
  if (!offered || offered.length > 1 || !offered.every(isHex20)) {
    valid = false;
    outstanding = true;
  } else if (offered.length === 0) {
    const checked = validateNoOffer(job, target, candidates ?? [], offeredSeen);
    if (!checked.valid) valid = false;
    outstanding = checked.outstanding;
  } else {
    const candidateId = offered[0]!;
    if (candidateId !== candidates?.find(id => !offeredSeen.has(id))) valid = false;
    offeredSeen.add(candidateId);
    const checked = validateOfferedReceipts(job, appId, candidateId, live, calls);
    if (!checked.valid) valid = false;
    outstanding = checked.outstanding;
    verifiedCandidate = checked.verifiedCandidate;
    hasInconclusiveReceipt = checked.hasInconclusiveReceipt;
  }

  return {
    valid, id, failed, outstanding, verifiedCandidate, hasInconclusiveReceipt,
    hasChanges: Boolean(changes?.length), audit,
  };
}

function validateTiming(data: Record<string, unknown>, config: Config, jobs: Record<string, unknown>[],
  startedMs: number | null, updatedMs: number, live: boolean): boolean {
  if (startedMs === null || updatedMs < startedMs) return false;
  const { elapsedMs, operatingMs, auditMs, agentMs, idleMs, nextDueMs } = data;
  const end = config.durationMinutes * 60_000;
  const interval = config.intervalMinutes * 60_000;
  if (elapsedMs !== updatedMs - startedMs || !posInt(operatingMs) || operatingMs < end
      || (live && operatingMs > elapsedMs + liveClockToleranceMs)) return false;
  if (!nonNegInt(auditMs) || !nonNegInt(agentMs) || !nonNegInt(idleMs)
      || auditMs + agentMs + idleMs > operatingMs) return false;
  const restarts = parseStringArray(data.restarts);
  if (!restarts) return false;
  let previousRestart = startedMs;
  for (const stamp of restarts) {
    const ms = parseTimestamp(stamp);
    if (ms === null || ms < previousRestart || ms > updatedMs) return false;
    previousRestart = ms;
  }

  // enqueue() sets nextDueMs from operating time, not the wall clock. Slow
  // work can delay a round or drain past the horizon, but cannot add rounds.
  const width = config.targets.length;
  const rounds = jobs.length / width;
  if (!posInt(rounds) || rounds > Math.ceil(end / interval) || !posInt(nextDueMs)) return false;
  const lastAdmission = nextDueMs - interval;
  if (lastAdmission < (rounds - 1) * interval || lastAdmission >= end) return false;
  let previousStart = startedMs - interval;
  let previousEnd = startedMs;
  for (let i = 0; i < jobs.length; i += width) {
    const start = parseTimestamp(jobs[i]!.scheduledAt);
    if (start === null || start < previousEnd || (live && start + liveClockToleranceMs < previousStart + interval)) return false;
    previousStart = start;
    let scheduled = start;
    let firstEnd: number | undefined;
    for (const job of jobs.slice(i, i + width)) {
      const queued = parseTimestamp(job.scheduledAt);
      const done = parseTimestamp(job.completedAt);
      if (queued === null || done === null || queued < scheduled || done < previousEnd || done > updatedMs) return false;
      scheduled = queued;
      firstEnd ??= done;
      previousEnd = done;
    }
    if (firstEnd === undefined || scheduled > firstEnd) return false;
    // Both operating segments must fit their wall-clock windows. Downtime can
    // lengthen either window; it never adds operating time to the ledger.
    if (live && i + width === jobs.length && (lastAdmission > start - startedMs + liveClockToleranceMs
        || operatingMs - lastAdmission > updatedMs - scheduled + liveClockToleranceMs)) return false;
  }
  return true;
}

function tally() {
  return { audits: 0, trials: 0, changed: 0, ids: new Set<string>(),
    survivors: new Set<string>(), inconclusive: new Set<string>() };
}

type Tally = ReturnType<typeof tally>;

function addAudit(total: Tally, audit: AuditResult, changed: boolean) {
  total.audits++;
  total.trials += audit.observations.size;
  if (changed) total.changed++;
  for (const id of audit.observations.keys()) total.ids.add(id);
  for (const id of audit.survivorIds) total.survivors.add(id);
  for (const id of audit.inconclusiveIds) total.inconclusive.add(id);
}

function validateTargets(raw: unknown, targets: Map<string, Tally>): boolean {
  if (!Array.isArray(raw) || raw.length !== targets.size) return false;
  const seen = new Set<string>();
  for (const row of raw) {
    if (!isRecord(row) || typeof row.target !== "string" || seen.has(row.target)) return false;
    const total = targets.get(row.target);
    if (!total || row.audits !== total.audits || !validateCoverage(row, total)) return false;
    seen.add(row.target);
  }
  return true;
}

function validateCoverage(raw: unknown, { trials, ids, survivors, inconclusive, changed }: Tally): boolean {
  if (!isRecord(raw)) return false;
  const covSurvivors = parseStringArray(raw.survivors);
  const covInconclusive = parseStringArray(raw.inconclusive);
  return nonNegInt(raw.trials) && raw.trials === trials
    && raw.unique === ids.size && raw.repeated === trials - ids.size
    && nonNegInt(raw.changed) && raw.changed === changed
    && covSurvivors !== null && covSurvivors.every(isHex20) && sameSet(covSurvivors, survivors)
    && covInconclusive !== null && covInconclusive.every(isHex20) && sameSet(covInconclusive, inconclusive);
}

function validateFailures(rawFailures: unknown[], failedJobIds: ReadonlySet<string>): { valid: boolean; count: number } {
  let valid = true;
  const seen = new Set<string>();
  for (const entry of rawFailures) {
    if (!isRecord(entry) || typeof entry.jobId !== "string" || typeof entry.failure !== "string" || !entry.failure.length) {
      valid = false;
      continue;
    }
    if (seen.has(entry.jobId) || !failedJobIds.has(entry.jobId)) valid = false;
    seen.add(entry.jobId);
  }
  if (seen.size !== failedJobIds.size) valid = false;
  return { valid, count: rawFailures.length };
}

function validateIdList(value: unknown, expected: readonly string[], required: boolean, ordered = false): boolean {
  if (value === undefined) return !required;
  const parsed = parseStringArray(value);
  if (!parsed) return false;
  return ordered ? sameArray(parsed, expected) : sameSet(parsed, new Set(expected));
}

function parseGitStart(data: Record<string, unknown>, snapshot: string | null): {
  valid: boolean; present: boolean; revision: string | null; cleanStart: boolean | null;
} {
  if (data.gitAtStart === undefined) return { valid: true, present: false, revision: null, cleanStart: null };
  if (!isRecord(data.gitAtStart)) return { valid: false, present: true, revision: null, cleanStart: null };
  const rawRevision = data.gitAtStart.revision;
  const rawDirty = data.gitAtStart.dirty;
  const revisionOk = rawRevision === null || (sha(rawRevision) && rawRevision.toLowerCase() !== snapshot);
  const dirtyOk = rawDirty === null || typeof rawDirty === "boolean";
  return {
    valid: revisionOk && dirtyOk,
    present: true,
    revision: revisionOk && sha(rawRevision) ? rawRevision.toLowerCase() : null,
    cleanStart: typeof rawDirty === "boolean" ? !rawDirty : null,
  };
}

// Summaries predating M6 have a content digest, not a Git revision. Never
// infer a Git binding from it, even if both are 64 hexadecimal characters.
export function workflowEvidence(input: unknown, shiftId: string): Workflow {
  return inspectWorkflow(input, shiftId).workflow;
}

// A well-formed offline ledger can be explored, but never establishes live completion.
export function inspectWorkflow(input: unknown, shiftId: string): { consistent: boolean; workflow: Workflow } {
  const data = record(input);
  const updatedMs = parseTimestamp(data.updatedAt);
  if (!validId(shiftId) || data.shift_id !== shiftId || data.status !== "completed" || updatedMs === null) {
    throw new Error("Expected completed shift");
  }
  const jobs = list(data.jobs).map(item => record(item));
  const pending = list(data.pending);
  const rawFailures = list(data.failures);
  const mutations = record(data.mutations);
  if (!nonNegInt(mutations.detected) || !nonNegInt(mutations.survived) || !nonNegInt(mutations.inconclusive)) {
    throw new Error("Invalid totals");
  }

  const live = data.mode === "live";
  const snapshot = isHex64(data.snapshot) ? data.snapshot : null;
  const config = parseConfig(data.config);
  const calls = data.calls === undefined ? null : parseCalls(data.calls);
  const startedMs = parseTimestamp(data.startedAt);
  const git = parseGitStart(data, snapshot);

  let complete = (live || data.mode === "offline-test") && snapshot !== null && config !== null && git.valid
    && validateReservations(data, jobs, config, calls, git.present)
    && validateTiming(data, config, jobs, startedMs, updatedMs, live)
    && jobs.length === data.scheduled && jobs.length === data.completed
    && jobs.length === data.audits && pending.length === 0;

  const seenJobs = new Set<string>();
  const seenReports = new Set<string>();
  const seenApps = new Set<string>();
  const offeredSeen = new Set<string>();
  const total = tally();
  const targets = new Map<string, Tally>();
  const previous = new Map<string, Map<string, string>>();
  const actualVerified = new Set<string>();
  const failedJobIds = new Set<string>();
  const completedIds: string[] = [];
  const verifiedJobIds: string[] = [];
  const inconclusiveJobIds: string[] = [];
  const changedJobIds: string[] = [];
  let totalDetected = 0;
  let totalSurvived = 0;
  let totalInconclusive = 0;
  let outstandingVerifications = 0;

  for (const [index, job] of jobs.entries()) {
    const checked = validateJob(job, index, shiftId, snapshot, config, live, calls,
      seenJobs, seenReports, seenApps, offeredSeen);
    if (!checked.valid) complete = false;
    if (checked.id) completedIds.push(checked.id);
    if (checked.failed) failedJobIds.add(checked.id ?? `job-${index}`);
    if (checked.outstanding) outstandingVerifications++;
    if (checked.valid && checked.verifiedCandidate) {
      actualVerified.add(checked.verifiedCandidate);
      if (checked.id) verifiedJobIds.push(checked.id);
    }
    if (checked.hasInconclusiveReceipt && checked.id) inconclusiveJobIds.push(checked.id);
    if (checked.hasChanges && checked.id) changedJobIds.push(checked.id);
    totalDetected += checked.audit.detected;
    totalSurvived += checked.audit.survived;
    totalInconclusive += checked.audit.inconclusive;
    if (typeof job.target === "string") {
      const group = targets.get(job.target) ?? tally();
      const prior = previous.get(job.target);
      const current = checked.audit.observations;
      // Python selects a deterministic prefix in source order. Only the
      // observations can vary; mutation identities include the source path.
      if (prior && !sameArray([...current.keys()], [...prior.keys()])) complete = false;
      const changes: string[] = [];
      for (const [id, outcome] of current) {
        if (total.ids.has(id) && !group.ids.has(id)) complete = false;
        if (prior && prior.get(id) !== outcome) changes.push(id);
      }
      if (!validateIdList(job.changes, changes, true)) complete = false;
      previous.set(job.target, current);
      addAudit(group, checked.audit, checked.hasChanges);
      targets.set(job.target, group);
    }
    addAudit(total, checked.audit, checked.hasChanges);
  }

  if (mutations.detected !== totalDetected || mutations.survived !== totalSurvived
      || mutations.inconclusive !== totalInconclusive) {
    complete = false;
  }

  const actualUnresolved = [...total.survivors].filter(id => !actualVerified.has(id));
  // A declared list is a cross-check, not evidence that a verification ran.
  if (!validateIdList(data.verifiedMutations, [...actualVerified], git.present)
      || !validateIdList(data.unresolved, actualUnresolved, git.present)) complete = false;

  if ((git.present || data.coverage !== undefined) && !validateCoverage(data.coverage, total)) complete = false;
  if ((git.present || data.byTarget !== undefined) && !validateTargets(data.byTarget, targets)) complete = false;

  if (!validateIdList(data.completedIds, completedIds, git.present, true)
      || !validateIdList(data.verified, verifiedJobIds, git.present)
      || !validateIdList(data.inconclusive, inconclusiveJobIds, git.present)
      || !validateIdList(data.changedObservations, changedJobIds, git.present)) {
    complete = false;
  }

  const failures = validateFailures(rawFailures, failedJobIds);
  if (!failures.valid) complete = false;

  const workflow = {
    shiftId,
    completedAt: new Date(updatedMs).toISOString(),
    revision: git.revision,
    cleanStart: git.cleanStart,
    complete: live && complete,
    failures: Math.max(failures.count, failedJobIds.size),
    unresolved: actualUnresolved.length,
    verifiedGaps: actualVerified.size,
    inconclusiveMutations: Math.max(mutations.inconclusive, totalInconclusive),
    outstandingVerifications,
  };
  return { consistent: complete, workflow };
}

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AlternativeError, alternativeReview } from "./alternative.ts";
import { proposal, regressionTest, reviewReport, selection, selectionCategory, type Candidate } from "./contracts.ts";
import { AuthorFailure, authorTest, type Author, type Generation, type Worker } from "./author.ts";
import { Diagnostic, ProposalError } from "./diagnostics.ts";
import { runAdapter } from "./python.ts";
import { finalVerdict, matrix, nondiscriminating, publish, type Times, type Verification } from "./repairReport.ts";
import { alternativeDirectory, claim, directory, readPrivate, restore, writeAtomic, type State } from "./storage.ts";

const now = () => new Date().toISOString();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type Identity = { snapshot: string; target: string; tests: string };
type Progress = {
  key: string; identity: Identity | null; times: Times; result?: Verification; verdict?: string;
  generation?: Generation; repetitions?: Verification[]; binding?: string;
};

const filename = (mode: Author) => mode === "template" ? "repair.json" : `repair-${mode}.json` as const;
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const binding = (p: Progress) => hash([p.key, p.identity, p.generation, p.repetitions]);

function python(request: object, action: "prepare" | "validate" | "verify") {
  // Send test text through stdin, not process arguments. Do not forward model settings.
  const timeout = action === "verify" ? 90_000 : 15_000;
  return JSON.parse(runAdapter("integrations.repair", [], timeout, JSON.stringify({ ...request, action })));
}

function checkedReport(state: State) {
  const { rows, digest } = reviewReport(state.report);
  if (!isDeepStrictEqual(rows, state.rows)
      || (state.reportDigest !== undefined && state.reportDigest !== digest)) {
    throw new Error("Report changed");
  }
  return { rows, digest };
}

function checkedScout(state: State, rows: Candidate[]) {
  if (state.status === "no-candidate" && !rows.length && isDeepStrictEqual(state.decisions, {})) {
    return undefined;
  }
  const scout = state.decisions.scout;
  if (state.status !== "succeeded" || state.checkpoint?.phase !== "finished" || !scout) {
    throw new Error("Incomplete review");
  }
  const checked = selection(JSON.stringify({ mutation_id: scout.candidate.mutation_id, gap: scout.gap }), rows);
  if (!isDeepStrictEqual(checked, scout)) throw new Error("Invalid selection");
  return checked.candidate;
}

function save(dir: string, progress: Progress) {
  const mode = progress.generation?.author ?? "template";
  if (mode !== "template") progress.binding = binding(progress);
  writeAtomic(dir, filename(mode), JSON.stringify(progress, null, 2));
}

function recover(dir: string, key: string, identity: Identity | null, started: string, author: Author,
  requireCompleted = false): Progress {
  const saved = readPrivate(dir, filename(author)) as Progress | undefined;
  if (requireCompleted && !saved?.verdict) throw new AlternativeError("Complete the primary verification first");
  if (saved === undefined) {
    const progress: Progress = { key, identity, times: { started_at: started, validated_at: now() } };
    if (author !== "template") {
      progress.generation = { author, attempts: 0 };
      progress.repetitions = [];
    }
    save(dir, progress);
    return progress;
  }
  if (saved.key !== key || !isDeepStrictEqual(saved.identity, identity)) throw new Error("Stale progress");
  const { times, result, verdict } = saved;
  const stages = ["started_at", "validated_at", "prepared_at", "verified_at", "completed_at"];
  if (!times.started_at || !times.validated_at || Object.entries(times).some(([stage, value]) =>
    !stages.includes(stage) || typeof value !== "string" || new Date(value).toISOString() !== value)) {
    throw new Error("Invalid timestamps");
  }
  const supervised = author !== "template";
  const { generation, repetitions } = saved;
  if (supervised) {
    if (saved.binding !== binding(saved) || generation?.author !== author || result !== undefined
        || !Number.isInteger(generation.attempts) || generation.attempts < 0 || generation.attempts > 2
        || !Array.isArray(repetitions) || repetitions.length > 3
        || (times.prepared_at ? !generation.attempts || typeof generation.text !== "string"
          || generation.fingerprint !== fingerprint(generation.text)
          : generation.text !== undefined || generation.fingerprint !== undefined)) {
      throw new Error("Invalid author progress");
    }
  } else if (generation || repetitions) throw new Error("Mismatched author");
  const results = repetitions ?? (result ? [result] : []);
  for (const item of results) matrix(item, supervised);
  const complete = results.length === (supervised ? 3 : 1);
  if ((!identity && times.prepared_at) || (complete !== !!times.verified_at)
      || (results.length && !times.prepared_at) || (!!verdict !== !!times.completed_at)
      || (verdict && ((identity && !complete) || verdict !== finalVerdict(results, author)))) {
    throw new Error("Invalid stage sequence");
  }
  return saved;
}

function checkPrimary(progress: Progress, author: Author, input: object) {
  const results = progress.repetitions ?? (progress.result ? [progress.result] : []);
  if (!nondiscriminating(results, author)) {
    throw new AlternativeError("Primary evidence must show consistent passes on both versions");
  }
  if (author === "template") return;
  if (progress.generation?.attempts !== 1) throw new AlternativeError("No remaining author call budget");
  // Reclassify the original receipts without starting any test or replacing a missing receipt.
  for (const [index, saved] of results.entries()) {
    const verified = python({ ...input, text: progress.generation.text, author,
      repetition: index + 1, replay_only: true }, "verify");
    if (!isDeepStrictEqual(verified, saved)) throw new AlternativeError("Primary evidence changed");
  }
}

export type RepairHooks = {
  snapshot: string;
  reserve: (kind: "author" | "reviewer") => void;
  verifying: () => void;
};

export async function repair(runId: string, worker?: Worker, alternative = false, hooks?: RepairHooks) {
  const author = worker?.mode ?? "template";
  let generation: Generation = { author, attempts: 0 };
  let results: Verification[] = [];
  const appDir = directory(runId, false);
  const release = claim(appDir);
  let category: string | undefined;
  const started = now();
  let candidate: Candidate | undefined;
  let failure = "Invalid application state";
  try {
    const state = restore(appDir, runId);
    failure = "Stale or invalid original report";
    const { rows, digest } = checkedReport(state);
    failure = "Incomplete review or invalid Scout selection";
    candidate = checkedScout(state, rows);
    failure = "Invalid Reviewer proposal";
    if (candidate && state.decisions.reviewer === undefined) throw new ProposalError("missing_review");
    let review = candidate ? proposal(JSON.stringify(state.decisions.reviewer), candidate) : undefined;
    if (!isDeepStrictEqual(review, state.decisions.reviewer)) throw new ProposalError("noncanonical_review");
    const eligible = candidate && review?.kind === "case";
    let text = !worker && candidate && review?.kind === "case" ? regressionTest(candidate, review) : undefined;
    const request = { report: state.report, report_digest: digest, mutation_id: candidate?.mutation_id };
    let key = hash([runId, request, state.decisions, worker ? author : text]);
    failure = "Candidate or project snapshot unavailable";
    // Recompute from the current project even when a final verdict is already durable.
    const identity: Identity | null = eligible ? python(request, "prepare") : null;
    if (eligible && (!identity || identity.target !== candidate?.path || !/^[a-f0-9]{64}$/.test(identity.snapshot))) {
      throw new Error("Invalid identity");
    }
    if (eligible && hooks && identity?.snapshot !== hooks.snapshot) throw new Error("Stale shift");
    failure = "Stale or invalid repair progress";
    let dir = appDir;
    if (alternative) {
      const previous = selectionCategory(candidate, review);
      if (!candidate || !previous || !identity) throw new AlternativeError("No eligible selection case");
      const primary = recover(appDir, key, identity, started, author, true);
      checkPrimary(primary, author, { ...request, identity, proposal: review, run_id: runId });
      dir = alternativeDirectory(appDir);
      failure = "Independent Reviewer request failed";
      const reviewKey = hash([runId, request, identity, state.decisions]);
      review = await alternativeReview(dir, reviewKey, state.calls.reviewer, candidate, previous,
        () => hooks?.reserve("reviewer"));
      text = !worker && review.kind === "case" ? regressionTest(candidate, review) : undefined;
      key = hash([reviewKey, review, author, text]);
      failure = "Stale or invalid alternative progress";
    }
    category = selectionCategory(candidate, review);
    const progress = recover(dir, key, review?.kind === "case" ? identity : null, started, author);
    const input = { ...request, identity, text, proposal: review, ...(alternative ? { alternative: true } : {}) };
    if (worker && candidate && review?.kind === "case") {
      generation = progress.generation!;
      results = progress.repetitions!;
      failure = "Worker unavailable; check installation, authorization and permissions";
      const limit = alternative ? 1 : 2;
      if (generation.attempts > limit) throw new Error("Invalid attempt count");
      while (!progress.times.prepared_at && generation.attempts < limit) {
        hooks?.reserve("author");
        generation.attempts++;
        save(dir, progress); // Consume the attempt before launching, even across a crash.
        const draft = await authorTest(worker, candidate, review, generation.attempts > 1);
        failure = "Python validation unavailable or project changed";
        if (python({ ...input, text: draft }, "validate").valid !== true) continue;
        generation.text = draft;
        generation.fingerprint = fingerprint(draft);
        progress.times.prepared_at = now();
        save(dir, progress);
      }
      if (!progress.times.prepared_at) throw new AuthorFailure(alternative
        ? "No valid alternative within remaining author budget" : "No valid test within two attempts");
      const prepared = { ...input, text: generation.text, run_id: runId, author };
      failure = "Invalid saved test or stale snapshot";
      const validation = python(prepared, "validate");
      if (validation.valid !== true) throw new Error("Invalid test");
      failure = "Verification interrupted or evidence unavailable";
      hooks?.verifying();
      for (let repetition = 1; repetition <= 3; repetition++) {
        // Reclassify saved raw attempts, not just the cached verdict. Never rerun a
        // completed matrix to silently replace missing or conflicting evidence.
        const prior = results[repetition - 1];
        const result: Verification = python({ ...prepared, repetition, replay_only: !!prior }, "verify");
        for (const row of matrix(result, true)) {
          if (row.intended_assertion && row.assertion_id !== validation.site.assertion_id) {
            throw new Error("Unexpected assertion");
          }
        }
        if (prior) {
          if (!isDeepStrictEqual(prior, result)) throw new Error("Conflicting results");
          continue;
        }
        results.push(result);
        if (results.length === 3) progress.times.verified_at = now();
        save(dir, progress);
      }
    }
    if (text && !progress.times.prepared_at) {
      failure = "Python contract rejected the proposed test";
      if (python(input, "validate").valid !== true) throw new Error("Invalid test");
      progress.times.prepared_at = now();
      save(dir, progress);
    }
    if (text) generation.fingerprint = fingerprint(text);
    if (text && !progress.result) {
      failure = "Verification interrupted or evidence unavailable";
      const result: Verification = python(input, "verify");
      matrix(result);
      progress.result = result;
      progress.times.verified_at = now();
      save(dir, progress);
    }
    if (progress.result) results = [progress.result];
    failure = "Unable to persist repair results";
    if (!progress.verdict) {
      progress.verdict = finalVerdict(results, author);
      progress.times.completed_at = now();
      save(dir, progress);
    }
    const receipt = publish(runId, candidate, progress.times, results, generation, undefined, alternative, category);
    const canRetry = !alternative && !!category && state.calls.reviewer === 1
      && generation.attempts === 1 && nondiscriminating(results, author);
    return { ...receipt, canRetry, failure: null };
  } catch (error) {
    if (error instanceof ProposalError) {
      failure = `Invalid Reviewer proposal: ${error.issue}`;
      console.error(error.detail);
    }
    const receipt = publish(runId, candidate, { started_at: started, completed_at: now() }, results, generation,
      error instanceof AuthorFailure || error instanceof AlternativeError ? error.message : failure, alternative, category);
    if (!hooks) process.exitCode = 1;
    const reason = error instanceof Diagnostic ? error.detail : error instanceof AuthorFailure
      ? error.message === "Author worker timed out" ? "AUTHOR_TIMEOUT" : "AUTHOR_FAILED"
      : (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT" ? "TIMEOUT" : "REJECTED";
    return { ...receipt, canRetry: false, failure: reason };
  } finally {
    release();
  }
}

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { repair } from "./repair.ts";
import type { GitState, Quality } from "../integrations/sonarCloud.ts";
import { runAdapter, shiftLock } from "./python.ts";
import { writeAtomic } from "./storage.ts";

export const catalog = ["isolation", "policies", "scoring", "mutations", "verification", "regression", "omega_reports"] as const;
export type Target = typeof catalog[number];
export type Config = {
  durationMinutes: number; intervalMinutes: number; maxModelCalls: number; maxAuthorCalls: number;
  targets: Target[];
};
export type Audit = {
  status: "COMPLETED" | "BASELINE_FAILED" | "BUDGET_EXHAUSTED"; baseline: string;
  detected: number; survived: number; inconclusive: number; digest: string;
  trials: { id: string; classification: string; outcome: string }[];
};
export type Call = "scout" | "reviewer" | "author";
export type Stage = "audit" | "review" | "primary" | "alternative" | "done";
type Receipt = Awaited<ReturnType<typeof repair>>;
export type Job = {
  id: string; round: number; target: Target; snapshot: string; scheduledAt: string; stage: Stage;
  reportId: string; applicationId: string; audit?: Audit; candidates: string[]; offered: string[]; changes: string[];
  primary?: Receipt; alternative?: Receipt; result?: string; failure?: string; completedAt?: string;
};
export type ShiftEvent = {
  utc: string; stage: string; durationMs: number; jobId: string | null; result: string;
};
export type Shift = {
  id: string; snapshot: string; pythonSnapshot: string; mode: "live" | "offline-test";
  config: Config; status: "running" | "paused" | "completed" | "stale";
  startedAt: string; updatedAt: string; pid: number; restarts: string[];
  operatingMs: number; idleMs: number; auditMs: number; agentMs: number;
  calls: Record<Call, number>; nextDueMs: number; round: number; jobs: Job[]; events: ShiftEvent[];
  authorUntil?: number;
  gitAtStart?: GitState;
  quality?: Quality;
};
export const newId = () => randomBytes(16).toString("hex");
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const validId = (id: string) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
export const jobId = (s: Pick<Shift, "id" | "snapshot">, round: number, target: Target) => digest([s.id, s.snapshot, round, target]);

export function validateConfig(c: Config) {
  const valid = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
  if (!valid(c.durationMinutes, 1, 1440) || !valid(c.intervalMinutes, 1, 1440)
      || !valid(c.maxModelCalls, 0, 1000) || !valid(c.maxAuthorCalls, 0, 1000)
      || c.targets[0] !== "isolation" || c.targets[1] !== "policies"
      || c.targets.some(t => !catalog.includes(t)) || new Set(c.targets).size !== c.targets.length
      || Math.ceil(c.durationMinutes / c.intervalMinutes) * c.targets.length > 1500) {
    throw new Error("Invalid shift configuration");
  }
}

function createDir(path: string, mode = 0o700) {
  try {
    mkdirSync(path, { mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function safeDir(path: string, create: boolean, ownerOnly = true) {
  if (create) createDir(path, 0o700);
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & (ownerOnly ? 0o077 : 0o022))) {
    throw new Error("Unsafe directory");
  }
}

export function shiftDirectory(id: string, create = false, reports = false) {
  if (!validId(id)) throw new Error("Invalid shift ID");
  const base = reports ? "runs" : ".omega";
  safeDir(base, create, !reports);
  const parent = join(base, "nightshift");
  safeDir(parent, create, !reports);
  const path = join(parent, id);
  // Published historical directories may be 0755 for read-only inspection, while
  // writable runtime destinations and private state always require 0700.
  if (create && !reports) mkdirSync(path, { mode: 0o700 });
  safeDir(path, create && reports, !reports || create);
  return path;
}

export async function exclusive<T>(dir: string, execute: () => Promise<T>) {
  const fd = openSync(join(dir, "lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error("Unsafe lock");
    return await shiftLock.run(fd, async () => {
      runAdapter("integrations.nightshift", ["lock"], 10_000);
      return execute();
    });
  } finally {
    closeSync(fd);
  }
}

export function persist(dir: string, state: Shift) {
  writeAtomic(dir, "state.json", JSON.stringify({ version: 1, state, checksum: digest(state) }));
}

export function loadShift(id: string): Shift {
  const path = join(shiftDirectory(id), "state.json");
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 32_000_000) {
    throw new Error("Unsafe shift state");
  }
  const { version, state, checksum } = JSON.parse(readFileSync(path, "utf8"));
  const s: Shift = state;
  if (version !== 1 || checksum !== digest(s) || s.id !== id || !/^[a-f0-9]{64}$/.test(s.snapshot)
      || !/^[a-f0-9]{64}$/.test(s.pythonSnapshot)) throw new Error("Invalid shift state");
  validateConfig(s.config);
  const seen = new Set<string>();
  for (const job of s.jobs) {
    if (!s.config.targets.includes(job.target) || job.snapshot !== s.snapshot || seen.has(job.id)
        || job.id !== jobId(s, job.round, job.target) || !validId(job.reportId) || !validId(job.applicationId)
        || !["audit", "review", "primary", "alternative", "done"].includes(job.stage)) throw new Error("Invalid job");
    seen.add(job.id);
  }
  for (const role of ["scout", "reviewer", "author"] as const) {
    if (s.calls[role] !== s.events.filter(e => e.stage === role && e.result === "reserved").length) {
      throw new Error("Invalid call ledger");
    }
  }
  return s;
}

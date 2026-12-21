import { randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  renameSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowRunStatus } from "@future-agi/omega-core";
import type { Candidate } from "./contracts.ts";
import type { Decisions } from "./team.ts";
import { Diagnostic } from "./diagnostics.ts";

export type State = {
  runId: string;
  report: string;
  reportDigest?: string;
  rows: Candidate[];
  decisions: Decisions;
  calls: { scout: number; reviewer: number };
  activity: { utc: string; event: string }[];
  checkpoint?: AgentWorkflowCheckpoint;
  status: "running" | AgentWorkflowRunStatus | "no-candidate";
};

function privateDirectory(path: string) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error("Expected owner-only storage");
  }
}

export function directory(runId: string, create: boolean) {
  if (!/^[0-9a-f]{32}$/.test(runId)) throw new Error("Invalid application ID");
  if (create) mkdirSync(".omega", { mode: 0o700, recursive: true });
  privateDirectory(".omega");
  const dir = join(".omega", runId);
  if (create) mkdirSync(dir, { mode: 0o700 });
  privateDirectory(dir);
  return dir;
}

// Local, single-host runs: never race two live processes through the same checkpoint.
export function claim(dir: string) {
  const path = join(dir, "owner");
  try {
    symlinkSync(String(process.pid), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number(readlinkSync(path));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw error;
    try {
      process.kill(pid, 0);
      throw new Error("Already running");
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== "ESRCH") throw probe;
    }
    unlinkSync(path);
    symlinkSync(String(process.pid), path);
  }
  return () => unlinkSync(path);
}

export function restore(dir: string, runId: string): State {
  try {
    return readState(dir, runId);
  } catch {
    throw new Diagnostic("checkpoint", "read_failed");
  }
}

export function alternativeDirectory(dir: string) {
  const path = join(dir, "alternative");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  privateDirectory(path);
  return path;
}

export function readPrivate(dir: string, name: "state.json" | "review.json" | "repair.json" | "repair-tirion.json" | "repair-scripted.json"): unknown {
  const path = join(dir, name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 2_000_000 || (info.mode & 0o077)) {
    throw new Error("Invalid state");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

export function reportDirectory(runId: string) {
  if (!/^[0-9a-f]{32}$/.test(runId)) throw new Error("Invalid application ID");
  mkdirSync("reports", { recursive: true, mode: 0o700 });
  if (!lstatSync("reports").isDirectory()) throw new Error("Invalid report directory");
  const dir = join("reports", runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privateDirectory(dir);
  return dir;
}

function readState(dir: string, runId: string): State {
  const state = readPrivate(dir, "state.json") as State;
  if (state.runId !== runId || (state.status !== "no-candidate" && !state.checkpoint?.graphFingerprint)) {
    throw new Error("Invalid checkpoint");
  }
  return state;
}

// Persist the decision, call budget, UTC log and Omega boundary as one atomic unit.
export function save(dir: string, state: State, event: string) {
  state.activity.push({ utc: new Date().toISOString(), event });
  try {
    writeAtomic(dir, "state.json", JSON.stringify(state, null, 2));
  } catch {
    throw new Diagnostic("checkpoint", "write_failed");
  }
}

export function writeAtomic(dir: string, name: string, contents: string) {
  const tmp = join(dir, `${randomUUID()}.tmp`);
  const file = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(file, contents);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(tmp, join(dir, name));
  const folder = openSync(dir, "r");
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

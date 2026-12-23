import { lstatSync, mkdirSync } from "node:fs";
import { validId } from "../agents/nightshiftStorage.ts";
import { writeAtomic } from "../agents/storage.ts";
import { directories } from "./files.ts";
import { projectShift } from "./project.ts";
import { loadSupplements } from "./quality.ts";
import type { Snapshot } from "./types.ts";

const output = "dashboard/snapshots";

function existingIds() {
  try {
    return directories("runs/nightshift").filter(validId);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

export function selection(args: string[]): string[] | undefined {
  if (!args.length) return undefined;
  const ids: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const id = args[i + 1];
    if (args[i] !== "--shift" || !id || !validId(id) || ids.includes(id)) throw new Error("Invalid selection");
    ids.push(id);
  }
  return ids;
}

export function snapshot(ids?: string[]): Snapshot {
  const supplements = loadSupplements();
  const result: Snapshot = { version: 1, shifts: [], rejected: 0 };
  let budget = 64_000_000;
  for (const id of ids ?? existingIds()) {
    try {
      const evidence = projectShift(id, supplements);
      const bytes = Buffer.byteLength(JSON.stringify(evidence));
      if (bytes > budget) throw new Error("Snapshot too large");
      budget -= bytes;
      result.shifts.push(evidence);
    } catch {
      if (ids) throw new Error("Selected shift unavailable or inconsistent");
      result.rejected++;
    }
  }
  result.shifts.sort((a, b) => Date.parse(b.workflow.completedAt) - Date.parse(a.workflow.completedAt));
  return result;
}

export function publish(ids?: string[]) {
  const data = snapshot(ids);
  directories("dashboard");
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const info = lstatSync(output);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error("Unsafe output");
  writeAtomic(output, "evidence.json", JSON.stringify(data));
  return data;
}

if (import.meta.main) {
  try {
    const data = publish(selection(process.argv.slice(2)));
    console.log(`${data.shifts.length} completed shifts, ${data.rejected} rejected. ${output}/evidence.json`);
  } catch {
    console.error("Cannot export. Check --shift <32 lowercase hex>, completed public evidence and permissions.");
    process.exitCode = 1;
  }
}

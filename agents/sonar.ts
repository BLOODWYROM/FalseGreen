import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, renameSync, rmSync,
} from "node:fs";
import { join } from "node:path";
import { liveQuality } from "../integrations/sonarGit.ts";
import type { Status } from "../integrations/sonarCloud.ts";
import { qualityReport, renderQuality, workflowEvidence, type QualityReport } from "./qualityReport.ts";
import { shiftDirectory, validId } from "./nightshiftStorage.ts";
import { writeAtomic } from "./storage.ts";

export const exitCodes: Record<Status, number> = {
  PASSED: 0, FAILED: 1, PENDING: 2, STALE: 3, UNAVAILABLE: 4, UNKNOWN: 5,
};

export function readWorkflow(id: string) {
  const dir = shiftDirectory(id, false, true);
  const file = join(dir, "summary.json");
  const linkInfo = lstatSync(file);
  if (!linkInfo.isFile()) throw new Error("Invalid summary file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== linkInfo.dev || info.ino !== linkInfo.ino
        || info.uid !== process.getuid?.() || (info.mode & 0o022) || info.size > 32_000_000) {
      throw new Error("Unsafe summary");
    }
    return workflowEvidence(JSON.parse(readFileSync(fd, "utf8")), id);
  } finally {
    closeSync(fd);
  }
}

// Publish a pair by renaming a new directory. Never open any historical file
// for writing, and never take a destination or a file name from the CLI.
export function publishQuality(report: QualityReport) {
  const root = "quality-reports";
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("Unsafe destination");
  const dest = join(root, randomUUID());
  const staging = mkdtempSync(join(root, ".writing-"));
  try {
    writeAtomic(staging, "quality.json", JSON.stringify(report, null, 2) + "\n");
    writeAtomic(staging, "quality.md", renderQuality(report));
    renameSync(staging, dest);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const parent = openSync(root, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
  return dest;
}

export function parseOptions(args: string[]) {
  const [command, ...flags] = args;
  if (command !== "status" && command !== "report") throw new Error("Bad command");
  let json = false;
  let shift: string | undefined;
  while (flags.length) {
    const flag = flags.shift();
    if (flag === "--json" && !json) json = true;
    else if (flag === "--shift" && !shift && validId(flags[0] ?? "")) shift = flags.shift();
    else throw new Error("Bad option");
  }
  return { command, json, shift };
}

async function main(args: string[]) {
  const { command, json, shift } = parseOptions(args);
  const workflow = shift ? readWorkflow(shift) : null;
  const report = qualityReport(await liveQuality(), workflow ? "post-run" : "standalone", workflow);
  if (command === "report") console.error(`Evidence: ${publishQuality(report)}`);
  console.log(json ? JSON.stringify(report) : renderQuality(report));
  process.exitCode = exitCodes[report.quality.status];
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch {
    console.error("Unable to produce quality report. Check arguments, completed shift ID and directory permissions.");
    process.exitCode = 64;
  }
}

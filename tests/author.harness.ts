import { fileURLToPath } from "node:url";
import { repair } from "../agents/repair.ts";

const [id, scenario, alternative] = process.argv.slice(2);
if (!id || !scenario) throw new Error("Missing fixture arguments");
await repair(id, {
  mode: "scripted", args: [fileURLToPath(new URL("./author.worker.ts", import.meta.url)), scenario],
  timeoutMs: scenario === "timeout" ? 250 : 5_000,
}, alternative === "alternative");

// Only this harness swaps the transport, worker and idle clock. All audit and
// verification attempts use the real engine on the disposable checkout.
import { fileURLToPath } from "node:url";
import "./omega.transport.ts";
import { parseStart, runShift, type Clock } from "../agents/nightshift.ts";
import { exclusive, shiftDirectory } from "../agents/nightshiftStorage.ts";

const [id, scenario, ...args] = process.argv.slice(2);
if (!id || !scenario) throw new Error("Missing test arguments");
const config = args.length ? parseStart(args) : undefined;
const controller = new AbortController();
let milliseconds = 0;
const clock: Clock = {
  now: () => milliseconds,
  sleep: async ms => {
    if (scenario === "crash-idle" || (scenario === "kill-after-round" && milliseconds >= 30_000)) {
      process.kill(process.pid, "SIGKILL");
    }
    milliseconds += ms;
    if (scenario === "pause") controller.abort();
  },
};
const offline = globalThis.fetch;
let reviews = 0;
globalThis.fetch = async (url, init) => {
  const reviewer = JSON.parse(String(init?.body)).messages[0].content.includes("testInterface");
  if (reviewer) reviews++;
  process.env.SCENARIO = scenario;
  if (scenario === "alternative") process.env.SCENARIO = reviews === 1 ? "directory" : "normal";
  return offline(url, init);
};
const worker = {
  mode: "scripted" as const,
  args: [fileURLToPath(new URL("./author.worker.ts", import.meta.url)),
    scenario === "author-fail" ? "failure" : "selection"],
  timeoutMs: 5_000,
};
try {
  if (scenario === "contend") {
    await exclusive(shiftDirectory(id), async () => {
      await runShift(id, config, controller.signal, worker, clock);
    });
  } else {
    const s = await runShift(id, config, controller.signal, worker, clock);
    console.log(`status=${s.status}`);
  }
} catch {
  process.exitCode = 1;
}

import { execFileSync } from "node:child_process";
import { inspectQuality, type GitState } from "./sonarCloud.ts";
import { sha } from "./sonarPayload.ts";

// One read captures HEAD and tracked, staged and untracked changes. Do not
// refresh the index, run a repository fsmonitor hook, or pass tokens to Git.
export function checkout(): GitState {
  try {
    const output = execFileSync("/usr/bin/git", ["--no-optional-locks", "-c", "core.fsmonitor=false",
      "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "-z"], {
      encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"],
    }).split("\0");
    const head = output.find(line => line.startsWith("# branch.oid "))?.slice(13);
    return { revision: sha(head) ? head.toLowerCase() : null,
      dirty: output.some(line => line.length > 0 && !line.startsWith("# ")) };
  } catch {
    return { revision: null, dirty: null };
  }
}

export function liveQuality() {
  return inspectQuality({ request: fetch, token: process.env.SONAR_TOKEN ?? "" }, checkout);
}

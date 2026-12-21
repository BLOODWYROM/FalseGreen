import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOmegaWorkerRuntimeContract, LocalSandbox, runOmegaWorkerRuntimeSession,
  type SandboxRunCommand,
} from "@future-agi/omega-core";
import { brief, type Candidate, type Proposal } from "./contracts.ts";

// Script injection is for the offline integration harness only, never a CLI or env option.
export type Worker = { mode: "tirion"; unattended?: boolean } | { mode: "scripted"; args: string[]; timeoutMs: number };
export type Author = Worker["mode"] | "template";
export type Generation = {
  author: Author; attempts: number; fingerprint?: string; text?: string;
};

const interfaces = {
  validate_selection: `Import Path from pathlib and validate_selection from engine.isolation.
Only parameter: tmp_path. In order, use (tmp_path / "demo.py").touch(), (tmp_path / "tests").mkdir(),
(tmp_path / "tests/test_demo.py").touch(). Then try: validate_selection(tmp_path, Path(target), Path(tests))
with the two literal strings. except ValueError: actual = "ValueError"; else: actual = "accepted".
End with assert actual == the expected string.`,
  "ExecutionPolicy.should_retry": `Import ExecutionPolicy from engine.policies and Outcome from engine.verification.
No parameters. Assign policy = ExecutionPolicy(max_retries=n). End with
assert policy.should_retry(Outcome.NAME, retries_used=count) == the expected Python boolean.`,
  "ExecutionPolicy.execution_timeout": `Import ExecutionPolicy from engine.policies. No parameters.
Assign policy = ExecutionPolicy(timeout_seconds=t). Then try: actual = policy.execution_timeout(remaining_seconds=r)
except TimeoutError: actual = "TimeoutError". End with assert actual == the expected literal.`,
};

function prompt(candidate: Candidate, review: Proposal, revision: boolean) {
  return `${revision ? "Revision: the previous answer failed validation. " : ""}Return only ASCII Python source for one pytest test matching this exact case.
No tools, file changes, Markdown, comments, backslashes, decorators, helpers or other imports.
Use def test_regression, literal arguments, and one final direct equality assertion. Max 4096 bytes.
${brief(candidate)}
Proposal: ${JSON.stringify(review)}
${interfaces[candidate.function as keyof typeof interfaces]}`;
}

// Omega session previews are truncated. Capture the complete bounded answer, not a preview,
// and never interpret untrusted stdout as Omega supervisor events or persist stderr.
class AnswerSandbox extends LocalSandbox {
  answer = "";
  oversized = false;

  override async run(command: SandboxRunCommand) {
    const stop = new AbortController();
    const limit = (max: number) => {
      let bytes = 0;
      return (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > max) {
          this.oversized = true;
          stop.abort();
        }
      };
    };
    const result = await super.run({ ...command, signal: stop.signal,
      onStdoutChunk: limit(4096), onStderrChunk: limit(16_384) });
    if (result.truncated || Buffer.byteLength(result.stdout) > 4096) this.oversized = true;
    if (!this.oversized) this.answer = result.stdout;
    return { ...result, stdout: "", stderr: "" };
  }
}

export class AuthorFailure extends Error {}

function installedTirion() {
  const home = homedir();
  const path = join(home, ".local", "bin", "tirion");
  for (const part of [join(home, ".local"), join(home, ".local", "bin"), path]) {
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (!info || info.uid !== process.getuid?.() || (info.mode & 0o022)
        || (part === path ? !info.isFile() || !(info.mode & 0o100) : !info.isDirectory())) {
      throw new AuthorFailure("Trusted Tirion installation unavailable");
    }
  }
  return path;
}

export async function authorTest(worker: Worker, candidate: Candidate, review: Proposal, revision: boolean) {
  const command = worker.mode === "scripted" ? process.execPath : worker.unattended ? installedTirion() : "tirion";
  const root = mkdtempSync(join(tmpdir(), "falsegreen-author-"));
  const flags = ["--prompt", "-", "--format", "text", "--quiet", "--ephemeral", "--mode", "ask",
    "--access", "manual", "--prompt-permission-mode", "fail-on-ask", "--deny-tool", "*",
    "--no-subagents", "--no-memory-auto-save", "--max-model-requests", "1", "--timeout", "90"];
  const timeoutMs = worker.mode === "tirion" ? 95_000 : Math.min(worker.timeoutMs, 95_000);
  const sandbox = new AnswerSandbox({
    mode: "local", root, commandAllowlist: [command], timeoutMs, maxOutputBytes: 16_384,
    inheritEnv: false, env: worker.mode === "scripted" ? { HOME: root }
      : process.env.TIRION_HOME ? { TIRION_HOME: process.env.TIRION_HOME } : {},
  });
  try {
    const contract = createOmegaWorkerRuntimeContract({
      command, args: worker.mode === "tirion" ? flags : [...worker.args, ...flags],
      taskDelivery: "stdin", supportsControlFile: false, supportsStreaming: false,
      capabilityRefs: ["custom"],
    });
    const session = await runOmegaWorkerRuntimeSession(contract, {
      sandbox, timeoutMs, task: prompt(candidate, review, revision),
    });
    if (readdirSync(root).length) throw new AuthorFailure("Unexpected worker workspace changes");
    if (sandbox.oversized) throw new AuthorFailure("Worker output limit exceeded");
    if (session.timedOut || session.exitCode === 143) throw new AuthorFailure("Author worker timed out");
    if (session.status !== "succeeded") {
      throw new AuthorFailure("Worker failed; check installation, authorization and permissions");
    }
    return sandbox.answer;
  } finally {
    await sandbox.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

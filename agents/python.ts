import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Anchor the trusted installation to this module, not a report, the process cwd,
// PATH or VIRTUAL_ENV. The cwd may be a disposable project with no venv of its own.
export function projectPython(): string {
  const venv = fileURLToPath(new URL("../.venv", import.meta.url));
  const bin = join(venv, "bin");
  const launcher = join(bin, "python");
  try {
    if (!lstatSync(venv).isDirectory() || !lstatSync(bin).isDirectory()
        || !lstatSync(join(venv, "pyvenv.cfg")).isFile() || !statSync(launcher).isFile()) {
      throw new Error("Invalid virtual environment");
    }
    accessSync(launcher, constants.X_OK);
  } catch {
    throw new Error("Project .venv/bin/python is unavailable");
  }
  // macOS venv launchers may link to a framework Python. Executing the realpath
  // instead would lose the adjacent pyvenv.cfg and its installed packages.
  return launcher;
}

export function runAdapter(module: "integrations.omega_reports" | "integrations.repair",
  args: string[], timeout: number, input?: string): string {
  return execFileSync(projectPython(), ["-E", "-s", "-m", module, ...args], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, shell: false,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
    timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  });
}

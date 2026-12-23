import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object");
  return value as Record<string, unknown>;
}

function check(info: Stats, privateOnly: boolean) {
  if (info.uid !== process.getuid?.() || (info.mode & (privateOnly ? 0o077 : 0o022))) {
    throw new Error("Unsafe permissions");
  }
}

function pathParts(path: string) {
  const parts = path.split("/");
  if (parts.length > 5 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part.startsWith("."))) {
    throw new Error("Invalid path");
  }
  return parts;
}

function safeDirectory(parts: string[], privateOnly: boolean) {
  let dir = ".";
  for (const part of parts) {
    dir = join(dir, part);
    const info = lstatSync(dir);
    if (!info.isDirectory()) throw new Error("Unsafe directory");
    check(info, privateOnly);
  }
  return dir;
}

export function directories(path: string, privateOnly = false): string[] {
  const entries = readdirSync(safeDirectory(pathParts(path), privateOnly), { withFileTypes: true });
  if (entries.length > 4096) throw new Error("Too many entries");
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

// All callers supply fixed roots and validated IDs. Never follow an artifact
// link or read past the checked size, even if a file grows during export.
export function readText(path: string, maxBytes: number, privateOnly = false): string {
  const parts = pathParts(path);
  const file = parts.pop()!;
  const name = join(safeDirectory(parts, privateOnly), file);
  const link = lstatSync(name);
  if (!link.isFile() || link.nlink !== 1) throw new Error("Unsafe file");
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info, privateOnly);
    if (!info.isFile() || info.dev !== link.dev || info.ino !== link.ino || info.size > maxBytes) {
      throw new Error("Invalid artifact");
    }
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes) !== info.size || fstatSync(fd).size !== info.size) throw new Error("Changed file");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

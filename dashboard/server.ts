import { createServer, type IncomingMessage } from "node:http";
import { lstatSync } from "node:fs";
import { selection, snapshot } from "./export.ts";
import { directories, readText } from "./files.ts";

// Vite compiles the UI, but never serves source modules or the repository.
// Both modes use the same small, exact-route loopback server.
const host = "127.0.0.1";
const port = 5173;
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
  <rect width="36" height="36" rx="8" fill="#090d12"/>
  <path d="M5 18 14 27 31 8 M14 27V10" fill="none" stroke="#42dfab" stroke-width="4" stroke-linecap="round"/>
  <circle cx="14" cy="8" r="4" fill="#42dfab"/>
</svg>`;
const policies = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function serve(req: Pick<IncomingMessage, "headers" | "method" | "url">, data: string) {
  const route = req.url ?? "";
  const allowed = req.headers.host === `${host}:${port}` && req.method === "GET"
    && (!req.headers.origin || req.headers.origin === `http://${host}:${port}`);
  if (!allowed) return { status: 403 };
  if (route === "/evidence.json") return { status: 200, mime: "application/json", text: data };
  if (route === "/favicon.ico") return { status: 200, mime: "image/svg+xml", text: icon };
  const asset = /^\/assets\/[a-zA-Z0-9_-]+\.(js|css)$/.exec(route);
  // A selected shift is bookmarkable, but the query only ever returns the
  // same index. The browser selects from the operator-approved snapshot.
  const index = route === "/" || /^\/\?shift=[a-f0-9]{32}$/.test(route);
  if (!index && !asset) return { status: 404 };
  const mime = asset?.[1] === "js" ? "text/javascript" : "text/css";
  try {
    const text = readText("dashboard/ui/dist" + (asset ? route : "/index.html"), 4_000_000);
    return { status: 200, mime: asset ? mime : "text/html", text };
  } catch {
    return { status: 404 };
  }
}

export function localServer(ids?: string[]) {
  // Only the operator's CLI arguments select files. Never resolve a URL as a path.
  const data = JSON.stringify(snapshot(ids));
  return createServer((req, res) => {
    const { status, mime, text } = serve(req, data);
    if (mime) res.setHeader("Content-Type", `${mime}; charset=utf-8`);
    res.writeHead(status, policies).end(text);
  });
}

async function run() {
  const [mode, ...args] = process.argv.slice(2);
  const ids = selection(args);
  if (mode !== "build" && mode !== "dev" && mode !== "preview") throw new Error("Unknown mode");
  directories("dashboard/ui");
  if (lstatSync("dashboard/ui/dist", { throwIfNoEntry: false })) directories("dashboard/ui/dist");
  if (mode !== "preview") {
    const { build } = await import("vite");
    await build({ root: "dashboard/ui", configFile: false, envDir: false, publicDir: false,
      build: { watch: mode === "dev" ? {} : null } });
  }
  if (mode !== "build") {
    localServer(ids).listen(port, host, () => console.log(`FalseGreen: http://${host}:${port}/`));
  }
}

if (import.meta.main) {
  try { await run(); } catch {
    console.error("Dashboard unavailable. Check build, selection and local file permissions.");
    process.exitCode = 1;
  }
}

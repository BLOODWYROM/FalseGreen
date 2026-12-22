import { setTimeout as delay } from "node:timers/promises";
import {
  emptyMeasures, InvalidPayload, latest, measures, metricKeys, project, qualityGate,
  type Analysis, type Gate, type Measures,
} from "./sonarPayload.ts";

export type GitState = { revision: string | null; dirty: boolean | null };
export type Status = "PASSED" | "FAILED" | "PENDING" | "STALE" | "UNAVAILABLE" | "UNKNOWN";
export type Quality = {
  retrievedAt: string; project: typeof project; git: GitState; analysis: Analysis | null;
  revisionMatch: boolean | null; status: Status; gate: Gate | null; metrics: Measures;
  availableMetrics: string[]; problem: string | null;
};
export type Transport = (url: URL, options: RequestInit) => Promise<Response>;
type Client = { request: Transport; token?: string; timeoutMs?: number };
class Unavailable extends Error {}
const retryable = new Set([408, 429, 500, 502, 503, 504]);

async function readBody(response: Response, token?: string): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new InvalidPayload();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 512 * 1024) {
      await reader.cancel();
      throw new InvalidPayload();
    }
    chunks.push(value);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  // Refuse reflected credentials, including JSON-escaped strings, before projection.
  if (token && JSON.stringify(parsed).includes(token)) throw new InvalidPayload();
  return parsed;
}

async function get(client: Client, path: string, params: Record<string, string>): Promise<unknown> {
  const url = new URL(path, project.host);
  url.search = new URLSearchParams(params).toString();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (client.token) headers.Authorization = `Bearer ${client.token}`;
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(client.timeoutMs ?? 5_000);
    try {
      const response = await client.request(url, { method: "GET", redirect: "error", cache: "no-store", headers, signal });
      if (response.status === 200) return await readBody(response, client.token);
      await response.body?.cancel();
      if (attempt || !retryable.has(response.status)) throw new Unavailable(`HTTP_${response.status}`);
      const retryAfter = response.headers.get("retry-after");
      if (retryAfter && !/^[01]$/.test(retryAfter)) throw new Unavailable(`HTTP_${response.status}`);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof InvalidPayload) throw new InvalidPayload();
      if (error instanceof Unavailable) throw error;
      if (attempt) throw new Unavailable(signal.aborted ? "TIMEOUT" : "NETWORK");
    }
    await delay(1000);
  }
}

function decision(match: boolean | null, gate: Gate): Status {
  if (match === null) return "UNKNOWN";
  if (!match) return "STALE";
  if (gate.status === "OK") return "PASSED";
  return gate.status === "ERROR" ? "FAILED" : "UNKNOWN";
}

// The gate is pinned to one analysis. Measures are branch-scoped, so bracket
// the reads with two main analysis observations and discard any mixed result.
export async function inspectQuality(client: Client, gitState: () => GitState): Promise<Quality> {
  const before = gitState();
  const observation = (status: Status, problem: string | null, analysis: Analysis | null = null,
    gate: Gate | null = null, values = emptyMeasures()): Quality => {
    const git = { ...gitState() };
    const changed = before.revision !== git.revision;
    if (!git.dirty && before.dirty !== false) git.dirty = before.dirty;
    return {
      retrievedAt: new Date().toISOString(), project, git, analysis, gate, metrics: values,
      availableMetrics: metricKeys.filter(key => values[key] !== null),
      revisionMatch: git.revision && analysis?.revision ? git.revision === analysis.revision : null,
      status: changed ? "UNKNOWN" : status, problem: changed ? "HEAD_CHANGED" : problem,
    };
  };
  const current = async () => latest(await get(client, "/api/project_analyses/search",
    { project: project.key, branch: project.branch, p: "1", ps: "1" }));
  let analysis: Analysis | null = null;
  let gate: Gate | null = null;
  try {
    analysis = await current();
    if (!analysis) return observation("PENDING", "NO_ANALYSIS");
    gate = qualityGate(await get(client, "/api/qualitygates/project_status", { analysisId: analysis.id }));
    const values = measures(await get(client, "/api/measures/component",
      { component: project.key, branch: project.branch, metricKeys: metricKeys.join(",") }));
    const after = await current();
    if (analysis.id !== after?.id || analysis.timestamp !== after.timestamp || analysis.revision !== after.revision) {
      return observation("UNKNOWN", "ANALYSIS_CHANGED");
    }
    const match = before.revision && analysis.revision ? before.revision === analysis.revision : null;
    const state = decision(match, gate);
    const reason = !before.revision ? "NO_HEAD" : !analysis.revision ? "NO_REVISION"
      : state === "UNKNOWN" ? "UNDECIDED_GATE" : null;
    return observation(state, reason, analysis, gate, values);
  } catch (error) {
    return error instanceof Unavailable ? observation("UNAVAILABLE", error.message, analysis, gate)
      : observation("UNKNOWN", "INVALID_RESPONSE", analysis, gate);
  }
}

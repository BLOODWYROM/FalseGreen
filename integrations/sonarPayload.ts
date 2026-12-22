// Decode only the public fields used by FalseGreen. Never retain an API payload.
export const project = {
  name: "FalseGreen", key: "BLOODWYROM_FalseGreen", branch: "main",
  host: "https://sonarcloud.io", url: "https://sonarcloud.io/project/overview?id=BLOODWYROM_FalseGreen",
} as const;

export const metrics = {
  bugs: "Bugs", vulnerabilities: "Vulnerabilities", code_smells: "Code smells",
  security_rating: "Security rating", reliability_rating: "Reliability rating",
  sqale_rating: "Maintainability rating", duplicated_lines_density: "Duplicated lines (%)", coverage: "Coverage (%)",
} as const;
export type Metric = keyof typeof metrics;
export const metricKeys = Object.keys(metrics) as Metric[];
export type Measures = Record<Metric, number | null>;
export type Analysis = { id: string; revision: string | null; timestamp: string };
export type Condition = { metric: string; comparator: string | null; threshold: number | null; actual: number | null };
export type Gate = { status: "OK" | "ERROR" | "WARN" | "NONE"; failedConditions: Condition[] };
export const sha = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

export class InvalidPayload extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidPayload();
  return value as Record<string, unknown>;
}

const isoTimestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)$/;

export function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !isoTimestamp.test(value)) return null;
  // Date.parse normalizes February 30 and 24:00. Check the local calendar
  // date before applying the offset, which can legitimately change the day.
  const date = value.slice(0, 10);
  const day = Date.parse(date);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date
      || Number(value.slice(11, 13)) > 23) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function latest(payload: unknown): Analysis | null {
  const { analyses, paging } = object(payload);
  if (!Array.isArray(analyses) || analyses.length > 1) throw new InvalidPayload();
  if (paging !== undefined) {
    const { pageIndex, total } = object(paging);
    if (pageIndex !== 1 || typeof total !== "number" || !Number.isSafeInteger(total)
        || total < 0 || (total === 0) !== (analyses.length === 0)) throw new InvalidPayload();
  }
  if (!analyses.length) return null;
  const { key, date, revision } = object(analyses[0]);
  const ms = parseTimestamp(date);
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(key) || ms === null) throw new InvalidPayload();
  if (revision != null && !sha(revision)) throw new InvalidPayload();
  return { id: key, timestamp: new Date(ms).toISOString(), revision: revision?.toLowerCase() ?? null };
}

function numeric(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > 32 || !/^-?\d+(?:\.\d+)?$/.test(value)) throw new InvalidPayload();
  return Number(value);
}

export function qualityGate(payload: unknown): Gate {
  const { status, conditions } = object(object(payload).projectStatus);
  if (status !== "OK" && status !== "ERROR" && status !== "WARN" && status !== "NONE") throw new InvalidPayload();
  if (!Array.isArray(conditions) || conditions.length > 200) throw new InvalidPayload();
  const failedConditions: Condition[] = [];
  for (const entry of conditions) {
    const condition = object(entry);
    const { metricKey, comparator } = condition;
    if (typeof metricKey !== "string" || !/^[a-z][a-z0-9_]{0,99}$/.test(metricKey)
        || (comparator != null && (typeof comparator !== "string" || !["EQ", "NE", "GT", "LT"].includes(comparator)))) {
      throw new InvalidPayload();
    }
    if (condition.status === "OK" || condition.status === "NO_VALUE") continue;
    if (condition.status !== "ERROR" && condition.status !== "WARN") throw new InvalidPayload();
    failedConditions.push({ metric: metricKey, comparator: comparator ?? null,
      threshold: numeric(condition.errorThreshold), actual: numeric(condition.actualValue) });
  }
  if (status === "OK" && failedConditions.length) throw new InvalidPayload();
  return { status, failedConditions };
}

export function measures(payload: unknown): Measures {
  const component = object(object(payload).component);
  if (component.key !== project.key || !Array.isArray(component.measures)) throw new InvalidPayload();
  const result = emptyMeasures();
  const seen = new Set<string>();
  for (const item of component.measures) {
    const { metric, value } = object(item);
    if (typeof metric !== "string" || !Object.hasOwn(metrics, metric) || seen.has(metric)) throw new InvalidPayload();
    seen.add(metric);
    const n = numeric(value);
    if (n === null) continue;
    if (metric.endsWith("_rating")) {
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new InvalidPayload();
    } else if (metric === "coverage" || metric === "duplicated_lines_density") {
      if (n < 0 || n > 100) throw new InvalidPayload();
    } else if (!Number.isSafeInteger(n) || n < 0) throw new InvalidPayload();
    result[metric as Metric] = n;
  }
  return result;
}

export function emptyMeasures(): Measures {
  return Object.fromEntries(metricKeys.map(key => [key, null])) as Measures;
}

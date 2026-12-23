import type { Counts, Evidence } from "../types.ts";

const digits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export const number = (value: number) => digits.format(value);
export function duration(ms: number) {
  if (ms < 1000) return `${number(ms)} ms`;
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${number(ms / 1000)}s`;
}
export const timestamp = (utc: string) => new Date(utc).toLocaleString("en-GB", {
  timeZone: "UTC", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
}) + " UTC";
export const shiftLabel = (mode: Evidence["mode"]) => mode === "live" ? "Live shift · Completed" : "Offline test · Completed";
export const detection = (c: Counts) => c.detected + c.survived ? 100 * c.detected / (c.detected + c.survived) : null;
export const observations = (c: Counts) => c.detected + c.survived + c.inconclusive;
export const latestQuality = (d: Evidence) => d.supplement ?? d.completion;
export function sortedFilterOptions(names: readonly string[]): string[] {
  return [...new Set(names)].sort((a: string, b: string) => a.localeCompare(b));
}
export const orderedCases = (d: Evidence) => [...d.investigations].sort((a, b) => Number(b.result === "VERIFIED") - Number(a.result === "VERIFIED"));
export function recommendations(d: Evidence) {
  const actions = [...(latestQuality(d)?.actions ?? ["Collect a matching quality report before a release decision."])];
  if (d.workflow.verifiedGaps) actions.unshift("Review the assertions and add a maintained regression test after human review.");
  if (d.workflow.unresolved) actions.push("Prioritize unresolved survivors for boundary-case review. Survival is not proof of a defect.");
  if (d.counts.inconclusive) actions.push("Inspect inconclusive trials for errors, timeouts and collection mismatches.");
  if (d.workflow.failures) actions.unshift("Inspect workflow failures before relying on this shift.");
  return actions;
}

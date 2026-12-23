import { useState } from "react";
import { Check, CircleCheck, CircleHelp, Copy as CopyIcon, OctagonX, TriangleAlert } from "lucide-react";
import type { Mutation } from "../types.ts";
export { number, duration } from "./format.ts";

export function Copy({ value }: { value: string }) {
  const [message, setMessage] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(value); setMessage("Copied"); }
    catch { setMessage("Copy unavailable"); }
    setTimeout(() => setMessage(""), 2000);
  }
  return <button type="button" className="copy" onClick={copy} title={`Copy ${value}`} aria-label={`Copy ${value}`}>
    {message === "Copied" ? <Check /> : <CopyIcon />}<span role="status">{message}</span></button>;
}

export function Diff({ mutation }: { mutation: Mutation }) {
  const meta = mutation.metadata;
  if (!meta) return <p className="muted">No validated comparison metadata for this mutation.</p>;
  return <div className="diff" aria-label={meta.expression ? "Verified comparison" : "Operators only"}>
    <code><span aria-label="Original">−</span> {meta.original}</code>
    <code><span aria-label="Mutated">+</span> {meta.replacement}</code>
    {!meta.expression && <small>Operators only · source expression not verified</small>}
  </div>;
}

export function Badge({ value }: { value: string }) {
  const positive = ["PASSED", "VERIFIED", "READY", "DETECTED"].includes(value);
  const danger = ["FAILED", "BLOCKED", "ERROR", "REJECTED"].includes(value);
  const caution = ["NEEDS_REVIEW", "STALE", "PENDING", "SURVIVED", "INCONCLUSIVE"].includes(value);
  const Icon = positive ? CircleCheck : danger ? OctagonX : caution ? TriangleAlert : CircleHelp;
  return <span className={`badge ${positive ? "green" : danger ? "red" : caution ? "amber" : "muted"}`}>
    <Icon />{value.replaceAll("_", " ")}</span>;
}

export function Identifier({ value }: { value: string | null }) {
  return value ? <span className="identifier"><code title={value}>{value}</code><Copy value={value} /></span> : <span className="muted">Not recorded</span>;
}

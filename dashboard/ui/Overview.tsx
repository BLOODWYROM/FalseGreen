import { ArrowRight, ArrowUpRight, Binary, ChartNoAxesColumn, CheckCheck, CircleCheck, Clock3, Crosshair, GitCompareArrows, Layers3, ShieldCheck, Sparkles } from "lucide-react";
import type { Evidence, Mutation } from "../types.ts";
import { Badge, Diff } from "./common.tsx";
import { duration, latestQuality, number, observations } from "./format.ts";

function Metrics({ data: d }: { data: Evidence }) {
  const stats = [
    { title: "Operating time", value: duration(d.operatingMs), icon: Clock3, sub: `${duration(d.idleMs)} idle`, tone: "violet" },
    { title: "Jobs completed", value: `${number(d.completed)} / ${number(d.scheduled)}`, icon: CheckCheck, sub: `${d.workflow.failures} workflow failures`, tone: d.workflow.failures ? "red" : "green" },
    { title: "Unique mutations", value: number(d.mutations.length), icon: Binary, sub: `Across ${d.targets.length} targets`, tone: "violet" },
    { title: "Distinct survivors", value: number(d.mutations.filter(m => m.survived).length), icon: Crosshair, sub: `${number(d.workflow.unresolved)} unresolved`, tone: "amber" },
    { title: "Verified gaps", value: number(d.workflow.verifiedGaps), icon: CircleCheck, sub: "For human review", tone: "green" },
  ];
  return <section className="metrics panel" aria-label="Shift totals">{stats.map(({ title, value, sub, icon: Icon, tone }) =>
    <div key={title}><span><Icon className={tone}/>{title}</span><strong>{value}</strong><small>{sub}</small></div>)}</section>;
}

function Finding({ mutation, data }: { mutation: Mutation; data: Evidence }) {
  const item = data.investigations.find(i => i.mutationId === mutation.id);
  const checks = item?.alternative ?? item?.primary;
  const meta = mutation.metadata;
  return <article className="panel padded finding">
    <div className="spread"><span className="eyebrow green"><GitCompareArrows /> Verified regression gap</span>
      <a className="mono muted" href={`#mutations/${mutation.id}`}>{mutation.id.slice(0, 10)} <ArrowUpRight /></a></div>
    <h2>{meta ? `${meta.function}()` : mutation.target} <small>{meta && `${meta.path}:${meta.line}`}</small></h2>
    <Diff mutation={mutation} />
    <p>{checks?.matrix ? `Existing tests passed on both versions. The ${item?.alternative ? "alternative" : "generated"} assertion caught the mutation.`
      : "The shift recorded a verified gap. Detailed verification checks are unavailable."}</p>
    <a className="action" href={`#verification/${mutation.id}`}>View verification evidence <ArrowRight /></a>
  </article>;
}

export function GateCard({ data }: { data: Evidence }) {
  const report = latestQuality(data);
  return <article className="panel padded gate-card">
    <div className="spread"><h2><ShieldCheck /> Release check</h2><a href="#quality">Details <ArrowUpRight /></a></div>
    <div className="spread"><span>SonarQube gate</span><Badge value={report?.quality.status ?? "NO EVIDENCE"}/></div>
    <div className="spread"><span>Release readiness</span><Badge value={report?.readiness ?? "NOT ASSESSED"}/></div>
    <p>{!report ? "No consistent saved quality report matches this shift." : !data.workflow.revision
      ? "No Git revision was recorded at shift start. The gate describes a commit, not this historical run." : report.actions[0]}</p>
    {report && <small>{report.scope === "post-run" ? "Post-run supplement" : "Shift completion"} · {report.quality.git.revision?.slice(0, 10) ?? "Unknown HEAD"}</small>}
  </article>;
}

function Outcomes({ data }: { data: Evidence }) {
  const total = observations(data.counts);
  const segments = [
    { label: "Detected", count: data.counts.detected, color: "var(--green)" },
    { label: "Survived", count: data.counts.survived, color: "var(--amber)" },
    { label: "Inconclusive", count: data.counts.inconclusive, color: "#64748b" },
  ];
  let offset = 0;
  return <article className="panel padded outcomes"><h2><Layers3 /> Mutation observations</h2>
    <div className="donut-wrap"><div className="donut">
      <svg viewBox="0 0 100 100" aria-hidden="true">{segments.map(({ label, count, color }) => {
        const length = total ? count / total * 100 : 0;
        const start = offset;
        offset += length;
        return <circle key={label} cx="50" cy="50" r="43" fill="none" stroke={color} strokeWidth="10" pathLength="100"
          strokeDasharray={`${Math.max(0, length - 0.65)} 100`} strokeDashoffset={-start}/>;
      })}</svg><div><strong>{number(total)}</strong><small>Observations</small></div>
    </div><div className="legend">{segments.map(({ label, count, color }) => <div key={label}>
      <i style={{ background: color }}/>{label}<b>{number(count)}</b><small>{total ? `${(100 * count / total).toFixed(1)}%` : "N/A"}</small>
    </div>)}</div></div>
    <small>{number(data.mutations.length)} unique identities · {number(total - data.mutations.length)} repeat observations</small>
  </article>;
}

function TargetChart({ data }: { data: Evidence }) {
  const max = Math.max(1, ...data.targets.map(t => t.unique));
  return <article className="panel padded target-chart"><div className="spread"><h2><ChartNoAxesColumn /> Coverage by target</h2><small>Unique IDs</small></div>
    {data.targets.map(t => <div key={t.target}><code>{t.target}</code>
      <div className="bar"><i style={{ width: `${100 * t.unique / max}%` }}/></div><b>{number(t.unique)}</b></div>)}
  </article>;
}

export function Overview({ data }: { data: Evidence }) {
  const gap = data.mutations.find(m => m.verified);
  return <>
    <header className="intro spread"><div><h1>{data.mode === "live" ? "Overnight audit complete" : "Offline audit complete"}</h1>
      <p>Your tests passed. But would they catch the bug?</p></div>
      <a className="button" href="#report">Morning report <ArrowRight /></a></header>
    <Metrics data={data}/>
    <div className="pair lead">{gap ? <Finding data={data} mutation={gap}/> : <article className="panel padded"><h2><Sparkles /> No verified gaps</h2>
      <p>A surviving comparison is a reason to investigate, not a confirmed defect.</p><a href="#mutations">Review mutations <ArrowRight /></a></article>}
      <GateCard data={data}/></div>
    <div className="pair charts"><Outcomes data={data}/><TargetChart data={data}/></div>
  </>;
}

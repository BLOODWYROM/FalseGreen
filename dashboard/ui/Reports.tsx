import { Download, ExternalLink, Printer } from "lucide-react";
import type { Evidence } from "../types.ts";
import type { QualityReport } from "../../agents/qualityReport.ts";
import { metrics, metricKeys, project } from "../../integrations/sonarPayload.ts";
import { Badge, Identifier } from "./common.tsx";
import { Budget } from "./Cases.tsx";
import { detection, duration, latestQuality, number, observations, recommendations, shiftLabel, timestamp } from "./format.ts";

function SavedQuality({ report }: { report: QualityReport }) {
  const { quality: q } = report;
  return <article className="panel padded">
    <div className="spread"><h2>{report.scope === "post-run" ? "Post-run supplement" : "Shift-completion check"}</h2>
      <span>Gate <Badge value={q.status}/> · Release <Badge value={report.readiness}/></span></div>
    <p>Retrieved {timestamp(q.retrievedAt)} · {project.key} / {project.branch}</p>
    <dl className="quality-fields">
      <dt>Analysis</dt><dd>{q.analysis ? timestamp(q.analysis.timestamp) : "Unavailable"}</dd>
      <dt>Expected HEAD</dt><dd><Identifier value={q.git.revision}/></dd>
      <dt>Analyzed revision</dt><dd><Identifier value={q.analysis?.revision ?? null}/></dd>
      <dt>Workflow revision</dt><dd><Identifier value={report.workflow?.revision ?? null}/></dd>
      <dt>Revision match</dt><dd>{q.revisionMatch === null ? "Unknown" : q.revisionMatch ? "Yes" : "No"}</dd>
      <dt>Tree at retrieval</dt><dd>{q.git.dirty === null ? "Unknown" : q.git.dirty ? "Dirty" : "Clean"}</dd>
    </dl>
    <h3>Main branch measures</h3><p>Branch-scoped, not pinned to the analysis. These are not mutation results.</p>
    <div className="measures">{metricKeys.map(key => {
      const value = q.metrics[key];
      return <div key={key}><small>{metrics[key]}</small><strong>{value === null ? "Unavailable" : key.endsWith("_rating") ? "ABCDE"[value - 1] : number(value)}</strong></div>;
    })}</div>
    <h3>Failed conditions</h3>
    {q.gate?.failedConditions.length ? q.gate.failedConditions.map((c, i) => <p className="red" key={i}>{c.metric}: {c.actual ?? "Unknown"} {c.comparator ?? "vs"} {c.threshold ?? "Unknown"}</p>) : <p>{q.gate ? "None reported" : "Unavailable"}</p>}
    <h3>Recommended actions</h3><ul>{report.actions.map(action => <li key={action}>{action}</li>)}</ul>
  </article>;
}

export function Quality({ data }: { data: Evidence }) {
  return <><div className="spread"><h1>Code quality &amp; release</h1><a href={project.url} target="_blank" rel="noreferrer">SonarQube Cloud <ExternalLink/></a></div>
    <p>Completed {timestamp(data.workflow.completedAt)}. Supplements were retrieved separately after the shift.</p>
    {data.supplement && <SavedQuality report={data.supplement}/>}
    {data.completion && <SavedQuality report={data.completion}/>}
    {!data.completion && <p className="notice">No validated shift-completion check. {data.supplement ? "The saved supplement does not establish a historical revision." : "No matching, consistent quality report is available. Release readiness is not assessed."}</p>}
  </>;
}

function download(name: string, content: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function brief(d: Evidence) {
  const q = latestQuality(d);
  const total = observations(d.counts);
  const score = detection(d.counts);
  return [
    `${shiftLabel(d.mode)} · ${timestamp(d.workflow.completedAt)} · ${duration(d.operatingMs)} operating`,
    `${d.completed}/${d.scheduled} jobs · ${d.workflow.failures} workflow failures · ${d.restarts.length} recorded restarts`,
    `${number(total)} observations · ${d.mutations.length} unique · ${number(total - d.mutations.length)} repeated`,
    `${d.counts.detected} detected · ${d.counts.survived} survived · ${d.counts.inconclusive} inconclusive`,
    `Observation detection: ${score === null ? "N/A" : number(score) + "%"} (${d.counts.detected} detected / ${d.counts.detected + d.counts.survived} conclusive)`,
    `${d.workflow.verifiedGaps} verified gaps · ${d.workflow.unresolved} unresolved survivors · ${d.workflow.outstandingVerifications} outstanding verifications`,
    q ? `SonarQube ${q.quality.status} · ${q.scope} · ${timestamp(q.quality.retrievedAt)} · Release: ${q.readiness}` : "Quality and readiness not assessed: no matching validated check.",
  ];
}

function markdown(d: Evidence) {
  return ["# FalseGreen morning report", d.workflow.shiftId, ...brief(d), "## Targets",
    ...d.targets.map(t => `- ${t.target}: ${t.audits} audits, ${t.unique} unique, ${t.survivors} survived`),
    "## Survivors", ...d.mutations.filter(m => m.survived).map(m => `- ${m.id} · ${m.target} · ${m.verified ? "Verified gap" : "Unresolved"}`),
    "## Reservations", `Scout ${d.calls.scout}, Reviewer ${d.calls.reviewer} / ${d.maxModelCalls} model budget; Author ${d.calls.author}/${d.maxAuthorCalls}`,
    "## Recovery", ...(d.restarts.length ? d.restarts : ["No restarts recorded"]), "## Next actions", ...recommendations(d), ""].join("\n\n");
}

export function Morning({ data: d }: { data: Evidence }) {
  const name = `falsegreen-${d.workflow.shiftId}`;
  return <><div className="spread"><h1>Morning report</h1><div className="actions screen">
    <button onClick={() => window.print()}><Printer/> Print / PDF</button>
    <button onClick={() => download(`${name}.md`, markdown(d), "text/markdown")}><Download/> Markdown</button>
    <button onClick={() => download(`${name}.json`, JSON.stringify({ version: 1, shifts: [d], rejected: 0 }, null, 2), "application/json")}><Download/> JSON</button>
  </div></div>
    <article className="panel padded"><Identifier value={d.workflow.shiftId}/>{brief(d).map(line => <p key={line}>{line}</p>)}
      <div className="scroll"><table><caption>Audit scope</caption><thead><tr><th>Target</th><th>Audits</th><th>Unique</th><th>Distinct survivors</th></tr></thead>
        <tbody>{d.targets.map(t => <tr key={t.target}><td>{t.target}</td><td>{t.audits}</td><td>{t.unique}</td><td>{t.survivors}</td></tr>)}</tbody></table></div>
      <h3>Surviving identities</h3><div className="links">{d.mutations.filter(m => m.survived).map(m => <a key={m.id} href={`#${m.verified ? "verification" : "mutations"}/${m.id}`}>{m.id} · {m.verified ? "Verified gap" : "Unresolved"}</a>)}</div>
      <h3>Recovery</h3>{d.restarts.length ? d.restarts.map(t => <p key={t}>{timestamp(t)}</p>) : "No restarts recorded"}
    </article><Budget data={d}/><article className="panel padded"><h2>Next actions</h2><ol>{recommendations(d).map(a => <li key={a}>{a}</li>)}</ol></article>
  </>;
}

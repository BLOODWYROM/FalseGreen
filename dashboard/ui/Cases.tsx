import { useState } from "react";
import { ArrowRight, ChevronDown, GitBranch, Layers, ShieldCheck } from "lucide-react";
import type { Evidence, Investigation, Mutation, Receipt } from "../types.ts";
import { Badge, Diff, Identifier } from "./common.tsx";
import { orderedCases } from "./format.ts";

const runs = ["original_existing", "mutated_existing", "original_generated", "mutated_generated", "original_augmented", "mutated_augmented"];
const labels = ["Original + existing tests", "Mutant + existing tests", "Original + generated test",
  "Mutant + generated test", "Original + augmented suite", "Mutant + augmented suite"];

function Matrix({ receipt }: { receipt: Receipt }) {
  const rows = receipt.matrix;
  if (!rows) return <p>Summary verdict only. No independently usable matrix is available for this proposal.</p>;
  const repeats = [...new Set(rows.map(r => r.repetition))];
  return <>
    <p>{rows.length} recorded checks · {repeats.length} repetitions. Each cell shows the observed outcome.</p>
    <div className="scroll"><table className="matrix"><caption>Independent Python verification · {receipt.verdict}</caption>
      <thead><tr><th scope="col">Run</th><th scope="col">Expected</th>{repeats.map(n => <th scope="col" key={n}>Repeat {n}</th>)}</tr></thead>
      <tbody>{runs.map((run, index) => {
        const checks = rows.filter(row => row.run === run);
        return <tr key={run}><th scope="row">{labels[index]}</th><td>{checks[0]?.expected.replaceAll("_", " ")}</td>
          {repeats.map(n => {
            const check = checks.find(row => row.repetition === n);
            return <td key={n} className={check?.matches ? "green" : "amber"}>
              {check?.outcome.replaceAll("_", " ") ?? "Unavailable"}
              <small>{check?.matches ? "Matches" : "Not matched"}{check?.intended ? " · intended site" : ""}</small></td>;
          })}</tr>;
      })}</tbody>
    </table></div>
    {receipt.nondiscriminating && <p>The intended assertion passed on both versions, alone and in the augmented suite. It did not distinguish the mutation.</p>}
    {receipt.verdict === "VERIFIED" && <p>The existing tests passed on the original and on the mutant. The generated assertion passed on the original and failed at the intended site on the mutant, both alone and in the augmented suite.</p>}
  </>;
}

function Verification({ item }: { item: Investigation }) {
  const [choice, setChoice] = useState<"primary" | "alternative">(item.alternative ? "alternative" : "primary");
  const receipt = item[choice];
  return <article className="panel padded">
    <div className="spread"><h2><ShieldCheck /> Verification matrix</h2><div className="tabs">
      {(["primary", "alternative"] as const).map(key => item[key] && <button key={key} aria-pressed={key === choice}
        onClick={() => setChoice(key)}>{key === "primary" ? "Primary" : "Alternative"} · {item[key].verdict}</button>)}
    </div></div>
    {receipt ? <><Matrix receipt={receipt}/><p className="mono muted">{receipt.reference}</p></> : <p>No verification receipt recorded.</p>}
    <p className="notice">Generated tests were not automatically installed. Review the assertion and boundary case before maintaining a regression test.</p>
  </article>;
}

function Handoffs({ data, item, mutation }: { data: Evidence; item: Investigation; mutation: Mutation }) {
  const events = data.events?.filter(event => event.jobId === item.jobId);
  const reservations = (role: string) => events ? `${events.filter(e => e.stage === role && e.result === "reserved").length} reserved` : "Not recorded";
  const steps = [
    ["Deterministic mutation engine", `${mutation.survived} survived`, "Run the existing suite against one edited comparison at a time in isolated Python processes."],
    ["Omega Scout", reservations("scout"), "Scout prioritizes a surviving comparison using validated candidate metadata."],
    ["Independent Omega Reviewer", reservations("reviewer"), "A memory-free request receives only the public signature, contract and permitted test interface, not Scout’s rationale or expected answer."],
    [data.mode === "live" ? "Supervised Tirion author" : "Scripted test author", reservations("author"), "Authoring is separate from judgment. A proposal must pass validation before execution."],
    ["Independent Python verification", item.primary?.verdict ?? "Not recorded", `${item.primary?.checks ?? 0} primary checks recorded. Verification compares the original and mutant with existing, generated and augmented suites.`],
    ["Alternative proposal", item.alternative?.verdict ?? "Not recorded", "Eligible nondiscriminating proposals can receive another independent review in a different fixture category, within the remaining budget."],
    ["Evidence-based result", item.result, "Only verification evidence can establish a regression gap. No generated test is installed automatically."],
  ];
  return <article className="panel padded"><h2><GitBranch /> Handoff architecture · selected case</h2>
    <p>Expand a stage for its role. Reservations include interrupted requests and do not prove a successful response.</p>
    <div className="flow">{steps.map(([title, state, detail], index) => <details key={title}>
      <summary><b>{index + 1}</b><strong>{title}</strong><span>{state}</span><ChevronDown /></summary><p>{detail}</p>
    </details>)}</div><a href={`#verification/${item.mutationId}`}>Inspect verification <ArrowRight /></a></article>;
}

export function Budget({ data: d }: { data: Evidence }) {
  return <div className="panel padded"><h2><Layers /> Shift reservations</h2><div className="budget">
    <span>Scout <b>{d.calls.scout}</b></span><span>Reviewer <b>{d.calls.reviewer}</b></span>
    <span>Model budget <b>{d.calls.scout + d.calls.reviewer} / {d.maxModelCalls}</b></span>
    <span>Author budget <b>{d.calls.author} / {d.maxAuthorCalls}</b></span>
    <span>JSON retries <b>{d.jsonRetries ?? "Not recorded"}</b></span><span>Failures <b>{d.workflow.failures}</b></span>
  </div></div>;
}

export function Cases({ data, selected, agents }: { data: Evidence; selected: string; agents: boolean }) {
  const cases = orderedCases(data);
  const item = selected ? cases.find(i => i.mutationId === selected) : cases[0];
  const mutation = data.mutations.find(m => m.id === item?.mutationId);
  const base = agents ? "agents" : "verification";
  return <>{agents && <Budget data={data}/>}
    <div className="spread"><h1>{agents ? "Omega handoffs" : "Regression verification"}</h1>
      {!!cases.length && <select aria-label="Investigated mutation" value={item?.mutationId ?? ""}
        onChange={event => { location.hash = `${base}/${event.target.value}`; }}>
        {!item && <option value="">Select a case</option>}
        {cases.map(i => <option key={i.mutationId} value={i.mutationId}>{i.mutationId} · {i.result}</option>)}
      </select>}
    </div>
    {item && mutation ? <><article className="panel padded case">
      <div><div className="spread"><h2>{mutation.metadata?.function ?? mutation.target}</h2><Badge value={item.result}/></div>
        <p>{mutation.metadata ? `${mutation.metadata.path}:${mutation.metadata.line}` : mutation.target} · {mutation.id}</p>
        <Diff mutation={mutation}/></div>
      <dl><dt>Application</dt><dd><Identifier value={item.applicationId}/></dd><dt>Primary</dt><dd>{item.primary?.verdict ?? "No receipt"}</dd>
        <dt>Alternative</dt><dd>{item.alternative?.verdict ?? "No receipt"}</dd><dt>History</dt><dd><a href={`#mutations/${mutation.id}`}>Mutation evidence <ArrowRight/></a></dd></dl>
    </article>
    {agents ? <Handoffs data={data} item={item} mutation={mutation}/> : <Verification item={item} key={item.jobId}/>}
    </> : <p className="panel padded">No matching investigation was recorded for this selection. Review the <a href="#mutations">mutation ledger</a>.</p>}
  </>;
}

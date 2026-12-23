import { useMemo, useState } from "react";
import { ChevronRight, Clock3, RotateCcw } from "lucide-react";
import type { Evidence } from "../types.ts";
import { Copy, duration, number } from "./common.tsx";
import { SearchBox, usePages } from "./Explorer.tsx";
import { sortedFilterOptions } from "./format.ts";

type Event = NonNullable<Evidence["events"]>[number];
type EventRow = { index: number; first: Event; members: Event[]; durationMs: number };

function eventRows(events: Event[], collapse: boolean) {
  const rows: EventRow[] = [];
  events.forEach((event, index) => {
    const previous = rows[rows.length - 1];
    if (collapse && event.stage === "idle" && previous?.first.stage === "idle" &&
        previous.first.jobId === event.jobId && previous.first.result === event.result) {
      previous.members.push(event);
      previous.durationMs += event.durationMs;
    } else {
      rows.push({ index, first: event, members: [event], durationMs: event.durationMs });
    }
  });
  return rows;
}

function Breakdown({ data }: { data: Evidence }) {
  const unclassified = Math.max(0, data.operatingMs - data.auditMs - data.agentMs - data.idleMs);
  const parts = [
    { name: "Audit", ms: data.auditMs, color: "var(--green)" },
    { name: "Agent & verification", ms: data.agentMs, color: "var(--violet)" },
    { name: "Idle", ms: data.idleMs, color: "var(--muted)" },
    { name: "Unclassified", ms: unclassified, color: "var(--amber)" },
  ];
  return <section className="mx-breakdown panel">
    <div className="mx-heading">
      <h2><Clock3 size={16} aria-hidden="true" /> Operating time</h2>
      <span><strong>{duration(data.operatingMs)}</strong> operating · {duration(data.elapsedMs)} elapsed</span>
    </div>
    <div className="mx-meter" aria-hidden="true">
      {parts.map(part => <span key={part.name} style={{ flexGrow: part.ms, background: part.color }} />)}
    </div>
    <dl>{parts.map(part => <div key={part.name}>
      <dt><span className="mx-dot" style={{ background: part.color }} />{part.name}</dt>
      <dd>{duration(part.ms)} <small>{number(part.ms)} ms</small></dd>
    </div>)}</dl>
  </section>;
}

function EventDetails({ row, format }: { row: EventRow; format: Intl.DateTimeFormat }) {
  const { first, members } = row;
  return <details className={`mx-event${first.stage === "idle" ? " mx-idle" : ""}`}>
    <summary>
      <time dateTime={first.utc}>{format.format(Date.parse(first.utc))}</time>
      <span className="mx-stage">{first.stage}{members.length > 1 && ` × ${number(members.length)}`}</span>
      <code>{first.result}</code>
      <span className="mx-job">{first.jobId && `Job ${first.jobId.slice(0, 10)}`}</span>
      <span className="mx-duration">{duration(row.durationMs)}</span>
      <ChevronRight size={15} aria-hidden="true" />
    </summary>
    <dl className="mx-facts">
      <dt>Job ID</dt><dd className="mx-id">{first.jobId ? <><code>{first.jobId}</code><Copy value={first.jobId} /></> : "No associated job"}</dd>
      <dt>Duration</dt><dd>{number(row.durationMs)} ms</dd>
      <dt>Recorded at (UTC)</dt>
      <dd>{members.map((event, i) => <div key={i}>
        <time dateTime={event.utc}>{event.utc}</time>{members.length > 1 && ` · ${number(event.durationMs)} ms`}
      </div>)}</dd>
    </dl>
  </details>;
}

export function Timeline({ data }: { data: Evidence }) {
  const [local, setLocal] = useState(false);
  const [stage, setStage] = useState("");
  const [query, setQuery] = useState("");
  const [collapse, setCollapse] = useState(true);
  const format = useMemo(() => new Intl.DateTimeFormat("en-GB", {
    ...(local ? {} : { timeZone: "UTC" }), year: "numeric", month: "short", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }), [local]);
  const events = useMemo(() => (data.events ?? []).slice().sort((a, b) => Date.parse(a.utc) - Date.parse(b.utc)), [data.events]);
  const stages = useMemo(() => sortedFilterOptions(events.map(event => event.stage)), [events]);
  const groups = useMemo(() => eventRows(events, collapse), [events, collapse]);
  const filtered = useMemo(() => {
    const search = query.trim().toLowerCase();
    return groups.filter(({ first }) => (!stage || first.stage === stage) &&
      (!search || first.jobId?.toLowerCase().includes(search) || first.result.toLowerCase().includes(search)));
  }, [groups, query, stage]);
  const { rows, controls, reset } = usePages(filtered, "rows");
  const count = filtered.reduce((total, row) => total + row.members.length, 0);
  return <div className="mx-timeline">
    <Breakdown data={data} />
    <div className="mx-context">
      <span>Started <time dateTime={data.startedAt}>{format.format(Date.parse(data.startedAt))}</time> · {format.resolvedOptions().timeZone}</span>
      <div role="group" aria-label="Display time zone">
        <button aria-pressed={!local} onClick={() => setLocal(false)}>UTC</button>
        <button aria-pressed={local} onClick={() => setLocal(true)}>Local</button>
      </div>
    </div>
    <section className="panel" aria-label="Restarts">
      <details className="mx-restarts">
        <summary><RotateCcw size={15} aria-hidden="true" /> Restarts ({number(data.restarts.length)})<ChevronRight size={15} aria-hidden="true" /></summary>
        {data.restarts.length ? <ol>{data.restarts.map((stamp, i) => <li key={i}>
          <time dateTime={stamp}>{format.format(Date.parse(stamp))}</time>
        </li>)}</ol> : <p className="muted">No restarts recorded.</p>}
      </details>
    </section>
    <section className="panel" aria-label="Execution events">
      {!events.length ? <p className="mx-empty">{data.events === null ? "Event evidence is unavailable for this shift." : "No execution events recorded."}</p> : <>
        <div className="mx-tools">
          <SearchBox label="Search job ID or result" value={query} change={value => { setQuery(value); reset(); }} />
          <select aria-label="Stage" value={stage} onChange={e => { setStage(e.target.value); reset(); }}>
            <option value="">All stages</option>
            {stages.map(name => <option key={name}>{name}</option>)}
          </select>
          <label className="mx-collapse"><input type="checkbox" checked={collapse} onChange={e => { setCollapse(e.target.checked); reset(); }} />Collapse idle runs</label>
          <button disabled={!query && !stage} onClick={() => { setQuery(""); setStage(""); reset(); }}>Clear filters</button>
        </div>
        <div className="mx-caption"><span><strong>{number(count)}</strong> of {number(events.length)} events · Oldest first</span>{controls}</div>
        {rows.length ? rows.map(row => <EventDetails key={row.index} row={row} format={format} />)
          : <p className="mx-empty">No events match these filters.</p>}
      </>}
    </section>
  </div>;
}

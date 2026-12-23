import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Activity, ArrowUpRight, Blocks, Braces, CheckCheck, FileText, FlaskConical, LayoutDashboard, Menu, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { Evidence, Snapshot } from "../types.ts";
import { project } from "../../integrations/sonarPayload.ts";
import { Overview } from "./Overview.tsx";
import { Explorer } from "./Explorer.tsx";
import { Timeline } from "./Timeline.tsx";
import { Cases } from "./Cases.tsx";
import { Quality, Morning } from "./Reports.tsx";
import { shiftLabel, timestamp } from "./format.ts";
import "./theme.css";
import "./views.css";

const pages = [
  ["overview", "Overview", LayoutDashboard], ["mutations", "Mutation Explorer", Braces], ["agents", "Agent Workflow", Blocks],
  ["verification", "Verification Evidence", FlaskConical], ["timeline", "Execution Timeline", Activity],
  ["quality", "Code Quality", ShieldCheck], ["report", "Morning Report", FileText],
] as const;

function Sidebar({ active, close, reviewed }: { active: string; close: () => void; reviewed: boolean }) {
  return <aside id="sidebar">
    <a className="brand" href="#overview" onClick={close}><svg viewBox="0 0 36 36" role="img" aria-label="FalseGreen branch mark">
      <path d="M5 18 14 27 31 8 M14 27V10" fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinejoin="round" strokeLinecap="round"/>
      <circle cx="14" cy="8" r="4" fill="#0e141b" stroke="currentColor" strokeWidth="3"/></svg>
      <span>False<em>Green</em></span></a>
    <div className="eyebrow">Workspace</div>
    <nav>{pages.map(([id, title, Icon]) => <a key={id} onClick={close} href={`#${id}`} aria-current={active === id ? "page" : undefined}>
      <Icon/>{title}</a>)}</nav>
    <footer><a href="https://github.com/BLOODWYROM/FalseGreen" target="_blank" rel="noreferrer">GitHub repository <ArrowUpRight/></a>
      <a href={project.url} target="_blank" rel="noreferrer">SonarQube Cloud <ArrowUpRight/></a>
      <small>{reviewed ? "Reviewed historical snapshot" : "Local evidence · Snapshot v1"}</small></footer>
  </aside>;
}

function View({ data, section, id }: { data: Evidence; section: string; id: string }) {
  switch (section) {
    case "mutations": return <Explorer data={data} selected={id}/>;
    case "agents": case "verification": return <Cases data={data} agents={section === "agents"} selected={id}/>;
    case "timeline": return <Timeline data={data}/>;
    case "quality": return <Quality data={data}/>;
    case "report": return <Morning data={data}/>;
    default: return <Overview data={data}/>;
  }
}

type DisplaySnapshot = Snapshot & { reviewed: boolean };

async function load(): Promise<DisplaySnapshot> {
  const response = await fetch("/evidence.json", { cache: "no-store", redirect: "error", credentials: "omit" });
  if (!response.ok) throw new Error("Unavailable");
  const result: Snapshot = await response.json();
  if (result.version !== 1 || !Array.isArray(result.shifts)) throw new Error("Invalid snapshot");
  return { ...result, reviewed: response.headers.get("X-FalseGreen-Evidence") === "reviewed" };
}

function App() {
  const [hash, setHash] = useState(location.hash);
  const [menu, setMenu] = useState(false);
  const [snapshot, setSnapshot] = useState<DisplaySnapshot | null>(null);
  const [error, setError] = useState(false);
  const [route, id = ""] = hash.slice(1).split("/");
  const [section, title] = pages.find(p => p[0] === route) ?? pages[0];
  const shift = new URLSearchParams(location.search).get("shift");
  const data = shift ? snapshot?.shifts.find(d => d.workflow.shiftId === shift) : snapshot?.shifts[0];
  useEffect(() => {
    load().then(setSnapshot).catch(() => setError(true));
    const update = () => { setHash(location.hash); setMenu(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    const desktop = window.matchMedia("(min-width: 1061px)");
    desktop.addEventListener("change", update);
    window.addEventListener("hashchange", update);
    window.addEventListener("keydown", escape);
    return () => {
      desktop.removeEventListener("change", update);
      window.removeEventListener("hashchange", update);
      window.removeEventListener("keydown", escape);
    };
  }, []);
  useEffect(() => {
    document.title = `${title} · FalseGreen`;
    window.scrollTo(0, 0);
  }, [title]);
  return <div className={`shell ${menu ? "open" : ""}`}>
    <a href="#content" className="skip" onClick={e => { e.preventDefault(); document.getElementById("content")?.focus(); }}>Skip to content</a>
    <button className="toggle" aria-controls="sidebar" aria-expanded={menu} aria-label="Toggle navigation" onClick={() => setMenu(!menu)}>{menu ? <X/> : <Menu/>}</button>
    <Sidebar active={section} close={() => setMenu(false)} reviewed={snapshot?.reviewed === true}/>
    {menu && <button className="shade" aria-label="Dismiss navigation" onClick={() => setMenu(false)}/>}
    <div className="workspace" inert={menu}>
      <header className="top"><strong>{title}</strong>
        {data && <><time>{timestamp(data.workflow.completedAt)}</time><span className="origin"><CheckCheck/>{shiftLabel(data.mode)}</span></>}
        {!!snapshot?.shifts.length && <select aria-label="Selected shift" value={data?.workflow.shiftId ?? ""}
          onChange={e => { location.href = `/?shift=${e.target.value}#overview`; }}>
          {!data && <option value="">Select a shift</option>}
          {snapshot.shifts.map(d => <option key={d.workflow.shiftId} value={d.workflow.shiftId}>Shift {d.workflow.shiftId.slice(0, 9)} · {d.workflow.completedAt.slice(0, 10)}</option>)}
        </select>}
        <button aria-label="Reload snapshot" title="Reload snapshot" onClick={() => location.reload()}><RefreshCw/></button>
      </header>
      <main id="content" tabIndex={-1}>
        {error && <p role="alert">Cannot load this local snapshot. Check the dashboard server and reload.</p>}
        {!error && !snapshot && <p role="status">Loading local evidence…</p>}
        {!!snapshot?.rejected && <p className="notice">{snapshot.rejected} incomplete or inconsistent shift(s) omitted.</p>}
        {snapshot && !data && <article className="panel padded"><h1>No completed evidence selected</h1>
          <p>Place trusted public shift files in <code>runs/nightshift/&lt;shift-id&gt;/</code> and restart the local dashboard. No demonstration data is generated.</p>
          <code>npm run dashboard:dev -- --shift &lt;shift-id&gt;</code></article>}
        {data && <View data={data} section={section} id={id}/>}
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById("root")!).render(<App/>);

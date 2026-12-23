import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, BadgeCheck, ChevronLeft, ChevronRight, FileCode2, Search, X } from "lucide-react";
import type { Evidence, Mutation } from "../types.ts";
import { Copy, Diff, number } from "./common.tsx";
import { sortedFilterOptions } from "./format.ts";
import "./explore.css";

export function SearchBox({ label, value, change }: { label: string; value: string; change: (value: string) => void }) {
  return <label className="mx-search">
    <Search size={16} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={label} value={value} onChange={e => change(e.target.value)} />
  </label>;
}

const pageSize = 20;
export function usePages<T>(items: T[], noun: string) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(items.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * pageSize;
  const rows = items.slice(start, start + pageSize);
  const controls = <nav className="mx-pages" aria-label={`${noun} pagination`}>
    <span role="status">{items.length ? `${number(start + 1)}–${number(start + rows.length)} of ` : ""}{number(items.length)} {noun}</span>
    {pages > 1 && <>
      <button aria-label="Previous page" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={16} /></button>
      <span>{number(current + 1)} / {number(pages)}</span>
      <button aria-label="Next page" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}><ChevronRight size={16} /></button>
    </>}
  </nav>;
  return { rows, controls, reset: () => setPage(0) };
}

function MutationDrawer({ data, id }: { data: Evidence; id: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    close.current?.focus();
    return () => node.close();
  }, []);
  const mutation = data.mutations.find(item => item.id === id);
  const details = mutation?.metadata;
  const investigations = data.investigations.filter(item => item.mutationId === id);
  const history = mutation?.history.slice().sort((a, b) => b.round - a.round || Date.parse(b.completedAt) - Date.parse(a.completedAt)) ?? [];
  return <dialog className="mx-drawer" ref={dialog} aria-labelledby="mx-drawer-title"
    onCancel={e => { e.preventDefault(); close.current?.click(); }}
    onClick={e => { if (e.target === e.currentTarget) close.current?.click(); }}>
    <div className="mx-sheet">
      <header className="mx-heading">
        <h2 id="mx-drawer-title">Mutation details</h2>
        <a ref={close} href="#mutations" aria-label="Close mutation details"><X size={20} /></a>
      </header>
      {!mutation ? <p className="mx-empty">This mutation is not in the selected shift.</p> : <>
        <div className="mx-id"><code>{mutation.id}</code><Copy value={mutation.id} /></div>
        <div className="mx-inline"><code>{mutation.target}</code><Verification mutation={mutation} /></div>
        <section>
          <h3><FileCode2 size={16} aria-hidden="true" /> Code change</h3>
          {details ? <>
            <p className="mono">{details.path}:{details.line}:{details.column}{details.function && ` · ${details.function}`}</p>
            <Diff mutation={mutation} />
          </> : <p className="muted">Source metadata is unavailable for this mutation.</p>}
        </section>
        {!!investigations.length && <section>
          <h3>Verification</h3>
          <a className="mx-investigation" href={`#verification/${mutation.id}`}>
            View verification evidence ({number(investigations.length)}) <ChevronRight size={15} />
          </a>
        </section>}
        <section>
          <h3>Observation history <span className="muted">{number(history.length)}</span></h3>
          {!history.length ? <p className="muted">No observations recorded.</p> : <>
            <p className="muted">Newest round first · {number(history.filter(o => o.changed).length)} outcome changes</p>
            {history.map(o => <details className="mx-observation" key={o.jobId}>
              <summary>
                <span>Round {number(o.round)}</span>
                <span className={`mx-class mx-${o.classification}`}>{o.classification}</span>
                {o.changed && <span className="mx-change">Changed</span>}
                <code>{o.outcome}</code>
              </summary>
              <dl className="mx-facts">
                <dt>Completed</dt><dd><time dateTime={o.completedAt}>{o.completedAt}</time></dd>
                <dt>Job</dt><dd className="mx-id"><code>{o.jobId}</code><Copy value={o.jobId} /></dd>
                <dt>Report</dt><dd className="mx-id"><code>{o.reportId}</code><Copy value={o.reportId} /></dd>
              </dl>
            </details>)}
          </>}
        </section>
      </>}
    </div>
  </dialog>;
}

function Verification({ mutation }: { mutation: Mutation }) {
  return mutation.verified
    ? <span className="mx-verified"><BadgeCheck size={15} aria-hidden="true" /> Verified</span>
    : <span className="muted">Not verified</span>;
}

const columns = {
  id: "Mutation", target: "Target", detected: "Detected", survived: "Survived", inconclusive: "Inconclusive", verified: "Verification",
};
type SortKey = keyof typeof columns;
const defaults = { search: "", target: "", outcome: "", verification: "" };

export function Explorer({ data, selected }: { data: Evidence; selected: string }) {
  const [filters, setFilters] = useState(defaults);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "survived", descending: true });
  const targets = useMemo(() => sortedFilterOptions(data.mutations.map(m => m.target)), [data]);
  const matches = useMemo(() => {
    const search = filters.search.trim().toLowerCase();
    const filtered = data.mutations.filter(m => {
      if (filters.target && m.target !== filters.target) return false;
      if (filters.verification && m.verified !== (filters.verification === "verified")) return false;
      if (filters.outcome === "changed" && !m.history.some(o => o.changed)) return false;
      if ((filters.outcome === "detected" || filters.outcome === "survived" || filters.outcome === "inconclusive") && !m[filters.outcome]) return false;
      const meta = m.metadata;
      return !search || [m.id, m.target, meta?.path, meta?.function, meta?.original, meta?.replacement]
        .some(value => value?.toLowerCase().includes(search));
    });
    return filtered.sort((a, b) => {
      const left = a[sort.key], right = b[sort.key];
      const order = typeof left === "string" ? left.localeCompare(String(right)) : Number(left) - Number(right);
      return (sort.descending ? -order : order) || a.id.localeCompare(b.id);
    });
  }, [data, filters, sort]);
  const { rows, controls, reset } = usePages(matches, "mutations");
  function update(changes: Partial<typeof filters>) {
    setFilters({ ...filters, ...changes });
    reset();
  }
  function orderBy(key: SortKey) {
    const descending = sort.key === key ? !sort.descending : key !== "id" && key !== "target";
    setSort({ key, descending });
    reset();
  }
  return <section className="mx-explorer panel" aria-label="Mutation results">
    <div className="mx-tools">
      <SearchBox label="Search ID, target, file, function or code" value={filters.search} change={search => update({ search })} />
      <select aria-label="Target" value={filters.target} onChange={e => update({ target: e.target.value })}>
        <option value="">All targets</option>
        {targets.map(target => <option key={target}>{target}</option>)}
      </select>
      <select aria-label="Outcome" value={filters.outcome} onChange={e => update({ outcome: e.target.value })}>
        <option value="">All outcomes</option>
        <option value="survived">Ever survived</option>
        <option value="detected">Ever detected</option>
        <option value="inconclusive">Ever inconclusive</option>
        <option value="changed">Outcome changed</option>
      </select>
      <select aria-label="Verification" value={filters.verification} onChange={e => update({ verification: e.target.value })}>
        <option value="">All verification states</option>
        <option value="verified">Verified</option>
        <option value="unverified">Not verified</option>
      </select>
      <button disabled={!Object.values(filters).some(Boolean)} onClick={() => update(defaults)}>Clear filters</button>
    </div>
    <div className="mx-caption">
      <span><strong>{number(matches.length)}</strong> of {number(data.mutations.length)} distinct mutations · Counts include repeat observations.</span>
      {controls}
    </div>
    {!rows.length ? <p className="mx-empty">{data.mutations.length ? "No mutations match these filters." : "No mutations recorded for this shift."}</p> :
      <div className="mx-scroll" role="region" aria-label="Sortable mutation table">
        <table>
          <thead><tr>{(Object.keys(columns) as SortKey[]).map(key => {
            const active = key === sort.key;
            const Icon = !active ? ArrowUpDown : sort.descending ? ArrowDown : ArrowUp;
            return <th scope="col" key={key} aria-sort={active ? sort.descending ? "descending" : "ascending" : "none"}>
              <button onClick={() => orderBy(key)}>{columns[key]}<Icon size={13} aria-hidden="true" /></button>
            </th>;
          })}</tr></thead>
          <tbody>{rows.map(m => <tr key={m.id} onClick={event => {
            if (!(event.target instanceof Element && event.target.closest("a"))) location.hash = `mutations/${m.id}`;
          }}>
            <td>
              <a className="mx-mutation" href={`#mutations/${m.id}`} title={m.id}>
                <code>{m.id}</code>
                {m.metadata && <small>{m.metadata.path}:{m.metadata.line} {m.metadata.function}</small>}
              </a>
              {m.history.some(o => o.changed) && <span className="mx-change">Outcome changed</span>}
            </td>
            <td className="mono">{m.target}<br/><small>{number(m.history.length)} observations</small></td>
            <td className={m.detected ? "mx-DETECTED" : "muted"}>{number(m.detected)}</td>
            <td className={m.survived ? "mx-SURVIVED" : "muted"}>{number(m.survived)}</td>
            <td className={m.inconclusive ? "mx-INCONCLUSIVE" : "muted"}>{number(m.inconclusive)}</td>
            <td><Verification mutation={m} /></td>
          </tr>)}</tbody>
        </table>
      </div>}
    {selected && <MutationDrawer key={selected} id={selected} data={data} />}
  </section>;
}

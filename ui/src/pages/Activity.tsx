import { useEffect, useMemo, useState } from "preact/hooks";
import { api, fmtDateTime, subscribe, type ActivityRow } from "../api";
import { EmptyState, Icon, PageHeader, errorText, useUI } from "../shared";
import type { Nav } from "../app";

type ActivityFilter = "all" | "recovery" | "safety" | "settings" | "runtime";

const FILTERS: Array<{ id: ActivityFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "recovery", label: "Recovery" },
  { id: "safety", label: "Safety" },
  { id: "settings", label: "Settings" },
  { id: "runtime", label: "Runtime" },
];

function category(row: ActivityRow): Exclude<ActivityFilter, "all"> {
  const action = row.action.toLowerCase();
  if (/ownership|duplicate|refus|cancel|stop|abandon|kill|handoff|race|conflict/.test(action)) return "safety";
  if (/setting|config|autostart|archive|theme/.test(action)) return "settings";
  if (/resume|quota|recovery|wake|budget|reset|state|agent|wait|fingerprint/.test(action)) return "recovery";
  return "runtime";
}

export function Activity(props: { nav: Nav }) {
  const [rows, setRows] = useState<ActivityRow[]>([]);
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const ui = useUI();

  const load = () => {
    setLoading(true);
    void api.activity(400)
      .then(r => { setRows(r.activity.slice().reverse()); setError(null); })
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    return subscribe(name => { if (name === "sessions-changed" || name === "settings-changed") load(); }, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(row => {
      if (filter !== "all" && category(row) !== filter) return false;
      if (!needle) return true;
      return [row.action, row.actor, row.detail].some(v => v?.toLowerCase().includes(needle));
    });
  }, [rows, filter, query]);

  const counts = useMemo(() => {
    const out: Record<ActivityFilter, number> = { all: rows.length, recovery: 0, safety: 0, settings: 0, runtime: 0 };
    for (const row of rows) out[category(row)]++;
    return out;
  }, [rows]);

  return (
    <div class="page activity-page">
      <PageHeader
        eyebrow="Audit"
        title="Activity"
        subtitle="Durable supervisor audit events. Secrets are redacted at the log boundary; this stream is local to your state database."
        actions={
          <>
            <button class="btn" onClick={load} disabled={loading}><Icon name="refresh" size={14} class={loading ? "spin" : undefined} />Refresh</button>
            <button class="btn" onClick={() => props.nav("diagnostics")}><Icon name="diagnostics" size={14} />Diagnostics</button>
          </>
        }
      />

      <div class="activity-toolbar">
        <div class="filter-bar" role="tablist" aria-label="Activity filters">
          {FILTERS.map(f => (
            <button key={f.id} role="tab" aria-selected={filter === f.id}
              class={"filter-btn" + (filter === f.id ? " active" : "")}
              onClick={() => setFilter(f.id)}>
              {f.label}{counts[f.id] > 0 && <span>{counts[f.id]}</span>}
            </button>
          ))}
        </div>
        <div class="search-field">
          <Icon name="search" size={15} />
          <input type="search" value={query} placeholder="Search audit events…" aria-label="Search activity"
            onInput={e => setQuery((e.target as HTMLInputElement).value)} />
          {query && <button aria-label="Clear search" onClick={() => setQuery("")}><Icon name="x" size={13} /></button>}
        </div>
      </div>

      {error && <div class="banner banner-error" role="alert"><Icon name="alert" size={17} /><div>{error}</div></div>}

      {loading && rows.length === 0 ? (
        <div class="activity-skeleton">{[0, 1, 2, 3, 4].map(i => <span key={i} />)}</div>
      ) : visible.length === 0 ? (
        <EmptyState icon="activity" title={rows.length ? "No matching activity" : "No audit events yet"}>
          {rows.length ? "Clear the search or choose another category." : "Supervisor lifecycle, recovery, safety and settings events will appear here."}
        </EmptyState>
      ) : (
        <ol class="activity-list" aria-live="polite">
          {visible.map((row, index) => {
            const cat = category(row);
            return (
              <li class={"activity-row activity-" + cat} key={`${row.atMs}-${row.action}-${index}`}>
                <span class="activity-rail" aria-hidden="true"><span /></span>
                <div class="activity-body">
                  <div class="activity-head">
                    <b>{row.action}</b>
                    <span class="activity-category">{cat}</span>
                    <span class="activity-actor">{row.actor}</span>
                    <time datetime={new Date(row.atMs).toISOString()}>{fmtDateTime(row.atMs)}</time>
                  </div>
                  {row.detail && <p>{row.detail}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <p class="hint activity-foot">Showing the {Math.min(400, rows.length)} most recent audit rows from the local state database. Diagnostic exports contain no prompts, argv, workspace paths or log contents.</p>
    </div>
  );
}

import { useEffect, useMemo, useState } from "preact/hooks";
import { api, fmtDateTime, type DiagnosticBundle, type Health } from "../api";
import { EmptyState, Icon, PageHeader, copyText, errorText, useUI } from "../shared";
import type { Nav } from "../app";

export function Diagnostics(props: { nav: Nav }) {
  const [bundle, setBundle] = useState<DiagnosticBundle | null>(null);
  const [health, setHealth] = useState<Health>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const ui = useUI();

  const load = () => {
    setLoading(true);
    void Promise.all([api.diagnostics(), api.health()])
      .then(([b, h]) => { setBundle(b); setHealth(h); setError(null); })
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false));
  };
  useEffect(load, []);

  const states = useMemo(() => {
    const out = new Map<string, number>();
    for (const row of bundle?.sessions ?? []) {
      const state = typeof row.state === "string" ? row.state : "UNKNOWN";
      out.set(state, (out.get(state) ?? 0) + 1);
    }
    return [...out.entries()].sort((a, b) => b[1] - a[1]);
  }, [bundle]);

  const download = () => {
    if (!bundle) return;
    const text = JSON.stringify(bundle, null, 2) + "\n";
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `limitless-resume-diagnostics-${new Date(bundle.generatedAt).toISOString().replace(/[:.]/g, "-")}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    ui.notify("ok", "Sanitized support bundle downloaded.");
  };

  const copy = async () => {
    if (!bundle) return;
    try { await copyText(JSON.stringify(bundle, null, 2)); ui.notify("ok", "Sanitized support bundle copied."); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  const checks = bundle ? [
    { label: "Daemon reachable", ok: bundle.runtime.daemonRunning === true, detail: bundle.runtime.daemonPid ? `pid ${bundle.runtime.daemonPid}` : "not verified" },
    { label: "State database responsive", ok: bundle.database.ok, detail: bundle.database.detail },
    { label: "Version identity", ok: !!bundle.app.version && bundle.app.version !== "unknown", detail: bundle.app.version },
    { label: "Automatic recovery policy", ok: !bundle.supervision.manualOnly, detail: bundle.supervision.manualOnly ? "manual-only mode" : bundle.supervision.autoResume ? "auto-resume enabled" : "auto-resume off — manual start required" },
    { label: "Recovery plans need attention", ok: bundle.counts.needsUser === 0, detail: bundle.counts.needsUser ? `${bundle.counts.needsUser} session(s) need you` : "none" },
    { label: "Crash guardian", ok: bundle.supervisor?.guardian.running === true,
      detail: bundle.supervisor?.guardian.running
        ? `active · pid ${bundle.supervisor.guardian.pid}${bundle.supervisor.guardian.restarts ? ` · ${bundle.supervisor.guardian.restarts} restart(s)` : ""}`
        : bundle.supervisor?.guardian.installed ? `enabled but inactive: ${bundle.supervisor.guardian.detail ?? "not verified"}` : "not installed (opt-in)" },
    { label: "Last supervisor exit", ok: !bundle.supervisor?.lastExit?.unexpected, detail: bundle.supervisor?.lastExit ? `${bundle.supervisor.lastExit.reason} at ${fmtDateTime(bundle.supervisor.lastExit.atMs)}` : "none recorded" },
  ] : [];

  return (
    <div class="page diagnostics-page">
      <PageHeader
        eyebrow="Support"
        title="Diagnostics"
        subtitle="A sanitized projection of app identity, runtime, database health, recovery counts and audit history. It never includes prompts, provider argv, logs, workspace paths or credentials."
        actions={
          <>
            <button class="btn" onClick={() => void copy()} disabled={!bundle}><Icon name="copy" size={14} />Copy bundle</button>
            <button class="btn primary" onClick={download} disabled={!bundle}><Icon name="download" size={14} />Download JSON</button>
          </>
        }
      />

      {error && <div class="banner banner-error" role="alert"><Icon name="alert" size={17} /><div>{error}</div></div>}

      {loading && !bundle ? (
        <div class="diagnostic-skeleton"><span /><span /><span /></div>
      ) : !bundle ? (
        <EmptyState icon="diagnostics" title="Diagnostics unavailable">The daemon did not return a support bundle. Check the connection indicator and retry.</EmptyState>
      ) : (
        <>
          <section class="diagnostic-summary">
            <div class="diagnostic-identity">
              <span class="diagnostic-logo">∞</span>
              <div><span class="eyebrow">Support bundle</span><b>LIMITLESS RESUME {bundle.app.version}</b><small>{bundle.app.profile === "isolated" ? "Isolated profile" : "Default profile"} · generated {fmtDateTime(new Date(bundle.generatedAt).getTime())}</small></div>
            </div>
            <div class="diagnostic-facts">
              <div><span>Platform</span><b>{bundle.runtime.platform} / {bundle.runtime.arch}</b></div>
              <div><span>Node</span><b>{bundle.runtime.node}</b></div>
              <div><span>Daemon</span><b>{bundle.runtime.daemonPid ? `pid ${bundle.runtime.daemonPid}` : "not running"}</b></div>
              <div><span>Uptime</span><b>{formatUptime(bundle.runtime.uptimeSeconds)}</b></div>
            </div>
          </section>

          <div class="diagnostic-grid">
            <section class="card">
              <div class="card-head"><div><h2>Checks</h2><p>What this build can prove about itself.</p></div><Icon name="shield" size={17} /></div>
              <div class="check-list">
                {checks.map(c => (
                  <div class={"check-row-result " + (c.ok ? "ok" : "warn")} key={c.label}>
                    <span class="check-mark"><Icon name={c.ok ? "check" : "alert"} size={13} /></span>
                    <span><b>{c.label}</b><small>{c.detail}</small></span>
                  </div>
                ))}
              </div>
            </section>

            <section class="card">
              <div class="card-head"><div><h2>Recovery state</h2><p>Counts from the sanitized projection.</p></div><Icon name="clock" size={17} /></div>
              <div class="state-counts">
                <Count label="Active" value={bundle.counts.active} />
                <Count label="Running" value={bundle.counts.running} tone="live" />
                <Count label="Scheduled" value={bundle.counts.scheduled} tone="wait" />
                <Count label="Needs you" value={bundle.counts.needsUser} tone={bundle.counts.needsUser ? "attention" : ""} />
                <Count label="Completed" value={bundle.counts.completed} />
                <Count label="Failed / cancelled" value={bundle.counts.failedOrCancelled} tone={bundle.counts.failedOrCancelled ? "danger" : ""} />
              </div>
              <div class="state-list">
                {states.map(([state, count]) => <span key={state}><b>{count}</b>{humanState(state)}</span>)}
              </div>
            </section>
          </div>

          <section class="card diagnostic-export-card">
            <div class="card-head">
              <div><h2>Sanitized support bundle</h2><p>Safe to attach to a bug report. The same data is available from <span class="mono">limitless diagnostics --out &lt;path&gt;</span>.</p></div>
              <span class="count-chip">{bundle.sessions.length} sessions</span>
            </div>
            <div class="exclusion-grid">
              {bundle.exclusions.map(x => <span key={x}><Icon name="x" size={11} />{x}</span>)}
            </div>
            <details class="diagnostic-preview">
              <summary>Preview JSON <span>{Math.round(JSON.stringify(bundle).length / 1024)} KB</span></summary>
              <pre>{JSON.stringify(bundle, null, 2)}</pre>
            </details>
          </section>

          <section class="card diagnostic-links">
            <div class="card-head"><div><h2>More context</h2><p>Provider capabilities and live activity are separate diagnostic surfaces.</p></div><Icon name="spark" size={17} /></div>
            <div class="diagnostic-link-row">
              <button class="btn" onClick={() => props.nav("providers")}><Icon name="providers" size={14} />Provider matrix</button>
              <button class="btn" onClick={() => props.nav("activity")}><Icon name="activity" size={14} />Activity log</button>
              {health && <span class="hint mono">control 127.0.0.1:{health.uiPort} · db {health.db.ok ? "ok" : "degraded"}</span>}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function Count(props: { label: string; value: number; tone?: string }) {
  return (
    <div class={"state-count " + (props.tone ? "tone-" + props.tone : "")}>
      <b>{props.value}</b><span>{props.label}</span>
    </div>
  );
}

function humanState(state: string): string {
  return state.toLowerCase().replace(/_/g, " ");
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const min = Math.floor(seconds / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `${hrs}h ${min % 60}m`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

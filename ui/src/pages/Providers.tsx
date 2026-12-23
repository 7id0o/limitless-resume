import { useEffect, useState } from "preact/hooks";
import { api, fmtDateTime, type ProviderInfo } from "../api";
import { EmptyState, Icon, PageHeader, errorText, providerGlyph, providerName, useUI } from "../shared";

const GROUPS: Array<{ title: string; note: string; keys: string[] }> = [
  { title: "Terminal & identity", note: "Can LIMITLESS launch the provider and identify the exact conversation?", keys: ["interactiveLaunch", "headlessLaunch", "exactSessionId", "exactSessionResume", "argumentPreservation"] },
  { title: "Quota recovery", note: "What is genuinely verified when a limit interrupts work?", keys: ["quotaDetection", "resetTimeDetection", "autoResumeAfterExit", "autoResumeWhileTuiOpen", "multiWindowRecovery"] },
  { title: "Runtime", note: "Execution and completion support.", keys: ["backgroundExecution", "completionDetection"] },
];

const LABEL: Record<string, string> = {
  interactiveLaunch: "Interactive launch",
  headlessLaunch: "Headless launch",
  exactSessionId: "Exact session ID",
  exactSessionResume: "Exact-session resume",
  quotaDetection: "Quota detection",
  resetTimeDetection: "Reset-time detection",
  autoResumeAfterExit: "Resume after exit",
  autoResumeWhileTuiOpen: "Resume while TUI open",
  multiWindowRecovery: "Multi-window recovery",
  backgroundExecution: "Background execution",
  argumentPreservation: "Argument preservation",
  completionDetection: "Completion detection",
};

export function Providers() {
  const [list, setList] = useState<ProviderInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const ui = useUI();

  const load = (refresh = false) => {
    setLoading(true);
    setError(null);
    void api.providers(refresh).then(r => setList(r.providers)).catch(e => { setError(errorText(e)); ui.notify("err", errorText(e)); }).finally(() => setLoading(false));
  };
  useEffect(load, []);

  const installed = list.filter(p => p.installed && p.enabled !== false).length;
  // Probing four CLIs takes a few seconds. Showing "0 installed" in the meantime
  // reads as a factual result; show progress instead until the daemon answers.
  const pending = loading && list.length === 0;
  return (
    <div class="page">
      <PageHeader eyebrow="Compatibility" title="Providers"
        subtitle="Detected from the CLIs installed on this machine. Every capability is reported separately — an executable on PATH is never proof that exact-conversation recovery works."
        actions={<button class="btn" disabled={loading} onClick={() => load(true)}><Icon name="refresh" size={14} class={loading ? "spin" : undefined} />Refresh</button>} />

      <div class="provider-summary" aria-busy={pending}>
        <div><span class="summary-number">{pending ? "…" : installed}</span><span>{pending ? "checking installed CLIs" : "installed here"}</span></div>
        <div><span class="summary-number">{pending ? "…" : list.length}</span><span>adapters</span></div>
        <div class="provider-summary-note"><Icon name="shield" size={16} /><span><b>Credentials are never read.</b> Authentication is not probed; sign-in belongs to the provider CLI.</span></div>
      </div>

      {error && <div class="banner banner-error"><Icon name="alert" size={17} /><div>{error}</div></div>}
      {loading && !list.length ? (
        <div class="provider-grid" aria-hidden="true">
          {[0, 1, 2].map(i => <div class="card provider-skeleton" key={i}><span /><span /><span /></div>)}
        </div>
      ) : null}
      {!loading && !list.length && !error && <EmptyState icon="providers" title="No provider diagnostics">The daemon returned an empty provider list.</EmptyState>}

      <div class="provider-grid">
        {list.map(p => <ProviderCard key={p.provider} p={p} />)}
      </div>

      <section class="card other-agents">
        <div class="card-head"><div><h2>Other agents</h2><p>Honest limits instead of implied support.</p></div><Icon name="alert" size={17} /></div>
        <div class="other-grid">
          <div><b>Aider</b><span class="status-text limited">Limited</span><p>Single-run conversations expose no stable provider session ID or exact-resume interface. It is not advertised as automatic recovery.</p></div>
          <div><b>Goose</b><span class="status-text unavailable">Unavailable</span><p>No stable documented exact-session resume contract has been verified. Nothing is invented.</p></div>
        </div>
      </section>

      <p class="hint provider-foot">Need a raw matrix? Run <span class="mono">limitless providers</span>. The source of truth is <span class="mono">src/providers/capabilities.ts</span>.</p>
    </div>
  );
}

function ProviderCard(props: { p: ProviderInfo }) {
  const { p } = props;
  const version = (p as ProviderInfo & { verifiedAgainstVersion?: string }).verifiedAgainstVersion;
  const disabled = p.enabled === false;
  const status = disabled ? "Disabled" : p.installed ? "Installed" : "Not found";
  return (
    <article class={"card provider-card" + (p.installed && !disabled ? " available" : "")}>
      <div class="provider-head">
        <span class="provider-glyph large" data-provider={p.provider}>{providerGlyph(p.provider)}</span>
        <div class="provider-title">
          <h2>{providerName(p.provider, p.displayName)}</h2>
          <div class="provider-meta"><span class={"status-text " + (disabled ? "unavailable" : p.installed ? "supported" : "unavailable")}>{status}</span>{p.version && <span>v{p.version}</span>}{version && <span>adapter: {version}</span>}</div>
        </div>
        {p.docsUrl && <a class="icon-btn" href={p.docsUrl} target="_blank" rel="noreferrer" title="Official CLI documentation" aria-label={`Open ${p.displayName} documentation`}><Icon name="external" size={15} /></a>}
      </div>
      {p.binPath && <div class="provider-path mono" title={p.binPath}>{p.binPath}</div>}
      {p.error && <div class="banner banner-error compact"><Icon name="alert" size={15} /><div>{p.error}</div></div>}
      {p.detail && <p class="provider-detail">{p.detail}</p>}

      <div class="auth-line">
        <Icon name="shield" size={14} />
        <span>Authentication: <b>not checked</b> — LIMITLESS does not read credentials.</span>
      </div>

      {p.matrix ? (
        <div class="capability-groups">
          {GROUPS.map(group => (
            <div class="capability-group" key={group.title}>
              <div class="capability-title"><b>{group.title}</b><span>{group.note}</span></div>
              {group.keys.filter(k => p.matrix?.[k]).map(key => (
                <div class="cap-row" key={key}>
                  <span>{LABEL[key] ?? key}</span>
                  <StatusValue status={p.matrix![key]!} />
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : <p class="hint">No capability matrix is available for this adapter.</p>}

      {p.limitations && p.limitations.length > 0 && (
        <details class="provider-limits">
          <summary>Known limitations <span>{p.limitations.length}</span></summary>
          <ul>{p.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </details>
      )}
      {(p.evidence?.length || p.verifiedAt) && (
        <details class="provider-evidence">
          <summary>Evidence {p.verifiedAt ? `· ${p.verifiedAt}` : ""}</summary>
          {p.evidence?.length ? <ul>{p.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul> : <p class="hint">No evidence recorded.</p>}
          <p class="hint">Evidence is machine-specific. A different installed CLI version may behave differently.</p>
        </details>
      )}
      <div class="provider-foot-row">
        <span>{p.verifiedAt ? `Last checked ${fmtDateTime(new Date(p.verifiedAt).getTime())}` : "No verification date"}</span>
        {p.docsUrl && <a href={p.docsUrl} target="_blank" rel="noreferrer">Provider docs <Icon name="external" size={11} /></a>}
      </div>
    </article>
  );
}

function StatusValue(props: { status: string }) {
  const normalized = props.status.replace(/\s+/g, "-").toLowerCase();
  return <span class={"cap-status cap-" + normalized}><span />{props.status.replace("NOT VERIFIED", "NOT VERIFIED")}</span>;
}

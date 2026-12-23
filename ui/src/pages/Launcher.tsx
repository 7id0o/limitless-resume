import { useEffect, useMemo, useState } from "preact/hooks";
import { api, fmtDateTime, type ProviderInfo, type SessionRecord } from "../api";
import {
  EmptyState, Icon, PageHeader, copyText, errorText, isBypassFlag, projectName,
  providerGlyph, providerName, useUI,
} from "../shared";
import { displayArgs, splitArgs } from "../argv";
import type { Nav } from "../app";

interface LauncherConfig {
  autoResume?: boolean;
  manualOnly?: boolean;
  dryRun?: boolean;
  resumeSafetyMarginMs?: number;
  postResetExtraDelayMs?: number;
  retry?: { maxRetriesPerInterruption?: number; maxUsageWindows?: number };
  resume?: { reopenTui?: boolean; handoffOpenTui?: boolean; handoffIdleMs?: number };
  defaults?: { provider?: string; workspace?: string; mode?: "native" | "unattended" };
}

export function Launcher(props: { sessions: SessionRecord[]; nav: Nav }) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [config, setConfig] = useState<LauncherConfig>({});
  const [provider, setProvider] = useState("codex");
  const [mode, setMode] = useState<"native" | "unattended">("native");
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [argsText, setArgsText] = useState("");
  const [budgetMin, setBudgetMin] = useState("");
  const [autoResume, setAutoResume] = useState(false);
  const [reopenTui, setReopenTui] = useState(false);
  const [handoff, setHandoff] = useState(false);
  const [marginMin, setMarginMin] = useState("2");
  const [retryLimit, setRetryLimit] = useState("3");
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const ui = useUI();

  const load = () => {
    setLoaded(false);
    setLoadError(null);
    void Promise.all([api.providers(), api.settings()]).then(([p, s]) => {
      setProviders(p.providers);
      const cfg = s.config as LauncherConfig;
      setConfig(cfg);
      setAutoResume(cfg.autoResume === true);
      setReopenTui(cfg.resume?.reopenTui === true);
      setHandoff(cfg.resume?.handoffOpenTui === true);
      setMarginMin(String(Math.round((cfg.resumeSafetyMarginMs ?? 120_000) / 60_000)));
      setRetryLimit(String(cfg.retry?.maxRetriesPerInterruption ?? 3));
      setMode(cfg.defaults?.mode ?? "native");
      setWorkspace(cfg.defaults?.workspace ?? "");
      const preferred = cfg.defaults?.provider;
      const installed = p.providers.filter(x => x.installed && x.enabled !== false);
      if (preferred && installed.some(x => x.provider === preferred)) setProvider(preferred);
      else if (installed[0]) setProvider(installed[0].provider);
      setLoaded(true);
    }).catch(e => { setLoadError(errorText(e)); ui.notify("err", errorText(e)); setLoaded(true); });
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const installed = providers.filter(p => p.installed && p.enabled !== false);
  const recent = useMemo(() => {
    const seen = new Set<string>();
    return props.sessions
      .filter(s => s.workspace && !seen.has(s.workspace.trim().toLowerCase()) && !!seen.add(s.workspace.trim().toLowerCase()))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .slice(0, 8);
  }, [props.sessions]);

  let args: string[] = [];
  let argsError: string | null = null;
  try { args = splitArgs(argsText); } catch (e) { argsError = errorText(e); }
  const bypassFlags = args.filter(isBypassFlag);
  const command = `limitless ${provider} --workspace "${workspace || "<project>"}"${args.length ? ` -- ${displayArgs(args)}` : ""}`;

  const patchPolicy = async (patch: Record<string, unknown>, revert: () => void) => {
    try { await api.patchSettings(patch); }
    catch (e) { revert(); ui.notify("err", errorText(e)); }
  };

  const toggleAuto = (checked: boolean) => {
    setAutoResume(checked);
    void patchPolicy({ autoResume: checked }, () => setAutoResume(!checked));
  };
  const toggleReopen = (checked: boolean) => {
    setReopenTui(checked);
    void patchPolicy({ resume: { ...config.resume, reopenTui: checked } }, () => setReopenTui(!checked));
  };
  const toggleHandoff = (checked: boolean) => {
    setHandoff(checked);
    if (checked) setReopenTui(true);
    void patchPolicy({ resume: { ...config.resume, reopenTui: checked ? true : reopenTui, handoffOpenTui: checked } }, () => setHandoff(!checked));
  };
  const saveMargin = () => {
    const minutes = Math.max(0, Number(marginMin) || 0);
    void patchPolicy({ resumeSafetyMarginMs: minutes * 60_000 }, () => setMarginMin(String(Math.round((config.resumeSafetyMarginMs ?? 120_000) / 60_000))));
  };
  const saveRetries = () => {
    const n = Math.max(1, Math.round(Number(retryLimit) || 1));
    void patchPolicy({ retry: { ...config.retry, maxRetriesPerInterruption: n } }, () => setRetryLimit(String(config.retry?.maxRetriesPerInterruption ?? 3)));
  };

  const openNative = async () => {
    if (!workspace.trim()) { ui.notify("err", "Choose or enter a project directory first."); return; }
    if (argsError) { ui.notify("err", argsError); return; }
    setBusy(true);
    try {
      const r = await api.openTerminal({ provider, workspace: workspace.trim(), adapterArgs: args.length ? args : undefined });
      ui.notify(r.ok ? "ok" : "err", r.detail);
    } catch (e) { ui.notify("err", errorText(e)); }
    finally { setBusy(false); }
  };

  const startUnattended = async () => {
    if (!workspace.trim() || !prompt.trim()) { ui.notify("err", "A project directory and task are required for unattended mode."); return; }
    if (argsError) { ui.notify("err", argsError); return; }
    setBusy(true);
    try {
      const budgetMinutes = Number(budgetMin);
      const r = await api.launch({
        provider, workspace: workspace.trim(), prompt: prompt.trim(),
        adapterArgs: args.length ? args : undefined,
        budgetMs: budgetMin.trim() && Number.isFinite(budgetMinutes) ? Math.max(1, budgetMinutes) * 60_000 : undefined,
      });
      ui.notify("ok", `Session ${r.sessionId.slice(0, 8)} started.`);
      props.nav("session", r.sessionId);
    } catch (e) { ui.notify("err", errorText(e)); }
    finally { setBusy(false); }
  };

  const copy = async () => {
    try { await copyText(command); ui.notify("ok", "Terminal command copied. It runs in your own terminal; this app remains a viewer."); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  return (
    <div class="page">
      <PageHeader eyebrow="Launch" title="New session"
        subtitle="Pick an agent and a project. The provider opens in a real terminal with no initial prompt, so its own shortcuts, approvals, and model picker work normally." />

      <div class="mode-switch" role="tablist" aria-label="Session mode">
        <button role="tab" aria-selected={mode === "native"} class={mode === "native" ? "active" : ""} onClick={() => setMode("native")}>
          <Icon name="terminal" size={17} /><span><b>Native terminal</b><small>Recommended · full interactive TUI</small></span>
        </button>
        <button role="tab" aria-selected={mode === "unattended"} class={mode === "unattended" ? "active" : ""} onClick={() => setMode("unattended")}>
          <Icon name="activity" size={17} /><span><b>Headless task</b><small>Optional · predefined prompt</small></span>
        </button>
      </div>

      <div class="launch-grid">
        <div class="launch-main">
          <section class="card">
            <div class="card-head"><div><h2>1. Choose agent</h2><p>Only CLIs detected on this machine are selectable.</p></div><span class="count-chip">{loaded ? `${installed.length} detected` : "Detecting…"}</span></div>
            {loadError ? (
              <div class="banner banner-warn compact"><Icon name="alert" size={15} /><div><b>Could not check installed agents.</b> {loadError}</div><button class="btn" onClick={load}>Retry</button></div>
            ) : !loaded ? <div class="loading-line" /> : installed.length === 0 ? (
              <EmptyState icon="providers" title="No supported agent found">
                Install Codex, Claude Code, Gemini, OpenCode, Cursor CLI, or Copilot CLI and run <span class="mono">limitless doctor</span>. LIMITLESS RESUME does not download provider software.
              </EmptyState>
            ) : (
              <div class="provider-picker">
                {installed.map(p => (
                  <button key={p.provider} class={"provider-option" + (provider === p.provider ? " selected" : "")} onClick={() => setProvider(p.provider)} aria-pressed={provider === p.provider}>
                    <span class="provider-glyph" data-provider={p.provider}>{providerGlyph(p.provider)}</span>
                    <span class="provider-option-name"><b>{providerName(p.provider, p.displayName)}</b><small>{p.version ? `v${p.version}` : "version unknown"}</small></span>
                    {provider === p.provider && <Icon name="check" size={14} />}
                  </button>
                ))}
              </div>
            )}
          </section>

          <section class="card">
            <div class="card-head"><div><h2>2. Choose project</h2><p>The provider is pinned to this directory.</p></div><Icon name="folder" size={17} /></div>
            <label class="field"><span>Project directory</span>
              <input class="mono" type="text" value={workspace} placeholder="C:\Projects\my-app"
                onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
            </label>
            {recent.length > 0 && (
              <div class="recent-projects">
                <span class="mini-label">Recent projects</span>
                <div class="project-chips">
                  {recent.map(s => (
                    <button key={s.workspace} class={"project-chip" + (workspace === s.workspace ? " selected" : "")} onClick={() => setWorkspace(s.workspace)} title={s.workspace}>
                      <Icon name="folder" size={13} />
                      <span>{projectName(s.workspace)}</span>
                      <small>{fmtDateTime(s.updatedAtMs).split(",")[0]}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {mode === "unattended" && (
              <label class="field task-prompt"><span>Task prompt</span>
                <textarea rows={4} value={prompt} placeholder="Describe the task the headless agent should complete."
                  onInput={e => setPrompt((e.target as HTMLTextAreaElement).value)} />
              </label>
            )}
          </section>

          <details class="card advanced-card" open={false}>
            <summary>Advanced provider options <span>Arguments, budget, recovery policy</span></summary>
            <div class="advanced-body">
              <label class="field"><span>Provider arguments <em>forwarded as argv, never through a shell</em></span>
                <input class="mono" type="text" value={argsText} placeholder={'--model gpt-5.2  ·  --yolo'} onInput={e => setArgsText((e.target as HTMLInputElement).value)} />
                <span class="field-note"><Icon name="shield" size={12} /> Arguments are stored as launch evidence. Never paste API keys or tokens here; sign in through the provider CLI.</span>
                {argsError && <div class="field-error">{argsError}</div>}
                {bypassFlags.length > 0 && (
                  <div class="banner banner-warn compact"><Icon name="alert" size={15} /><div><b>Approval bypass requested.</b> {bypassFlags.join(", ")} can let the agent edit files and run commands without asking. Use it only in an isolated workspace.</div></div>
                )}
              </label>
              {mode === "unattended" && (
                <label class="field"><span>Unattended runtime budget <em>optional, minutes</em></span>
                  <input type="number" min="1" value={budgetMin} placeholder="Daemon default" onInput={e => setBudgetMin((e.target as HTMLInputElement).value)} />
                </label>
              )}
              <div class="policy-grid">
                <label class="check-row">
                  <input type="checkbox" checked={autoResume} onChange={e => toggleAuto((e.target as HTMLInputElement).checked)} />
                  <span><b>Automatic resume</b><small>Explicit opt-in for unattended continuation.</small></span>
                </label>
                <label class="check-row">
                  <input type="checkbox" checked={reopenTui} onChange={e => toggleReopen((e.target as HTMLInputElement).checked)} />
                  <span><b>Reopen the TUI</b><small>After reset, restore the provider terminal.</small></span>
                </label>
                <label class="check-row">
                  <input type="checkbox" checked={handoff} onChange={e => toggleHandoff((e.target as HTMLInputElement).checked)} />
                  <span><b>Idle TUI handoff</b><small>Opt-in: replace a verified idle, quota-blocked TUI with the same conversation.</small></span>
                </label>
                <div class="mini-fields">
                  <label class="field"><span>Reset margin <em>minutes</em></span><input type="number" min="0" value={marginMin} onInput={e => setMarginMin((e.target as HTMLInputElement).value)} onBlur={saveMargin} /></label>
                  <label class="field"><span>Retry cap</span><input type="number" min="1" max="50" value={retryLimit} onInput={e => setRetryLimit((e.target as HTMLInputElement).value)} onBlur={saveRetries} /></label>
                </div>
              </div>
            </div>
          </details>
        </div>

        <aside class="launch-side">
          <section class="card launch-summary">
            <div class="summary-head"><span class="eyebrow">Ready to launch</span><Icon name="terminal" size={18} /></div>
            <div class="summary-provider"><span class="provider-glyph large" data-provider={provider}>{providerGlyph(provider)}</span><div><b>{providerName(provider)}</b><small>{!loaded ? "Checking CLI…" : installed.find(p => p.provider === provider)?.version ? `v${installed.find(p => p.provider === provider)!.version}` : "CLI version unknown"}</small></div></div>
            <dl class="facts tight">
              <dt>Mode</dt><dd>{mode === "native" ? "Interactive TUI" : "Headless task"}</dd>
              <dt>Project</dt><dd class="path">{workspace || "Not selected"}</dd>
              <dt>Initial prompt</dt><dd>{mode === "native" ? "None — you type in the TUI" : "Provided task"}</dd>
              <dt>Automatic resume</dt><dd>{autoResume ? "Enabled" : "Off — manual"}</dd>
              <dt>Idle handoff</dt><dd>{handoff ? "Enabled" : "Off"}</dd>
            </dl>
            <button class="btn primary wide" disabled={busy || !workspace.trim() || !!argsError || (mode === "unattended" && !prompt.trim())}
              onClick={() => void (mode === "native" ? openNative() : startUnattended())}>
              {busy ? <><Icon name="refresh" size={15} class="spin" />Starting…</> : mode === "native" ? <><Icon name="terminal" size={15} />Open native terminal</> : <><Icon name="play" size={15} />Start headless session</>}
            </button>
            <button class="btn wide" onClick={() => void copy()}><Icon name="copy" size={14} />Copy terminal command</button>
            <p class="hint">{mode === "native" ? "The TUI opens outside this window. Closing the desktop shell never stops it." : "The task runs under the daemon. Watch its status here."}</p>
          </section>

          {mode === "native" && (
            <section class="card command-card">
              <div class="mini-label">Terminal command</div>
              <code>{command}</code>
              <p><Icon name="shield" size={13} />No prompt is typed for you. Approvals remain yours.</p>
            </section>
          )}

          <section class="card launch-note">
            <div class="mini-label">What happens at quota</div>
            <ol>
              <li>The provider's usage-limit evidence is classified and persisted.</li>
              <li>A reset time is used only if the provider supplied one; otherwise a bounded estimate is labeled as such.</li>
              <li>The exact conversation is resumed once eligible. A second agent is never started while the original TUI owns it.</li>
            </ol>
            <button class="link-btn" onClick={() => props.nav("providers")}>Review provider capabilities <Icon name="chevron" size={12} /></button>
          </section>
        </aside>
      </div>
    </div>
  );
}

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
  resume?: { continuationMessage?: string; allowPtyInjection?: boolean };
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
  const command = `limitless ${provider}${args.length ? ` ${displayArgs(args)}` : ""}`;
  const message = (config.resume?.continuationMessage ?? "").trim() || "Continue";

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
    if (!workspace.trim() || !prompt.trim()) { ui.notify("err", "A project directory and task are required."); return; }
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
    try { await copyText(command); ui.notify("ok", "Command copied."); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  return (
    <div class="page">
      <PageHeader title="New session"
        subtitle="Open your coding agent in a terminal. Limitless stays with it and continues after a quota reset." />

      <div class="mode-switch" role="tablist" aria-label="Session mode">
        <button role="tab" aria-selected={mode === "native"} class={mode === "native" ? "active" : ""} onClick={() => setMode("native")}>
          <Icon name="terminal" size={17} /><span><b>Open a terminal</b><small>Full interactive agent</small></span>
        </button>
        <button role="tab" aria-selected={mode === "unattended"} class={mode === "unattended" ? "active" : ""} onClick={() => setMode("unattended")}>
          <Icon name="activity" size={17} /><span><b>Run a task</b><small>Background, with a prompt</small></span>
        </button>
      </div>

      <div class="launch-grid">
        <div class="launch-main">
          <section class="card">
            <div class="card-head"><div><h2>Agent</h2><p>Only agents found on this computer can be selected.</p></div><span class="count-chip">{loaded ? `${installed.length} found` : "Checking…"}</span></div>
            {loadError ? (
              <div class="banner banner-error compact"><Icon name="alert" size={15} /><div>{loadError}</div><button class="btn" onClick={load}>Retry</button></div>
            ) : !loaded ? <div class="loading-line" /> : installed.length === 0 ? (
              <EmptyState icon="providers" title="No agent found">
                Install Codex, Claude Code, Gemini, OpenCode, Cursor CLI, or Copilot CLI and run <span class="mono">limitless doctor</span>.
              </EmptyState>
            ) : (
              <div class="provider-picker">
                {installed.map(p => (
                  <button key={p.provider} class={"provider-option" + (provider === p.provider ? " selected" : "")} onClick={() => setProvider(p.provider)} aria-pressed={provider === p.provider}>
                    <span class="provider-glyph">{providerGlyph(p.provider)}</span>
                    <span class="provider-option-name"><b>{providerName(p.provider, p.displayName)}</b><small>{p.version ? `v${p.version}` : "version unknown"}</small></span>
                    {provider === p.provider && <Icon name="check" size={14} />}
                  </button>
                ))}
              </div>
            )}
          </section>

          <section class="card">
            <div class="card-head"><div><h2>Project</h2><p>The agent opens in this folder.</p></div><Icon name="folder" size={17} /></div>
            <label class="field"><span>Project folder</span>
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
              <label class="field task-prompt"><span>Task</span>
                <textarea rows={4} value={prompt} placeholder="Describe the task the agent should complete."
                  onInput={e => setPrompt((e.target as HTMLTextAreaElement).value)} />
              </label>
            )}
          </section>

          <details class="card advanced-card" open={false}>
            <summary>More options <span>Agent arguments, background time limit</span></summary>
            <div class="advanced-body">
              <label class="field"><span>Agent arguments</span>
                <input class="mono" type="text" value={argsText} placeholder="--model gpt-5.2  ·  --yolo" onInput={e => setArgsText((e.target as HTMLInputElement).value)} />
                <span class="field-note"><Icon name="shield" size={12} /> Never paste API keys here; sign in through the agent itself.</span>
                {argsError && <div class="field-error">{argsError}</div>}
                {bypassFlags.length > 0 && (
                  <div class="banner banner-warn compact"><Icon name="alert" size={15} /><div><b>Approval bypass requested.</b> {bypassFlags.join(", ")} lets the agent edit files and run commands without asking.</div></div>
                )}
              </label>
              {mode === "unattended" && (
                <label class="field"><span>Time limit <em>optional, minutes</em></span>
                  <input type="number" min="1" value={budgetMin} placeholder="Daemon default" onInput={e => setBudgetMin((e.target as HTMLInputElement).value)} />
                </label>
              )}
            </div>
          </details>
        </div>

        <aside class="launch-side">
          <section class="card launch-summary">
            <div class="summary-head"><span class="eyebrow">Ready</span><Icon name="terminal" size={18} /></div>
            <div class="summary-provider"><span class="provider-glyph large">{providerGlyph(provider)}</span><div><b>{providerName(provider)}</b><small>{!loaded ? "Checking…" : installed.find(p => p.provider === provider)?.version ? `v${installed.find(p => p.provider === provider)!.version}` : "version unknown"}</small></div></div>
            <dl class="facts tight">
              <dt>Mode</dt><dd>{mode === "native" ? "Terminal window" : "Background task"}</dd>
              <dt>Project</dt><dd class="path">{workspace || "Not chosen"}</dd>
              <dt>Auto recovery</dt><dd>{config.autoResume ? "On" : "Off — manual"}</dd>
              <dt>After reset</dt><dd class="message-chip">“{message}”</dd>
            </dl>
            <button class="btn primary wide" disabled={busy || !workspace.trim() || !!argsError || (mode === "unattended" && !prompt.trim())}
              onClick={() => void (mode === "native" ? openNative() : startUnattended())}>
              {busy ? <><Icon name="refresh" size={15} class="spin" />Starting…</> : mode === "native" ? <><Icon name="terminal" size={15} />Open terminal</> : <><Icon name="play" size={15} />Start task</>}
            </button>
            <button class="btn wide" onClick={() => void copy()}><Icon name="copy" size={14} />Copy command</button>
            <p class="hint">{mode === "native" ? "The terminal opens outside this window. Closing this window never stops it." : "The task runs in the background. Watch it here."}</p>
          </section>

          {mode === "native" && (
            <section class="card command-card">
              <div class="mini-label">Run in the project folder</div>
              <code>{command}</code>
            </section>
          )}

          <section class="card launch-note">
            <div class="mini-label">After a quota reset</div>
            <ol>
              <li>Limitless detects the limit and waits for the reset.</li>
              <li>When the window is open, it types “{message}” there.</li>
              <li>No second agent starts while the window is open.</li>
            </ol>
            <button class="link-btn" onClick={() => props.nav("settings")}>Change recovery settings <Icon name="chevron" size={12} /></button>
          </section>
        </aside>
      </div>
    </div>
  );
}

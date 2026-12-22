import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, type Health } from "../api";
import { Icon, PageHeader, errorText, useUI, type IconName } from "../shared";
import type { Theme } from "../theme";

interface SettingsConfig {
  autoResume?: boolean;
  manualOnly?: boolean;
  dryRun?: boolean;
  resumeSafetyMarginMs?: number;
  postResetExtraDelayMs?: number;
  maxUnattendedMs?: number;
  unattendedExtendedMaxMs?: number;
  unattendedRecoveryWindowMs?: number;
  retry?: {
    maxRetriesPerInterruption?: number; maxUsageWindows?: number; noResetTimeDelayMs?: number;
    backoffMultiplier?: number; maxBackoffMs?: number; autoResumeWithoutReset?: boolean;
  };
  resume?: { reopenTui?: boolean; handoffOpenTui?: boolean; handoffIdleMs?: number; allowPtyInjection?: boolean };
  notifications?: { terminal?: boolean; native?: boolean };
  logging?: { level?: string; fileDir?: string };
  concurrency?: { maxActiveSessions?: number };
  background?: { enabled?: boolean; loginAutostart?: boolean; logDir?: string };
  ui?: { theme?: Theme; controlPlane?: { webFallback?: boolean; enabled?: boolean; port?: number } };
  defaults?: { provider?: string; workspace?: string; mode?: "native" | "unattended" };
}

export function Settings(props: { theme: Theme; setTheme: (t: Theme) => void }) {
  const [config, setConfig] = useState<SettingsConfig | null>(null);
  const [path, setPath] = useState("");
  const [health, setHealth] = useState<Health>();
  const [workspace, setWorkspace] = useState("");
  const [loading, setLoading] = useState(true);
  const ui = useUI();

  const load = () => {
    void api.settings().then(r => {
      const cfg = r.config as SettingsConfig;
      setConfig(cfg);
      setPath(r.path);
      setWorkspace(cfg.defaults?.workspace ?? "");
      setLoading(false);
    }).catch(e => { ui.notify("err", errorText(e)); setLoading(false); });
    void api.health().then(setHealth).catch(() => {});
  };
  useEffect(load, []);

  const patch = async (body: Record<string, unknown>, message = "Settings saved and applied live.") => {
    try {
      await api.patchSettings(body);
      const fresh = await api.settings();
      setConfig(fresh.config as SettingsConfig);
      setPath(fresh.path);
      ui.notify("ok", message);
    } catch (e) {
      ui.notify("err", errorText(e));
      load();
    }
  };

  if (loading || !config) return <div class="page"><div class="detail-skeleton"><span /><span /><span /></div></div>;

  const toggleLongRunning = async (enabled: boolean) => {
    if (enabled) {
      const ok = await ui.confirm({
        title: "Enable longer-running supervision?",
        body: <><p>This explicitly raises the local supervision budget beyond the standard {((config.maxUnattendedMs ?? 72 * 3_600_000) / 3_600_000).toFixed(0)}h cap.</p><p>It does not bypass provider quotas, approvals, retries, or usage-window limits. The budget remains bounded and is never extended automatically.</p></>,
        confirmLabel: "Enable long-running cap",
      });
      if (!ok) return;
    }
    await patch(
      { unattendedExtendedMaxMs: enabled ? 7 * 24 * 3_600_000 : 0 },
      enabled ? "Long-running local supervision cap enabled explicitly." : "Long-running cap disabled; the standard cap applies.",
    );
  };

  const toggleAutostart = async (enabled: boolean) => {
    if (enabled) {
      const ok = await ui.confirm({
        title: "Keep the supervisor protected?",
        body: <><p>This installs a per-user login entry (a Windows scheduled task or Startup script; systemd user service or LaunchAgent elsewhere) that runs the crash guardian.</p><p>It starts one daemon at logon and restarts it only after an unexpected exit. A manual stop is respected for the current Windows session. No admin rights are requested, and you can remove it here at any time.</p></>,
        confirmLabel: "Install startup entry",
      });
      if (!ok) return;
    }
    try {
      const r = await api.setAutostart(enabled);
      if (!r.ok) throw new Error(r.detail);
      await patch(
        { background: { ...background, loginAutostart: enabled } },
        enabled ? "Login startup entry installed and preference saved." : "Login startup entry removed.",
      );
    } catch (e) {
      ui.notify("err", errorText(e));
      load();
    }
  };

  const retry = config.retry ?? {};
  const resume = config.resume ?? {};
  const uiCfg = config.ui ?? {};
  const background = config.background ?? {};
  const defaults = config.defaults ?? {};

  return (
    <div class="page settings-page">
      <PageHeader eyebrow="Preferences" title="Settings"
        subtitle={<>Changes are validated and applied live by the daemon, then written to <span class="mono">{path}</span>.</>} />

      <div class="settings-layout">
        <div class="settings-nav" aria-label="Settings sections">
          <a href="#recovery">Recovery</a>
          <a href="#handoff">Interactive handoff</a>
          <a href="#launch">Launch defaults</a>
          <a href="#desktop">Desktop & notifications</a>
          <a href="#advanced">Advanced</a>
          <a href="#about">About</a>
        </div>

        <div class="settings-content">
          <SettingsSection id="recovery" icon="clock" title="Quota recovery" note="Automatic continuation is always explicit opt-in. A waiting session sends no provider requests.">
            <SettingRow title="Automatic resumption" note="When a verified quota resets, resume the exact conversation without asking. Off by default." control={
              <Switch checked={config.autoResume === true} onChange={v => void patch({ autoResume: v }, v ? "Automatic recovery enabled. Use it deliberately." : "Automatic recovery disabled. Sessions will wait for you.")} />
            } />
            {config.autoResume && (
              <div class="banner banner-info compact"><Icon name="shield" size={15} /><div>Automatic recovery requires an exact conversation ID, a supported provider path, and no human-action block. Approvals are never answered for you.</div></div>
            )}
            <div class="setting-grid">
              <DurationRow label="Safety margin after reset" note="Extra time after the provider's stated deadline." value={config.resumeSafetyMarginMs ?? 120_000} onSave={v => void patch({ resumeSafetyMarginMs: v })} />
              <DurationRow label="Extra post-reset delay" note="Applied once per interruption. Default one minute." value={config.postResetExtraDelayMs ?? 60_000} onSave={v => void patch({ postResetExtraDelayMs: v })} />
              <DurationRow label="Local recovery window after wake" note="Local supervision time, not a provider deadline. Used to check whether the cap covers one governed recovery." value={config.unattendedRecoveryWindowMs ?? 6 * 3_600_000} onSave={v => void patch({ unattendedRecoveryWindowMs: v })} />
              <NumberRow label="Retries per interruption" note="Bounds repeated recovery after another quota hit." value={retry.maxRetriesPerInterruption ?? 3} min={1} max={50} onSave={v => void patch({ retry: { ...retry, maxRetriesPerInterruption: v } })} />
              <NumberRow label="Usage windows per session" note="Stops after this many provider quota windows." value={retry.maxUsageWindows ?? 5} min={1} max={50} onSave={v => void patch({ retry: { ...retry, maxUsageWindows: v } })} />
            </div>
            <div class="setting-divider" />
            <SettingRow title="Recover when no reset time is supplied" note="Use bounded, clearly labeled estimated checks. Never presented as a provider-confirmed reset." control={
              <Switch checked={retry.autoResumeWithoutReset !== false} onChange={v => void patch({ retry: { ...retry, autoResumeWithoutReset: v } })} />
            } />
            <div class="setting-grid">
              <DurationRow label="First estimated check" note="Then bounded exponential backoff." value={retry.noResetTimeDelayMs ?? 1_800_000} onSave={v => void patch({ retry: { ...retry, noResetTimeDelayMs: v } })} />
              <NumberRow label="Backoff multiplier" note="Between 1× and 10×." value={retry.backoffMultiplier ?? 2} min={1} max={10} step={0.5} onSave={v => void patch({ retry: { ...retry, backoffMultiplier: v } })} />
              <DurationRow label="Maximum backoff" note="Upper bound for estimated checks." value={retry.maxBackoffMs ?? 28_800_000} onSave={v => void patch({ retry: { ...retry, maxBackoffMs: v } })} />
            </div>
          </SettingsSection>

          <SettingsSection id="handoff" icon="terminal" title="Interactive handoff" note="Controls what happens when a quota-blocked TUI remains open.">
            <SettingRow title="Reopen the provider TUI after reset" note="Restore the same conversation in a terminal instead of a hidden headless continuation. Requires an identified conversation and a PTY." control={
              <Switch checked={resume.reopenTui === true} onChange={v => void patch({ resume: { ...resume, reopenTui: v } })} />
            } />
            <SettingRow title="Allow verified idle TUI handoff" note="Opt-in and safety-gated. After quota evidence and a quiet period, the one blocked TUI may be terminated and its exact conversation reopened. Never applies to active output or approvals." control={
              <Switch checked={resume.handoffOpenTui === true} onChange={v => {
                void patch({ resume: { ...resume, handoffOpenTui: v, ...(v ? { reopenTui: true } : {}) } }, v ? "Idle handoff enabled. It still requires verified quota evidence and a quiet window." : "Idle handoff disabled.");
              }} />
            } />
            <div class="setting-grid">
              <DurationRow label="Required quiet period" note="No agent output for this long before handoff can act. Minimum 5 seconds." value={resume.handoffIdleMs ?? 60_000} onSave={v => void patch({ resume: { ...resume, handoffIdleMs: Math.max(5_000, v) } })} minMs={5_000} />
              <NumberRow label="Maximum active sessions" note="Applies to launches and recovery." value={config.concurrency?.maxActiveSessions ?? 5} min={1} max={50} onSave={v => void patch({ concurrency: { maxActiveSessions: v } })} />
            </div>
            {resume.handoffOpenTui && <div class="banner banner-warn compact"><Icon name="alert" size={15} /><div><b>Idle handoff is enabled.</b> It tree-terminates a verified quota-blocked TUI after the quiet period, verifies it is dead, then reopens the exact conversation. It cannot run while output or an approval prompt is active.</div></div>}
          </SettingsSection>

          <SettingsSection id="launch" icon="spark" title="Launch defaults" note="Prefill the New Session screen. These settings never start an agent by themselves.">
            <div class="setting-grid">
              <label class="field"><span>Default provider</span>
                <select value={defaults.provider ?? "codex"} onChange={e => void patch({ defaults: { ...defaults, provider: (e.target as HTMLSelectElement).value } })}>
                  <option value="codex">OpenAI Codex CLI</option><option value="claude">Anthropic Claude Code</option><option value="gemini">Google Gemini CLI</option>
                  <option value="opencode">OpenCode</option><option value="cursor">Cursor CLI</option><option value="copilot">GitHub Copilot CLI</option>
                </select>
              </label>
              <label class="field"><span>Default mode</span>
                <select value={defaults.mode ?? "native"} onChange={e => void patch({ defaults: { ...defaults, mode: (e.target as HTMLSelectElement).value as "native" | "unattended" } })}>
                  <option value="native">Native interactive terminal</option>
                  <option value="unattended">Headless task</option>
                </select>
              </label>
            </div>
            <label class="field"><span>Default project directory <em>optional</em></span>
              <div class="field-inline">
                <input class="mono" type="text" value={workspace} placeholder="C:\Projects\my-app" onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
                <button class="btn" onClick={() => void patch({ defaults: { ...defaults, workspace: workspace.trim() } }, "Default project saved.")}>Save</button>
              </div>
            </label>
            <SettingRow title="Appearance" note="Theme is remembered on this device and stored in the daemon config." control={
              <div class="inline-toggle">
                <button class={"btn sm" + (props.theme === "dark" ? " selected" : "")} onClick={() => props.setTheme("dark")}><Icon name="moon" size={13} />Dark</button>
                <button class={"btn sm" + (props.theme === "light" ? " selected" : "")} onClick={() => props.setTheme("light")}><Icon name="sun" size={13} />Light</button>
              </div>
            } />
          </SettingsSection>

          <SettingsSection id="desktop" icon="settings" title="Desktop & notifications" note="The desktop shell is only a viewer. Closing it never stops the daemon or its agents.">
            <SettingRow title="Native desktop notifications" note="Quota reached, recovery scheduled, continuation, intervention, completion, and failure. No provider content or secrets are included." control={
              <Switch checked={config.notifications?.native === true} onChange={v => void patch({ notifications: { ...config.notifications, native: v } })} />
            } />
            <SettingRow title="Terminal notifications" note="Headless and daemon notices to stderr. Hidden while a full-screen TUI owns the terminal." control={
              <Switch checked={config.notifications?.terminal !== false} onChange={v => void patch({ notifications: { ...config.notifications, terminal: v } })} />
            } />
            <SettingRow title="Crash recovery & login protection" note="Installs a per-user guardian that starts one daemon at login and restarts it only after an unexpected exit. Manual stops are respected; persisted wake times survive crashes and restarts." control={
              <Switch checked={background.loginAutostart === true} onChange={v => void toggleAutostart(v)} />
            } />
            <SettingRow title="Browser fallback" note="If the desktop shell is absent, `limitless ui` may open the loopback UI in the default browser." control={
              <Switch checked={uiCfg.controlPlane?.webFallback !== false} onChange={v => void patch({ ui: { ...uiCfg, controlPlane: { ...uiCfg.controlPlane, webFallback: v } } })} />
            } />
          </SettingsSection>

          <SettingsSection id="advanced" icon="shield" title="Advanced safety" note="These modes trade automation for control. Leave them off unless you are testing recovery.">
            <SettingRow title="Manual-only mode" note="Never resume automatically, even when auto-resume is enabled." control={
              <Switch checked={config.manualOnly === true} onChange={v => void patch({ manualOnly: v })} />
            } />
            <SettingRow title="Dry run" note="Build and log the recovery plan without spawning a continuation." control={
              <Switch checked={config.dryRun === true} onChange={v => void patch({ dryRun: v })} />
            } />
            <div class="setting-grid">
              <DurationRow label="Standard unattended cap" note="Local per-session hard cap (default 72h). It is reset-aware within this limit, but never extended silently." value={config.maxUnattendedMs ?? 72 * 3_600_000} onSave={v => void patch({ maxUnattendedMs: v })} />
              <label class="field"><span>Logging level</span>
                <select value={config.logging?.level ?? "info"} onChange={e => void patch({ logging: { ...config.logging, level: (e.target as HTMLSelectElement).value } })}>
                  <option value="debug">Debug</option><option value="info">Info</option><option value="warn">Warn</option><option value="error">Error</option>
                </select>
              </label>
            </div>
            {(config.maxUnattendedMs ?? 72 * 3_600_000) === 0 ? (
              <div class="banner banner-error compact"><Icon name="alert" size={15} /><div><b>The local supervision cap is disabled (0).</b> This is an explicit unlimited local policy; provider reset limits, retry limits and usage-window limits still apply. Set a positive cap unless you deliberately want this.</div></div>
            ) : (config.maxUnattendedMs ?? 72 * 3_600_000) < 72 * 3_600_000 ? (
              <div class="banner banner-warn compact"><Icon name="alert" size={15} /><div><b>The standard local cap is shorter than 72h.</b> A multi-day provider quota window may outlive it. Limitless will warn at the quota wait and will not extend the cap unless you explicitly authorize it.</div></div>
            ) : null}
            <div class="setting-divider" />
            <SettingRow title="Longer-running supervision cap" note="Explicit opt-in. Keeps the same bounded retries, provider quota checks, and approval rules; allows a local cap beyond the standard 72h." control={
              <Switch checked={(config.unattendedExtendedMaxMs ?? 0) > 0} onChange={v => void toggleLongRunning(v)} />
            } />
            {(config.unattendedExtendedMaxMs ?? 0) > 0 && (
              <div class="setting-grid">
                <DurationRow label="Long-running cap" note="Explicit extended local cap. Maximum 30 days; no automatic extension." value={config.unattendedExtendedMaxMs ?? 7 * 24 * 3_600_000} onSave={v => void patch({ unattendedExtendedMaxMs: v })} minMs={60_000} />
              </div>
            )}
            <div class="fact-box">
              <div><span>Log directory</span><code>{config.logging?.fileDir ?? "~/.limitless-resume/logs"}</code></div>
              <div><span>State database</span><code>{health?.statePath ?? "—"}</code></div>
              <div><span>Daemon</span><code>pid {health?.daemonPid ?? "?"} · v{health?.version ?? "?"}</code></div>
              <div><span>Crash guardian</span><code>{health?.supervisor?.guardian.running ? `pid ${health.supervisor.guardian.pid} · ${health.supervisor.guardian.phase ?? "active"}` : health?.supervisor?.guardian.installed ? "enabled · not running" : "not installed"}</code></div>
            </div>
            <p class="hint">Archiving history never deletes the provider conversation. LIMITLESS RESUME does not automatically purge logs or sessions; remove archived rows only with an explicit database workflow.</p>
          </SettingsSection>

          <SettingsSection id="about" icon="database" title="About this build" note="Identity of the process serving this window.">
            <dl class="facts">
              <dt>Version</dt><dd>{health?.version ?? "unknown"}</dd>
              <dt>Profile</dt><dd>{health?.profile === "isolated" ? "Isolated test profile" : "Default profile"}</dd>
              <dt>Control plane</dt><dd>127.0.0.1:{health?.uiPort ?? "?"}</dd>
              <dt>Config file</dt><dd>{path || "—"}</dd>
              <dt>State database</dt><dd>{health?.statePath ?? "—"}</dd>
              <dt>Daemon executable</dt><dd>{health?.daemonExecutable ?? "—"}</dd>
              <dt>Session history</dt><dd>{health?.totalSessions ?? 0} persisted rows</dd>
            </dl>
            <div class="about-actions">
              <a class="btn" href="https://github.com/7id0o/limitless-resume" target="_blank" rel="noreferrer"><Icon name="external" size={13} />Repository</a>
              <a class="btn" href="https://github.com/7id0o/limitless-resume/blob/main/docs/faq.md" target="_blank" rel="noreferrer"><Icon name="external" size={13} />FAQ</a>
              <a class="btn" href="https://github.com/7id0o/limitless-resume/blob/main/docs/troubleshooting.md" target="_blank" rel="noreferrer"><Icon name="external" size={13} />Troubleshooting</a>
            </div>
            <p class="hint">Local-first. No telemetry. Provider credentials stay in the provider CLI.</p>
          </SettingsSection>
        </div>
      </div>
    </div>
  );
}

function SettingsSection(props: { id: string; icon: IconName; title: string; note: string; children: ComponentChildren }) {
  return (
    <section class="settings-section" id={props.id}>
      <div class="settings-head">
        <span class="settings-icon"><Icon name={props.icon} size={17} /></span>
        <div><h2>{props.title}</h2><p>{props.note}</p></div>
      </div>
      <div class="card settings-card">{props.children}</div>
    </section>
  );
}

function SettingRow(props: { title: string; note: string; control: ComponentChildren }) {
  return <div class="setting-row"><div><b>{props.title}</b><p>{props.note}</p></div><div class="setting-control">{props.control}</div></div>;
}

function Switch(props: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label class="switch">
      <input type="checkbox" role="switch" checked={props.checked} onChange={e => props.onChange((e.target as HTMLInputElement).checked)} />
      <span class="switch-track"><span /></span>
    </label>
  );
}

function DurationRow(props: { label: string; note: string; value: number; onSave: (ms: number) => void; minMs?: number }) {
  return <NumberRow label={props.label} note={props.note} value={Math.round(props.value / 60_000)} min={Math.ceil((props.minMs ?? 0) / 60_000)} suffix="min" onSave={minutes => props.onSave(Math.max(props.minMs ?? 0, minutes * 60_000))} />;
}

function NumberRow(props: { label: string; note: string; value: number; min?: number; max?: number; step?: number; suffix?: string; onSave: (value: number) => void }) {
  const [draft, setDraft] = useState(String(props.value));
  useEffect(() => setDraft(String(props.value)), [props.value]);
  const commit = () => {
    const n = Number(draft);
    if (!Number.isFinite(n)) { setDraft(String(props.value)); return; }
    const clamped = Math.min(props.max ?? Number.POSITIVE_INFINITY, Math.max(props.min ?? Number.NEGATIVE_INFINITY, n));
    setDraft(String(clamped));
    if (clamped !== props.value) props.onSave(clamped);
  };
  return (
    <label class="field"><span>{props.label}{props.suffix ? ` (${props.suffix})` : ""}</span>
      <input type="number" value={draft} min={props.min} max={props.max} step={props.step}
        onInput={e => setDraft((e.target as HTMLInputElement).value)} onBlur={commit}
        onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
      <small class="hint">{props.note}</small>
    </label>
  );
}

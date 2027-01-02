import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, type Health } from "../api";
import { PageHeader, errorText, useUI } from "../shared";
import type { Theme } from "../theme";
import type { Nav } from "../app";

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
  resume?: { reopenTui?: boolean; handoffOpenTui?: boolean; handoffIdleMs?: number; allowPtyInjection?: boolean; continuationMessage?: string };
  notifications?: { terminal?: boolean; native?: boolean };
  logging?: { level?: string; fileDir?: string };
  concurrency?: { maxActiveSessions?: number };
  background?: { enabled?: boolean; loginAutostart?: boolean; logDir?: string };
  ui?: { theme?: Theme; controlPlane?: { webFallback?: boolean; enabled?: boolean; port?: number } };
  defaults?: { provider?: string; workspace?: string; mode?: "native" | "unattended" };
}

export function Settings(props: { theme: Theme; setTheme: (t: Theme) => void; nav: Nav }) {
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

  const patch = async (body: Record<string, unknown>, message = "Settings saved.") => {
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
        title: "Allow longer running supervision?",
        body: <><p>This raises the local time limit above the standard {((config.maxUnattendedMs ?? 72 * 3_600_000) / 3_600_000).toFixed(0)}h cap.</p><p>It does not bypass provider quotas, approvals, retries, or usage-window limits. The limit stays bounded and is never extended by itself.</p></>,
        confirmLabel: "Enable longer limit",
      });
      if (!ok) return;
    }
    await patch(
      { unattendedExtendedMaxMs: enabled ? 7 * 24 * 3_600_000 : 0 },
      enabled ? "Longer supervision limit enabled." : "Longer limit disabled; the standard limit applies.",
    );
  };

  const toggleAutostart = async (enabled: boolean) => {
    if (enabled) {
      const ok = await ui.confirm({
        title: "Keep Limitless ready after login?",
        body: <><p>This adds a per-user login entry that starts the small background guardian. It starts one daemon at login and restarts it only after an unexpected exit.</p><p>A manual stop is respected. No admin rights are requested, and you can remove it here at any time.</p></>,
        confirmLabel: "Start at login",
      });
      if (!ok) return;
    }
    try {
      const r = await api.setAutostart(enabled);
      if (!r.ok) throw new Error(r.detail);
      await patch(
        { background: { ...background, loginAutostart: enabled } },
        enabled ? "Start at login is on." : "Start at login is off.",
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

  const jump = (e: MouseEvent, id: string) => {
    // Section links must not change location.hash: the app routes on the hash.
    e.preventDefault();
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  };

  return (
    <div class="page settings-page">
      <PageHeader title="Settings" />

      <div class="settings-layout">
        <nav class="settings-nav" aria-label="Settings sections">
          <a href="#recovery" onClick={e => jump(e, "recovery")}>Recovery</a>
          <a href="#launch" onClick={e => jump(e, "launch")}>New sessions</a>
          <a href="#desktop" onClick={e => jump(e, "desktop")}>Desktop</a>
          <a href="#advanced" onClick={e => jump(e, "advanced")}>Advanced</a>
          <a href="#system" onClick={e => jump(e, "system")}>System</a>
        </nav>

        <div class="settings-content">
          <SettingsSection id="recovery" title="Recovery" note="What Limitless does after a quota reset.">
            <SettingRow title="Resume automatically" note="Wait for the reset, then continue the same conversation." control={
              <Switch checked={config.autoResume === true} onChange={v => void patch({ autoResume: v }, v ? "Automatic recovery is on." : "Automatic recovery is off. Sessions wait for you.")} />
            } />
            <div class="setting-divider" />
            <ContinuationField
              value={resume.continuationMessage ?? ""}
              onSave={v => void patch({ resume: { ...resume, continuationMessage: v } }, v ? "Continuation message saved." : "Default message restored.")}
            />
            <SettingRow title="Send the message into the open agent window" note="When the agent window is still open, Limitless types the message above there and presses Enter. No second agent starts." control={
              <Switch checked={resume.allowPtyInjection === true} onChange={v => void patch({ resume: { ...resume, allowPtyInjection: v } })} />
            } />
            <div class="setting-grid">
              <DurationRow label="Wait after reset" note="Limitless sends the message this long after the reset time. Default: 1 minute." value={config.postResetExtraDelayMs ?? 60_000} onSave={v => void patch({ postResetExtraDelayMs: v })} />
            </div>
          </SettingsSection>

          <SettingsSection id="launch" title="New sessions" note="Defaults for the New session screen.">
            <div class="setting-grid">
              <label class="field"><span>Default agent</span>
                <select value={defaults.provider ?? "codex"} onChange={e => void patch({ defaults: { ...defaults, provider: (e.target as HTMLSelectElement).value } })}>
                  <option value="codex">OpenAI Codex CLI</option><option value="claude">Anthropic Claude Code</option><option value="gemini">Google Gemini CLI</option>
                  <option value="opencode">OpenCode</option><option value="cursor">Cursor CLI</option><option value="copilot">GitHub Copilot CLI</option>
                </select>
              </label>
              <label class="field"><span>Default mode</span>
                <select value={defaults.mode ?? "native"} onChange={e => void patch({ defaults: { ...defaults, mode: (e.target as HTMLSelectElement).value as "native" | "unattended" } })}>
                  <option value="native">Open a terminal</option>
                  <option value="unattended">Run a task in the background</option>
                </select>
              </label>
            </div>
            <label class="field"><span>Default project <em>optional</em></span>
              <div class="field-inline">
                <input class="mono" type="text" value={workspace} placeholder="C:\Projects\my-app" onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
                <button class="btn" onClick={() => void patch({ defaults: { ...defaults, workspace: workspace.trim() } }, "Default project saved.")}>Save</button>
              </div>
            </label>
            <SettingRow title="Appearance" note="Remembered on this computer." control={
              <div class="inline-toggle">
                <button class={"btn sm" + (props.theme === "dark" ? " selected" : "")} onClick={() => props.setTheme("dark")}>Dark</button>
                <button class={"btn sm" + (props.theme === "light" ? " selected" : "")} onClick={() => props.setTheme("light")}>Light</button>
              </div>
            } />
          </SettingsSection>

          <SettingsSection id="desktop" title="Desktop" note="Notifications and background protection.">
            <SettingRow title="Desktop notifications" note="Quota reached, recovery, continuation, completion, and failures. No prompts or secrets are included." control={
              <Switch checked={config.notifications?.native === true} onChange={v => void patch({ notifications: { ...config.notifications, native: v } })} />
            } />
            <SettingRow title="Start at login" note="Keeps the daemon ready after login and restarts it only after an unexpected stop." control={
              <Switch checked={background.loginAutostart === true} onChange={v => void toggleAutostart(v)} />
            } />
            <SettingRow title="Open the browser when the desktop app is missing" note="Used only when you run the UI from a terminal." control={
              <Switch checked={uiCfg.controlPlane?.webFallback !== false} onChange={v => void patch({ ui: { ...uiCfg, controlPlane: { ...uiCfg.controlPlane, webFallback: v } } })} />
            } />
          </SettingsSection>

          <details class="settings-section settings-advanced" id="advanced" data-reveal tabIndex={-1}>
            <summary>
              <div><b>Advanced settings</b><span>Retries, idle handoff, safety modes, local time limits, logging</span></div>
            </summary>
            <div class="card settings-card">
              <div class="setting-grid">
                <DurationRow label="Extra safety margin" note="Optional buffer added before the wait after reset. Default: 0." value={config.resumeSafetyMarginMs ?? 0} onSave={v => void patch({ resumeSafetyMarginMs: v })} />
                <DurationRow label="Local recovery window" note="Local time after the wake, not a provider deadline." value={config.unattendedRecoveryWindowMs ?? 6 * 3_600_000} onSave={v => void patch({ unattendedRecoveryWindowMs: v })} />
                <NumberRow label="Retries per interruption" note="Bounds repeated recovery after another quota hit." value={retry.maxRetriesPerInterruption ?? 3} min={1} max={50} onSave={v => void patch({ retry: { ...retry, maxRetriesPerInterruption: v } })} />
                <NumberRow label="Usage windows per session" note="Stops after this many quota windows." value={retry.maxUsageWindows ?? 5} min={1} max={50} onSave={v => void patch({ retry: { ...retry, maxUsageWindows: v } })} />
                <NumberRow label="Maximum active sessions" note="Applies to launches and recovery." value={config.concurrency?.maxActiveSessions ?? 5} min={1} max={50} onSave={v => void patch({ concurrency: { maxActiveSessions: v } })} />
              </div>
              <div class="setting-divider" />
              <SettingRow title="Recover when no reset time is given" note="Use bounded, clearly labeled estimated checks. Never shown as a provider-confirmed reset." control={
                <Switch checked={retry.autoResumeWithoutReset !== false} onChange={v => void patch({ retry: { ...retry, autoResumeWithoutReset: v } })} />
              } />
              <div class="setting-grid">
                <DurationRow label="First estimated check" note="Then bounded exponential backoff." value={retry.noResetTimeDelayMs ?? 1_800_000} onSave={v => void patch({ retry: { ...retry, noResetTimeDelayMs: v } })} />
                <NumberRow label="Backoff multiplier" note="Between 1× and 10×." value={retry.backoffMultiplier ?? 2} min={1} max={10} step={0.5} onSave={v => void patch({ retry: { ...retry, backoffMultiplier: v } })} />
                <DurationRow label="Maximum backoff" note="Upper bound for estimated checks." value={retry.maxBackoffMs ?? 28_800_000} onSave={v => void patch({ retry: { ...retry, maxBackoffMs: v } })} />
              </div>
              <div class="setting-divider" />
              <SettingRow title="Reopen the agent window after reset" note="Restore the same conversation in a terminal instead of a hidden background run." control={
                <Switch checked={resume.reopenTui === true} onChange={v => void patch({ resume: { ...resume, reopenTui: v } })} />
              } />
              <SettingRow title="Allow idle window handoff" note="Opt-in. After quota evidence and a quiet period, the blocked window may be closed and the same conversation reopened. Never runs while output or an approval is active." control={
                <Switch checked={resume.handoffOpenTui === true} onChange={v => void patch({ resume: { ...resume, handoffOpenTui: v, ...(v ? { reopenTui: true } : {}) } }, v ? "Idle handoff is on." : "Idle handoff is off.")} />
              } />
              <div class="setting-grid">
                <DurationRow label="Required quiet period" note="No agent output for this long before handoff can act. Minimum 5 seconds." value={resume.handoffIdleMs ?? 60_000} onSave={v => void patch({ resume: { ...resume, handoffIdleMs: Math.max(5_000, v) } })} minMs={5_000} />
                <label class="field"><span>Logging level</span>
                  <select value={config.logging?.level ?? "info"} onChange={e => void patch({ logging: { ...config.logging, level: (e.target as HTMLSelectElement).value } })}>
                    <option value="debug">Debug</option><option value="info">Info</option><option value="warn">Warn</option><option value="error">Error</option>
                  </select>
                </label>
              </div>
              <div class="setting-divider" />
              <SettingRow title="Manual only" note="Never resume automatically, even when automatic recovery is on." control={
                <Switch checked={config.manualOnly === true} onChange={v => void patch({ manualOnly: v })} />
              } />
              <SettingRow title="Dry run" note="Build and log the recovery plan without starting a continuation." control={
                <Switch checked={config.dryRun === true} onChange={v => void patch({ dryRun: v })} />
              } />
              <div class="setting-grid">
                <DurationRow label="Standard local time limit" note="Per-session limit (default 72h). Never extended by itself." value={config.maxUnattendedMs ?? 72 * 3_600_000} onSave={v => void patch({ maxUnattendedMs: v })} />
              </div>
              <SettingRow title="Longer running supervision" note="Explicit opt-in for a local limit above 72h. Same retries, quotas, and approval rules apply." control={
                <Switch checked={(config.unattendedExtendedMaxMs ?? 0) > 0} onChange={v => void toggleLongRunning(v)} />
              } />
              {(config.unattendedExtendedMaxMs ?? 0) > 0 && (
                <div class="setting-grid">
                  <DurationRow label="Longer limit" note="Maximum 30 days; never extended by itself." value={config.unattendedExtendedMaxMs ?? 7 * 24 * 3_600_000} onSave={v => void patch({ unattendedExtendedMaxMs: v })} minMs={60_000} />
                </div>
              )}
            </div>
          </details>

          <SettingsSection id="system" title="System" note="Check agents, recent actions, and support details.">
            <div class="system-links">
              <button class="btn" onClick={() => props.nav("providers")}>Providers</button>
              <button class="btn" onClick={() => props.nav("activity")}>Activity</button>
              <button class="btn" onClick={() => props.nav("diagnostics")}>Diagnostics</button>
            </div>
            <dl class="facts">
              <dt>Version</dt><dd>{health?.version ?? "unknown"}</dd>
              <dt>Profile</dt><dd>{health?.profile === "isolated" ? "Isolated test profile" : "Default profile"}</dd>
              <dt>Config file</dt><dd class="mono">{path || "—"}</dd>
              <dt>State database</dt><dd class="mono">{health?.statePath ?? "—"}</dd>
            </dl>
            <div class="about-actions">
              <a class="btn" href="https://github.com/7id0o/limitless-resume" target="_blank" rel="noreferrer">Repository</a>
              <a class="btn" href="https://github.com/7id0o/limitless-resume/blob/main/docs/FAQ.md" target="_blank" rel="noreferrer">FAQ</a>
              <a class="btn" href="https://github.com/7id0o/limitless-resume/blob/main/docs/TROUBLESHOOTING.md" target="_blank" rel="noreferrer">Troubleshooting</a>
            </div>
          </SettingsSection>
        </div>
      </div>
    </div>
  );
}

function SettingsSection(props: { id: string; title: string; note: string; children: ComponentChildren }) {
  return (
    <section class="settings-section" id={props.id} data-reveal tabIndex={-1}>
      <div class="settings-head">
        <div><h2>{props.title}</h2><p>{props.note}</p></div>
      </div>
      <div class="card settings-card">{props.children}</div>
    </section>
  );
}

function SettingRow(props: { title: string; note: string; control: ComponentChildren }) {
  return <div class="setting-row"><div><b>{props.title}</b><p>{props.note}</p></div><div class="setting-control">{props.control}</div></div>;
}

function ContinuationField(props: { value: string; onSave: (value: string) => void }) {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  const clean = draft.trim();
  const dirty = clean !== props.value.trim();
  const effective = clean || "Continue";
  return (
    <div class="continuation-field">
      <label class="field"><span>Default message after reset</span>
        <textarea rows={2} maxLength={2000} value={draft} placeholder="Continue"
          onInput={e => setDraft((e.target as HTMLTextAreaElement).value)} />
        <small class="hint">Used by every window unless you set its own message. Limitless types it into the open agent window after the quota resets. Leave empty to use “Continue”.</small>
      </label>
      <div class="continuation-preview">
        <span>Will send</span>
        <code>{effective}</code>
        {dirty
          ? <button class="btn sm primary" onClick={() => props.onSave(clean)}>Save message</button>
          : <span class="saved-note">Saved</span>}
      </div>
    </div>
  );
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

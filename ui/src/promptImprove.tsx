import { useEffect, useState } from "preact/hooks";
import { api, type EnhancedPrompt } from "./api";
import { copyText, errorText, useUI } from "./shared";

interface StoredBrief {
  prompt: string;
  kindLabel: string;
  at: number;
}

const RECENT_MAX = 5;

function recentKey(workspace: string): string {
  return `limitless.briefs.v1:${workspace}`;
}

function loadRecent(workspace: string): StoredBrief[] {
  try {
    const raw = localStorage.getItem(recentKey(workspace));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((b): b is StoredBrief => Boolean(b) && typeof b.prompt === "string" && typeof b.kindLabel === "string" && typeof b.at === "number")
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function saveRecent(workspace: string, list: StoredBrief[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(recentKey(workspace));
    else localStorage.setItem(recentKey(workspace), JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    /* storage can be off: the button still works, only the history is lost */
  }
}

function snippet(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

/**
 * Prompt enhancer control. It sends the draft and the project folder to the
 * local daemon, which reads the folder and returns a work brief for review.
 * Nothing reaches an agent until the user presses "Use this brief".
 */
export function ImprovePrompt(props: {
  draft: string;
  workspace: string;
  mode?: "task" | "continuation";
  sessionId?: string;
  label?: string;
  onUse: (text: string) => void;
}) {
  const ui = useUI();
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<EnhancedPrompt | null>(null);
  // The text that was replaced, so "Use this brief" is never a one-way door.
  const [replaced, setReplaced] = useState<string | null>(null);
  const [short, setShort] = useState(false);
  // Reading the chat is opt-in: it reads the session log on this machine only.
  const [readChat, setReadChat] = useState(false);
  const [recent, setRecent] = useState<StoredBrief[]>(() => loadRecent(props.workspace));

  // The history belongs to one folder: a new folder shows its own briefs.
  useEffect(() => { setRecent(loadRecent(props.workspace)); }, [props.workspace]);

  const canReadChat = Boolean(props.sessionId);

  const apply = (text: string, message: string) => {
    setReplaced(props.draft);
    props.onUse(text);
    setPanel(null);
    ui.notify("ok", message);
  };

  const remember = (text: string, kindLabel: string) => {
    const next = [{ prompt: text, kindLabel, at: Date.now() }, ...recent.filter(b => b.prompt !== text)].slice(0, RECENT_MAX);
    setRecent(next);
    saveRecent(props.workspace, next);
  };

  const run = async () => {
    if (!props.draft.trim()) { ui.notify("err", "Write a few words first, then improve them."); return; }
    if (!props.workspace.trim()) { ui.notify("err", "Choose a project folder first: it is the context."); return; }
    setBusy(true);
    try {
      const mode = props.mode === "continuation" ? "continuation" : short ? "short" : "task";
      const r = await api.enhancePrompt({
        draft: props.draft,
        workspace: props.workspace,
        mode,
        sessionId: props.sessionId,
        readChat: canReadChat && readChat,
      });
      setPanel(r);
    } catch (e) {
      ui.notify("err", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const use = () => {
    if (!panel) return;
    remember(panel.prompt, panel.kindLabel);
    apply(panel.prompt, "Brief inserted. Edit it before you start the session.");
  };

  const useRecent = (brief: StoredBrief) => {
    apply(brief.prompt, "Earlier brief inserted. Edit it before you start the session.");
  };

  const undo = () => {
    if (replaced === null) return;
    props.onUse(replaced);
    setReplaced(null);
    ui.notify("ok", "Your text is back.");
  };

  return (
    <div class="improve">
      <div class="improve-bar">
        <button
          class="btn sm"
          disabled={busy || !props.draft.trim()}
          onClick={() => void run()}
          title="Keeps your words and adds real project facts, a start rule, a done check and the limits. No model is called."
        >
          {busy ? "Reading the folder…" : props.label ?? "Improve prompt"}
        </button>
        {props.mode !== "continuation" && (
          <label class="improve-toggle" title="A compact brief for a small box.">
            <input type="checkbox" checked={short} onChange={e => setShort((e.target as HTMLInputElement).checked)} /> Short
          </label>
        )}
        {canReadChat && (
          <label class="improve-toggle" title="Reads the last lines of this session log on this machine, only when you press the button.">
            <input type="checkbox" checked={readChat} onChange={e => setReadChat((e.target as HTMLInputElement).checked)} /> Read this chat
          </label>
        )}
        <small class="hint">Reads your folder. No model call, no quota, no upload.</small>
        {replaced !== null && (
          <small class="improve-undo">Brief inserted. <button class="link-btn" onClick={undo}>Undo</button></small>
        )}
      </div>

      {panel && (
        <div class="improve-panel">
          <div class="improve-head">
            <div>
              <b>{panel.kindLabel} brief</b>
              <small>{panel.context.exists ? `${panel.context.fileCount} files read from ${panel.context.workspace}` : `Folder not found: ${panel.context.workspace}`}</small>
            </div>
            <button class="link-btn" onClick={() => setPanel(null)}>Close</button>
          </div>

          {panel.transcript.read && (
            <ul class="improve-facts">
              {panel.transcript.lines.slice(-3).map((line, i) => <li key={`chat-${i}`}>Chat: {line}</li>)}
              {panel.transcript.notices.slice(-1).map((line, i) => <li key={`notice-${i}`}>{line}</li>)}
            </ul>
          )}

          {panel.context.facts.length > 0 && (
            <ul class="improve-facts">
              {panel.context.facts.filter(f => !/^Chat(:| mentions:)/.test(f)).map((fact, i) => <li key={i}>{fact.replace(/`/g, "")}</li>)}
            </ul>
          )}

          {panel.rules.length > 0 && (
            <details class="improve-rules">
              <summary>Rules from {panel.rules.map(r => r.file).join(", ")}</summary>
              <ul class="improve-facts">
                {panel.rules.flatMap(rule => rule.lines.map((line, i) => <li key={`${rule.file}-${i}`}>{line}</li>))}
              </ul>
            </details>
          )}

          {panel.findings.length > 0 && (
            <ul class="improve-findings">
              {panel.findings.map((finding, i) => (
                <li key={i} class={finding.level === "warn" ? "warn" : "info"}>{finding.text}</li>
              ))}
            </ul>
          )}

          <pre class="improve-preview" aria-label="Improved prompt preview">{panel.prompt}</pre>

          <div class="improve-actions">
            <button class="btn sm primary" onClick={use}>Use this brief</button>
            <button class="btn sm" onClick={() => void copyText(panel.prompt).then(() => ui.notify("ok", "Brief copied.")).catch(e => ui.notify("err", errorText(e)))}>Copy</button>
            <button class="btn sm" onClick={() => setPanel(null)}>Keep mine</button>
          </div>
        </div>
      )}

      {!panel && recent.length > 0 && (
        <details class="improve-recent">
          <summary>Earlier briefs for this project ({recent.length})</summary>
          <ul class="improve-recent-list">
            {recent.map(brief => (
              <li key={brief.at}>
                <div>
                  <b>{brief.kindLabel}</b> <small>{new Date(brief.at).toLocaleString()}</small>
                  <span class="improve-recent-text">{snippet(brief.prompt.split("\n").slice(0, 8).join(" "))}</span>
                </div>
                <button class="btn sm" onClick={() => useRecent(brief)}>Use</button>
              </li>
            ))}
          </ul>
          <button class="link-btn" onClick={() => { setRecent([]); saveRecent(props.workspace, []); }}>Clear history</button>
        </details>
      )}
    </div>
  );
}

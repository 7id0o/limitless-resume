import { useState } from "preact/hooks";
import { api, type EnhancedPrompt } from "./api";
import { copyText, errorText, useUI } from "./shared";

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

  const run = async () => {
    if (!props.draft.trim()) { ui.notify("err", "Write a few words first, then improve them."); return; }
    if (!props.workspace.trim()) { ui.notify("err", "Choose a project folder first: it is the context."); return; }
    setBusy(true);
    try {
      const r = await api.enhancePrompt({ draft: props.draft, workspace: props.workspace, mode: props.mode ?? "task", sessionId: props.sessionId });
      setPanel(r);
    } catch (e) {
      ui.notify("err", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const use = () => {
    if (!panel) return;
    setReplaced(props.draft);
    props.onUse(panel.prompt);
    setPanel(null);
    ui.notify("ok", "Brief inserted. Edit it before you start the session.");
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
        <small class="hint">Reads your folder. No model call, no quota, no upload.</small>
        {replaced !== null && (
          <small class="improve-undo">Brief inserted. <button class="link-btn" onClick={undo}>Undo</button></small>
        )}
      </div>

      {panel && (
        <div class="improve-panel">
          <div class="improve-head">
            <div>
              <b>{props.mode === "continuation" ? "Message brief" : "Work brief"} · {panel.kindLabel}</b>
              <small>{panel.context.exists ? `${panel.context.fileCount} files read from ${panel.context.workspace}` : `Folder not found: ${panel.context.workspace}`}</small>
            </div>
            <button class="link-btn" onClick={() => setPanel(null)}>Close</button>
          </div>

          {panel.context.facts.length > 0 && (
            <ul class="improve-facts">
              {panel.context.facts.map((fact, i) => <li key={i}>{fact.replace(/`/g, "")}</li>)}
            </ul>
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
    </div>
  );
}

import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter, listAdapters } from "../../src/providers/registry.ts";
import { FreebuffAdapter, splitExplicitFreebuffContinue } from "../../src/providers/freebuff.ts";
import { capabilityMatrixFor, CAPABILITY_KEYS } from "../../src/providers/capabilities.ts";
import { extractStructured } from "../../src/providers/structured.ts";
import { rulesFor } from "../../src/detect/rules.ts";

describe("provider registry / capability matrix", () => {
  it("registers all seven primary adapters and each has a matrix entry", () => {
    expect(listAdapters().map(a => a.id).sort()).toEqual(["claude", "codex", "copilot", "cursor", "freebuff", "gemini", "opencode"]);
    for (const a of listAdapters()) {
      const m = capabilityMatrixFor(a.id);
      expect(m, `matrix for ${a.id}`).toBeDefined();
      for (const k of CAPABILITY_KEYS) expect(m!.capabilities[k], `${a.id}.${k}`).toBeTruthy();
    }
  });

  it("does not flatten verified / limited / not-verified providers into one badge", () => {
    expect(capabilityMatrixFor("codex")!.capabilities.exactSessionResume).toBe("SUPPORTED");
    expect(capabilityMatrixFor("codex")!.capabilities.autoResumeWhileTuiOpen).toBe("LIMITED");
    expect(capabilityMatrixFor("gemini")!.capabilities.exactSessionResume).toBe("LIMITED");
    expect(capabilityMatrixFor("gemini")!.capabilities.exactSessionId).toBe("SUPPORTED");
    expect(capabilityMatrixFor("opencode")!.capabilities.exactSessionResume).toBe("LIMITED");
    // Documented but uninstalled here: never advertised as verified.
    expect(capabilityMatrixFor("cursor")!.capabilities.exactSessionResume).toBe("NOT VERIFIED");
    expect(capabilityMatrixFor("copilot")!.capabilities.exactSessionResume).toBe("NOT VERIFIED");
    expect(capabilityMatrixFor("freebuff")!.capabilities.headlessLaunch).toBe("UNAVAILABLE");
    expect(capabilityMatrixFor("freebuff")!.capabilities.autoResumeWhileTuiOpen).toBe("LIMITED");
  });

  it("reports provider-specific limitations with the matrix", () => {
    expect(capabilityMatrixFor("gemini")!.limitations.join(" ")).toMatch(/index/i);
    expect(capabilityMatrixFor("opencode")!.limitations.join(" ")).toMatch(/TUI|session id/i);
    expect(capabilityMatrixFor("cursor")!.limitations.join(" ")).toMatch(/not installed/i);
  });
});

describe("OpenCode adapter", () => {
  it("launches headless with exact JSON events and forwards user args", () => {
    const a = getAdapter("opencode");
    const spec = a.launch({ workspace: "C:/work", prompt: "fix it", mode: "non-interactive", adapterArgs: ["--model", "anthropic/claude-sonnet-5-5"] });
    expect(spec.argv).toEqual(["opencode", "run", "--format", "json", "--model", "anthropic/claude-sonnet-5-5", "fix it"]);
    expect(spec.streamFormat).toBe("jsonl");
    expect(spec.usePty).toBe(false);
  });

  it("resumes the exact session id, never --continue/latest", () => {
    const a = getAdapter("opencode");
    const spec = a.resumeExec({ sessionRef: "ses_abc123", continuation: "continue", workspace: "C:/work" });
    expect(spec.argv).toEqual(["opencode", "run", "--format", "json", "--session", "ses_abc123", "continue"]);
    expect(spec.argv).not.toContain("--continue");
  });

  it("captures the sessionID from every JSONL event envelope", () => {
    const ext = extractStructured("opencode", JSON.stringify({
      type: "step_start", timestamp: 1, sessionID: "ses_494719016ffe", part: { type: "step-start" },
    }));
    expect(ext.sessionRefs).toEqual(["ses_494719016ffe"]);
    expect(ext.candidates[0]?.kind).toBe("INFO");
  });

  it("classifies structured provider errors without treating step_finish as completion", () => {
    const quota = extractStructured("opencode", JSON.stringify({
      type: "error", sessionID: "ses_x", error: { name: "ApiError", data: { message: "429 usage limit reached" } },
    }));
    expect(quota.candidates[0]?.kind).toBe("QUOTA_EXHAUSTED");

    const step = extractStructured("opencode", JSON.stringify({ type: "step_finish", sessionID: "ses_x", part: {} }));
    expect(step.candidates[0]?.kind).not.toBe("COMPLETED");
  });

  it("uses shared textual quota rules for plain output", () => {
    const rule = rulesFor("opencode").find(r => r.kind === "QUOTA_EXHAUSTED" && r.pattern.test("You've hit your usage limit"));
    expect(rule).toBeDefined();
  });
});

describe("Cursor CLI adapter", () => {
  it("builds the documented print/stream-json and exact-resume argv", () => {
    const a = getAdapter("cursor");
    const launch = a.launch({ workspace: "C:/w", prompt: "review", mode: "non-interactive" });
    expect(launch.argv).toEqual(["cursor-agent", "-p", "--output-format", "stream-json", "review"]);
    const resume = a.resumeExec({ sessionRef: "chat-1", continuation: "go on", workspace: "C:/w" });
    expect(resume.argv).toEqual(["cursor-agent", "-p", "--output-format", "stream-json", "--resume", "chat-1", "go on"]);
    expect(resume.argv.join(" ")).not.toMatch(/--continue/);
  });

  it("reads Cursor's session_id and terminal result event", () => {
    const init = extractStructured("cursor", JSON.stringify({ type: "system", subtype: "init", session_id: "c6b6" }));
    expect(init.sessionRefs).toContain("c6b6");
    const done = extractStructured("cursor", JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "c6b6" }));
    expect(done.candidates[0]?.kind).toBe("COMPLETED");
  });
});

describe("Gemini CLI adapter", () => {
  it("precreates the exact provider session id and injects it at launch", async () => {
    const a = getAdapter("gemini");
    const ref = await a.prepareSessionRef!({ workspace: "C:/w", sessionId: "local-1" });
    expect(ref).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const spec = a.launch({ workspace: "C:/w", mode: "interactive", sessionRef: ref });
    expect(spec.argv).toEqual(["gemini", "--session-id", ref]);
  });
});

describe("Freebuff adapter", () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "freebuff-chats-"));
    const adapter = new FreebuffAdapter({ configRoot: root });
    const workspace = join(root, "work", "proj");
    const chats = join(root, "projects", "proj", "chats");
    mkdirSync(chats, { recursive: true });
    return { root, adapter, workspace, chats };
  }

  it("launches the TUI only and forwards user args", () => {
    const { adapter, workspace } = fixture();
    const spec = adapter.launch({ workspace, mode: "interactive", adapterArgs: ["--trust-agents"] });
    expect(spec.argv).toEqual(["freebuff", "--trust-agents"]);
    expect(spec.usePty).toBe(true);
    expect(adapter.capabilities.nonInteractive).toBe(false);
    expect(adapter.capabilities.continuesOnNextMessage).toBe(true);
    expect(() => adapter.launch({ workspace, mode: "non-interactive", prompt: "x" })).toThrow(/no headless mode/i);
    expect(() => adapter.resumeExec({ sessionRef: "x", continuation: "y", workspace })).toThrow(/no non-interactive resume/i);
  });

  it("reopens only a chat id whose directory really exists", () => {
    const { adapter, workspace, chats } = fixture();
    mkdirSync(join(chats, "2026-12-25T10-00-00.000Z"));
    const spec = adapter.launch({ workspace, mode: "interactive", sessionRef: "2026-12-25T10-00-00.000Z" });
    expect(spec.argv).toEqual(["freebuff", "--continue", "2026-12-25T10-00-00.000Z"]);
    expect(adapter.hasChat(workspace, "2026-12-25T10-00-00.000Z")).toBe(true);
    expect(() => adapter.launch({ workspace, mode: "interactive", sessionRef: "2026-01-01T00-00-00.000Z" })).toThrow(/most recent chat/i);
  });

  it("binds a launch to exactly one new chat directory and never guesses", () => {
    const { adapter, workspace, chats } = fixture();
    mkdirSync(join(chats, "2026-12-24T10-00-00.000Z"));
    adapter.launch({ workspace, mode: "interactive" });
    expect(adapter.discoverSessionRef(workspace)).toBeUndefined();
    mkdirSync(join(chats, "2026-12-25T10-00-00.000Z"));
    expect(adapter.discoverSessionRef(workspace)).toBe("2026-12-25T10-00-00.000Z");
    mkdirSync(join(chats, "2026-12-25T11-00-00.000Z"));
    expect(adapter.discoverSessionRef(workspace)).toBeUndefined();
  });

  it("parses an explicit --continue id out of forwarded args", () => {
    expect(splitExplicitFreebuffContinue(["--continue", "chat-1", "--cwd", "x"])).toEqual({ adapterArgs: ["--cwd", "x"], sessionRef: "chat-1", receivedContinue: true });
    expect(splitExplicitFreebuffContinue(["--continue=chat-2"])).toEqual({ adapterArgs: [], sessionRef: "chat-2", receivedContinue: true });
    expect(splitExplicitFreebuffContinue(["--continue"])).toEqual({ adapterArgs: [], sessionRef: undefined, receivedContinue: true });
  });

  it("classifies the free session boundary as a quota event", () => {
    const rule = rulesFor("freebuff").find(r => r.kind === "QUOTA_EXHAUSTED" && r.pattern.test("Your free session ended, so the agent stopped here. Send a message to start a new session and continue."));
    expect(rule).toBeDefined();
    expect(rule!.confidence).toBeGreaterThanOrEqual(0.9);
  });
});

describe("GitHub Copilot CLI adapter", () => {
  it("supplies a UUID and resumes by exact --resume=<id>", () => {
    const a = getAdapter("copilot");
    const id = a.newSessionId!();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const launch = a.launch({ workspace: "C:/w", prompt: "fix", mode: "non-interactive", sessionRef: id });
    expect(launch.argv).toEqual(["copilot", "-p", "fix", "--session-id", id]);
    const resume = a.resumeExec({ sessionRef: id, continuation: "continue", workspace: "C:/w" });
    expect(resume.argv).toContain(`--resume=${id}`);
    expect(resume.argv).not.toContain("--continue");
  });
});

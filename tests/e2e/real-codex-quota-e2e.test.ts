import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { Store } from "../../src/persist/store.ts";
import type { SessionRecord } from "../../src/core/types.ts";
import { isPtyAvailable } from "../../src/supervisor/process.ts";
import { ensureDistBuilt, testConfig, killFixtureProcs, rmRfRetry } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

// Real-binary E2E: drives the actual installed Codex TUI against a LOCAL fake
// OpenAI-compatible endpoint (no traffic ever reaches api.openai.com). It
// proves the documented quota flow: 429 -> park WAITING_FOR_RESET -> durable
// wake -> interactive TUI reopened on the same thread -> continuation streams.
// The replayed transcript contains the already-satisfied 429; the supervisor
// must NOT re-park or refuse the live TUI (RUNNING -> WAITING_FOR_RESET exactly
// once, exactly one interactive delivery, zero refusals).

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const FAKE_SERVER = fileURLToPath(new URL("../fixtures/fake-openai-quota.cjs", import.meta.url));
const CODEX_EXE = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "OpenAI", "Codex", "bin", "codex.exe");
const RESUMED = "LIMITLESS_E2E_RESUMED";
const PROMPT = "hello from the real codex e2e probe";
const SKIP =
  process.env.LIMITLESS_SKIP_REAL_CODEX_E2E === "1" ||
  process.platform !== "win32" ||
  !existsSync(CODEX_EXE) ||
  !isPtyAvailable();
const KEEP_ROOT = process.env.LIMITLESS_E2E_KEEP_ROOT === "1";

interface PtyExit { exitCode: number | null; signal: number | null }
interface PtyProc {
  pid: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: PtyExit) => void): void;
  write(data: string): void;
  kill(): void;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function stripAnsi(s: string): string {
  return s
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

describe.skipIf(SKIP)("real Codex quota park -> interactive reopen (fake OpenAI endpoint)", () => {
  let root = "";
  let ws = "";
  let cfgPath = "";
  let statePath = "";
  let serverLog = "";
  let server: ChildProcess | undefined;

  beforeAll(async () => {
    await acquireConsoleLease("real-codex-quota-e2e");
    await ensureDistBuilt();
    root = mkdtempSync(join(tmpdir(), "limitless-real-codex-"));
    ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    statePath = join(root, "state.db");
    serverLog = join(root, "fake-openai.log");

    const port = await getFreePort();
    server = spawn(process.execPath, [FAKE_SERVER], {
      env: {
        ...process.env,
        FAKE_OPENAI_PORT: String(port),
        FAKE_OPENAI_LOG: serverLog,
        // The fake server rounds the reset to the next whole minute, so the
        // wake can fire 35-95s after the 429 with the default 35s. Give the
        // test a wide, deterministic window to observe the park and close the
        // first TUI before the wake: reset lands 90-150s after the first call.
        FAKE_OPENAI_RESET_IN_MS: "90000",
        FAKE_OPENAI_MARKER: RESUMED,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (existsSync(serverLog) && readFileSync(serverLog, "utf8").includes("listening on")) break;
      await sleep(100);
    }
    if (!existsSync(serverLog) || !readFileSync(serverLog, "utf8").includes("listening on")) {
      throw new Error(`fake OpenAI endpoint did not start. log=${existsSync(serverLog) ? readFileSync(serverLog, "utf8") : "(missing)"}`);
    }

    const codexHome = join(root, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), [
      `model = "gpt-5"`,
      `model_provider = "mock"`,
      `approval_policy = "never"`,
      `sandbox_mode = "danger-full-access"`,
      ``,
      `[model_providers.mock]`,
      `name = "Mock"`,
      `base_url = "http://127.0.0.1:${port}/v1"`,
      `env_key = "MOCK_API_KEY"`,
      `wire_api = "responses"`,
      ``,
      `[projects.'${ws}']`,
      `trust_level = "trusted"`,
      ``,
      `[tui]`,
      `screen_reader_detection_done = true`,
      ``,
      `[tui.model_availability_nux]`,
      `"gpt-6.1-sol" = 4`,
      ``,
    ].join("\n"), "utf8");

    const cfg = testConfig(root, "codex", CODEX_EXE);
    cfg.postResetExtraDelayMs = 0;
    cfg.notifications.terminal = false;
    cfg.logging.level = "info";
    cfg.resume.reopenTui = true;
    cfgPath = join(root, "config.json");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  }, 180_000);

  afterAll(async () => {
    const mark = (step: string) => console.warn(`[e2e-cleanup] ${step} at ${new Date().toISOString()}`);
    mark("start");
    try {
      try { server?.kill(); } catch {}
      await sleep(300);
      try { killFixtureProcs(root); } catch {}
      mark("fixture processes killed");
      // Codex spawns a managed app-server daemon that outlives the TUI and keeps
      // files (and their locks) inside CODEX_HOME; without this the temp
      // directory cannot be removed.
      try { killProcsMentioning(root); } catch {}
      mark("processes mentioning root killed");
      if (KEEP_ROOT) {
        console.warn(`[e2e-cleanup] LIMITLESS_E2E_KEEP_ROOT=1; keeping ${root}`);
        mark("done");
        return;
      }
      await sleep(500);
      try {
        await rmRfRetry(root);
        mark("root removed");
      } catch (err) {
        // Cleanup is best-effort: a locked leftover must not fail the run.
        console.warn(`warning: could not remove ${root}: ${(err as Error).message}`);
      }
      mark("done");
    } finally {
      // Release only after every PTY/process handle from this file is gone.
      releaseConsoleLease();
    }
  }, 240_000);

  it("parks on quota, wakes, reopens the real TUI, resumes, and shuts down cleanly", async () => {
    expect(existsSync(CODEX_EXE), `missing real codex binary at ${CODEX_EXE}`).toBe(true);
    // Bound every wait by the test timer so a stuck phase fails through fail()
    // (which dumps pty-output.log) instead of dying as a bare vitest timeout.
    const testStartMs = Date.now();
    const testDeadlineMs = testStartMs + 330_000;
    const codexHome = join(root, "codex-home");

    const require_ = createRequire(import.meta.url);
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
      "--auto-resume",
      "--reopen-tui",
      "codex",
      "--", "--yolo",
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: ws,
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        MOCK_API_KEY: "sk-mock",
        NODE_SQLITE_WARN: "0",
        RUST_LOG: "error",
      },
    });

    let output = "";
    let exited = false;
    let exitInfo: PtyExit | undefined;
    child.onData(data => { output = (output + data).slice(-120_000); });
    child.onExit(info => { exited = true; exitInfo = info; });

    const clean = () => stripAnsi(output);
    const tail = (n = 4000) => clean().slice(-n);
    const logText = () => {
      try { return existsSync(serverLog) ? readFileSync(serverLog, "utf8") : ""; } catch { return ""; }
    };
    const modelCalls = () => logText().split("\n").filter(l => l.includes("modelCall=true")).length;
    const diagPath = join(root, "diagnostics.log");
    const diag = (msg: string): void => {
      try { appendFileSync(diagPath, `${new Date().toISOString()} ${msg}\n`); } catch {}
    };
    const readDiag = (): string => {
      try { return readFileSync(diagPath, "utf8"); } catch { return ""; }
    };
    const fail = (msg: string): never => {
      try { writeFileSync(join(root, "pty-output.log"), clean(), "utf8"); } catch {}
      try { writeFileSync(join(root, "pty-output-raw.log"), output, "utf8"); } catch {}
      throw new Error(`${msg}\n--- diagnostics ---\n${readDiag()}\n--- output tail ---\n${tail(6000)}\n--- fake endpoint log ---\n${logText().split("\n").slice(-25).join("\n")}`);
    };

    const readSession = (): SessionRecord | undefined => {
      if (!existsSync(statePath)) return undefined;
      const store = new Store(statePath, { readOnly: true });
      try { return store.findSessions()[0]; } finally { store.close(); }
    };
    const auditActionsSince = (sinceMs: number): string[] => {
      if (!existsSync(statePath)) return [];
      const store = new Store(statePath, { readOnly: true });
      try {
        return store.tailAudit(500).filter(a => a.atMs >= sinceMs).map(a => a.action);
      } finally { store.close(); }
    };

    try {
      // The real TUI draws the composer hint *before* its startup handshake
      // finishes; while "Waiting for startup"/"Resuming session" is shown,
      // Enter is consumed by the startup screen instead of submitting the
      // composer. Never send ESC here: that overlay advertises "esc cancel"
      // and aborting startup wedges the TUI on the launcher screen. Wait for
      // the hint to be redrawn after the last startup marker instead.
      const ready = (): boolean => {
        const t = tail(6000);
        const iBusy = Math.max(
          t.lastIndexOf("Waiting for startup"),
          t.lastIndexOf("Resuming session"),
          t.lastIndexOf("Starting session"),
        );
        const iComposer = Math.max(t.lastIndexOf("Ask Codex to do anything"), t.lastIndexOf("? for shortcuts"));
        return iComposer >= 0 && iComposer > iBusy;
      };
      const waitReady = async (deadlineMs: number): Promise<boolean> => {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline && !exited) {
          if (ready()) {
            // Require the idle composer to stay on screen (not mid-redraw).
            await sleep(300);
            if (ready()) return true;
          }
          await sleep(200);
        }
        return ready();
      };
      const compactPrompt = PROMPT.replace(/\s+/g, "");
      // The composer renders as "› <text>" on one line. Cooked-mode console
      // echo lands *after* the footer instead, so scanning the whole tail for
      // the prompt falsely reports success while the composer is still empty.
      const composerText = (): string | undefined => {
        const lines = clean().slice(-8000).split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const m = /^\s*[›❯]\s?(.*)$/.exec(lines[i] ?? "");
          if (m) return m[1] ?? "";
        }
        return undefined;
      };
      const composerHasPrompt = (): boolean =>
        (composerText() ?? "").replace(/\s+/g, "").includes(compactPrompt);
      const composerIsEmpty = (): boolean => {
        const text = (composerText() ?? "").trim();
        return text === "" || /^Ask Codex to do anything$/i.test(text);
      };
      const clearComposer = async (): Promise<void> => {
        if (composerIsEmpty()) return;
        child.write("\u007f".repeat(Math.min(120, (composerText() ?? "").length + 8)));
        await sleep(200);
      };

      await sleep(3000);
      const readyOk = await waitReady(90_000);
      diag(`tui ready=${readyOk} after startup wait`);
      if (exited) fail(`CLI exited before the TUI became ready (code=${exitInfo?.exitCode})`);
      await sleep(500);

      // Submit with recovery: while Codex is still resuming it keeps its
      // console in cooked mode, so typed bytes are echoed *after* the footer
      // and never reach the composer. Only a prompt ON the composer line
      // proves the TUI is accepting input. Keep retrying until the deadline
      // instead of exhausting a fixed retry count.
      const waitForCall = async (waitMs: number, before: number): Promise<boolean> => {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline && modelCalls() <= before && !exited) await sleep(200);
        return modelCalls() > before;
      };
      const submitDeadlineMs = Math.min(testStartMs + 180_000, testDeadlineMs - 90_000);
      let submitted = false;
      let attempt = 0;
      while (!submitted && !exited && Date.now() < submitDeadlineMs) {
        attempt++;
        const before = modelCalls();
        const attemptReady = await waitReady(30_000);
        if (exited) break;
        // An Enter pressed during an earlier attempt can be queued and fire
        // once startup completes; do not type a second copy over that turn.
        if (modelCalls() > before) { submitted = true; break; }
        if (!composerHasPrompt()) {
          if (!composerIsEmpty()) {
            diag(`attempt ${attempt}: clearing partial composer ${JSON.stringify((composerText() ?? "").slice(0, 80))}`);
            await clearComposer();
          }
          child.write(PROMPT);
        }
        // Give the TUI a beat to paint the typed bytes. Do not gate Enter on
        // composerHasPrompt(): ratatui repositions the composer line with CSI
        // cursor moves, so the text can be live in the composer without ever
        // appearing as a plain "› ..." line. Enter on an empty composer is a
        // no-op; when the text did land it submits. The deadline loop retries.
        const echoed = () => composerHasPrompt();
        const echoDeadline = Math.min(Date.now() + 1500, submitDeadlineMs);
        while (Date.now() < echoDeadline && !exited && !echoed()) await sleep(100);
        diag(`attempt ${attempt}: ready=${attemptReady} composer=${echoed()} text=${JSON.stringify((composerText() ?? "").slice(0, 80))} modelCalls=${modelCalls()}`);
        if (modelCalls() > before) { submitted = true; break; }
        await sleep(400);
        child.write("\r\n");
        submitted = await waitForCall(12_000, before);
        diag(`attempt ${attempt}: Enter call=${submitted} modelCalls=${modelCalls()}`);
        if (!submitted) await sleep(750);
      }
      if (submitted && KEEP_ROOT) {
        try { writeFileSync(join(root, "pty-at-submit.log"), output, "utf8"); } catch {}
      }
      if (!submitted) fail("the TUI never reached the fake endpoint; the prompt was not submitted");

      // The first model call reserves the window and answers 429. Wait for the
      // supervisor to persist the park. Never resubmit while a call already
      // happened: the TUI is showing the rate-limit screen and retyped text
      // would just sit in its composer.
      let parked = readSession();
      diag(`park wait start state=${parked?.state ?? "(none)"} modelCalls=${modelCalls()}`);
      const parkUntil = Date.now() + 120_000;
      while (Date.now() < parkUntil && parked?.state !== "WAITING_FOR_RESET" && !exited) {
        await sleep(250);
        const next = readSession();
        if (next?.state !== parked?.state) diag(`state ${parked?.state ?? "(none)"} -> ${next?.state ?? "(none)"}`);
        parked = next;
      }
      if (exited) fail(`CLI exited while waiting for the quota park (code=${exitInfo?.exitCode})`);
      if (parked?.state !== "WAITING_FOR_RESET") fail(`expected WAITING_FOR_RESET, got ${parked?.state ?? "(no session)"} (modelCalls=${modelCalls()})`);

      const now = Date.now();
      expect(parked.resetAtMs, "park must record a reset instant").toBeTypeOf("number");
      expect(parked.resetAtMs!).toBeGreaterThan(now);
      expect(parked.nextWakeAtMs ?? 0).toBeGreaterThanOrEqual(parked.resetAtMs!);
      diag(`parked resetAtMs=${parked.resetAtMs} nextWakeAtMs=${parked.nextWakeAtMs} now=${now} wakeIn=${Math.round(((parked.nextWakeAtMs ?? 0) - now) / 1000)}s`);
      const parkedAtMs = now;

      // Close the first real TUI cleanly so the supervisor can re-arm and the
      // wake can reopen a fresh interactive session at reset time.
      await sleep(2500);
      diag("closing first TUI");
      child.write("\u001b");
      await sleep(500);
      child.write("/quit");
      await sleep(600);
      child.write("\r\n");
      try {
        await waitUntil(() => auditActionsSince(parkedAtMs - 2000).includes("agent-exit"), 20_000);
      } catch {
        // Modal (rate-limit / model switch) swallowed /quit: dismiss and retry.
        diag("first /quit produced no agent-exit; dismissing modal and retrying");
        child.write("\u001b");
        await sleep(400);
        child.write("\u0003");
        await sleep(400);
        child.write("/quit");
        await sleep(500);
        child.write("\r\n");
        try {
          await waitUntil(() => auditActionsSince(parkedAtMs - 2000).includes("agent-exit"), 20_000);
        } catch {
          fail("the first TUI did not exit after /quit");
        }
      }
      diag("first TUI exited; waiting for the observable wake delivery");

      // The documented wake: at reset the supervisor reopens the TUI on the
      // same thread and types/submits the continuation prompt itself. Do not
      // touch the keyboard here: a stray ESC lands in the live resumed turn
      // and aborts it (observed as turn_aborted reason "interrupted" right
      // before the fake endpoint streamed the marker), so wait passively.
      //
      // The supervisor writes `resume-delivered-interactive` only after the
      // replacement TUI is spawned and wired; fallbacks write their own audit
      // row. Waiting for that event turns a silent 240s stall into the real
      // cause (failed ConPTY attach, abandoned op, refusal, ...).
      const wakeDeadline = Math.min((parked.nextWakeAtMs ?? Date.now()) + 180_000, testDeadlineMs);
      let delivered = false;
      while (Date.now() < wakeDeadline) {
        if (exited) fail(`CLI exited before the reopened TUI resumed (code=${exitInfo?.exitCode})`);
        const actions = auditActionsSince(parkedAtMs);
        if (actions.includes("resume-delivered-interactive")) { delivered = true; break; }
        const failure = actions.find(a =>
          a === "resume-abandoned" || a === "resume-refused-live-child" ||
          a === "open-tui-handoff-failed" || a === "open-tui-handoff-fallback");
        if (failure) {
          fail(`the wake did not reopen the TUI (${failure}); audit=${actions.join(",") || "(none)"}`);
        }
        await sleep(250);
      }
      if (!delivered) {
        fail(`the supervisor never recorded an interactive delivery (audit=${auditActionsSince(parkedAtMs).join(",") || "(none)"}, session=${readSession()?.state ?? "(none)"})`);
      }
      diag("interactive delivery recorded; waiting for the resumed continuation");

      // Protocol-level evidence is authoritative: the reopened TUI must SEND a
      // SECOND model request carrying the supervisor's continuation prompt, and
      // the endpoint must answer it 200. A real TUI repaint can scroll earlier
      // screen text away (observed: the marker was served but no longer present
      // in the ConPTY buffer), so the screen marker alone is not a delivery
      // signal. Require the request/response pair first; the marker below is
      // retained as display evidence with a short grace period.
      const continuationServed = (): boolean => {
        const lines = logText().split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const m = /#(\d+) .*modelCall=true continuation=true/.exec(lines[i] ?? "");
          if (!m) continue;
          return lines.some(l => l.includes(`#${m[1]} -> 200 SSE`));
        }
        return false;
      };
      const servedDeadline = Math.min(Date.now() + 180_000, testDeadlineMs);
      while (Date.now() < servedDeadline && !continuationServed()) {
        if (exited) fail(`CLI exited before the resumed continuation request was served (code=${exitInfo?.exitCode})`);
        await sleep(250);
      }
      if (!continuationServed()) {
        fail(`the reopened TUI never sent the continuation to the endpoint (modelCalls=${modelCalls()}); audit=${auditActionsSince(parkedAtMs).join(",") || "(none)"}`);
      }
      diag(`resumed continuation request served; modelCalls=${modelCalls()}`);
      const markerGrace = Math.min(Date.now() + 15_000, testDeadlineMs);
      while (Date.now() < markerGrace && !clean().includes(RESUMED) && !exited) await sleep(250);
      if (!clean().includes(RESUMED)) {
        diag("resumed marker not present in the ConPTY scrollback; request/response evidence is authoritative");
      }

      // Regression proof for the prompt-box overwrite bug: the hand-off banner
      // must be printed BEFORE the reopened TUI paints (no child owns the
      // screen then), and once the TUI is up nothing of ours may write over it.
      const screen = clean();
      const bannerAt = screen.lastIndexOf("(supervisor re-opened the agent TUI");
      const resumedTuiAt = screen.lastIndexOf("Resuming session");
      expect(bannerAt, "the hand-off banner must be in the transcript").toBeGreaterThanOrEqual(0);
      expect(resumedTuiAt, "the reopened TUI startup screen must be in the transcript").toBeGreaterThan(bannerAt);
      const afterResumedTui = screen.slice(resumedTuiAt);
      expect(afterResumedTui, "the hand-off banner must never be printed over the live TUI").not.toContain("(supervisor re-opened the agent TUI");
      expect(afterResumedTui, "parked countdown lines must stop once the TUI owns the screen").not.toContain("waiting for quota reset —");

      // Give the replayed transcript a beat to be fully classified; the
      // already-satisfied reset must NOT re-park the session.
      await sleep(1500);
      const resumed = readSession();
      expect(resumed?.state, "the reattached TUI must leave the session RUNNING").toBe("RUNNING");
      expect(resumed?.nextWakeAtMs ?? 0, "no spurious wake should remain armed").toBe(0);

      child.write("/quit");
      await sleep(1000);
      child.write("\r\n");
      try {
        await waitUntil(() => exited, 25_000);
      } catch {
        child.write("\u001b");
        await sleep(400);
        child.write("\u0003");
        await sleep(400);
        child.write("/quit");
        await sleep(500);
        child.write("\r\n");
        await waitUntil(() => exited, 15_000);
      }
      expect(exitInfo?.exitCode, tail(6000)).toBe(0);

      // Read-only verification after the CLI closed the state DB.
      const store = new Store(statePath, { readOnly: true });
      try {
        const sessions = store.findSessions();
        expect(sessions).toHaveLength(1);
        const session = sessions[0]!;
        expect(session.state).toBe("WAITING_FOR_USER");

        const audit = store.tailAudit(500);
        const actions = audit.map(a => a.action);
        expect(actions.filter(a => a === "resume-delivered-interactive")).toHaveLength(1);
        expect(actions).not.toContain("resume-refused-live-child");
        expect(actions).not.toContain("resume-armed-after-live-child-exit");

        const parks = audit.filter(a => a.action === "state" && / -> WAITING_FOR_RESET:/.test(a.detail ?? ""));
        expect(parks, `replayed quota must not re-park the session:\n${audit.map(a => `${a.action} ${a.detail ?? ""}`).join("\n")}`).toHaveLength(1);

        expect(store.countResumeOps(session.id)).toBe(1);
      } finally {
        store.close();
      }
    } finally {
      if (!exited) {
        try { child.kill(); } catch {}
        // Wait for the ConPTY exit event before the next suite can own the
        // console lane; force-kill only if the PTY does not report exit.
        try { await waitUntil(() => exited, 10_000); } catch {}
        try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 }); } catch {}
      }
    }
  }, 360_000);
});

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cond()) await new Promise(r => setTimeout(r, 50));
  if (!cond()) throw new Error("timed out waiting for condition");
}

function killProcsMentioning(fragment: string): void {
  const script = [
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:LIMITLESS_E2E_ROOT) }",
    "| ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F }",
  ].join(" ");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    timeout: 20_000,
    env: { ...process.env, LIMITLESS_E2E_ROOT: fragment },
  });
}

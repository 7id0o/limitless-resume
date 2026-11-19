#!/usr/bin/env node
/**
 * Mock coding-agent CLI for tests (spec §16). Speaks the *shape* of the real
 * provider CLIs:
 *
 *   codex : codex exec [--json] [--skip-git-repo-check] [resume <id>] <prompt>
 *           codex exec resume <id> <prompt> --json
 *   claude: claude -p --output-format=stream-json --verbose [--resume <id>] <prompt>
 *   gemini: gemini -r <idx|latest> -p <prompt> --skip-trust
 *
 * Behavior is driven by an env var LIMITLESS_MOCK_SCENARIO:
 *   completion | quota-with-reset | quota-persistent | quota-no-reset
 *   quota-strong-no-reset
 *   auth-fail | approval-pending | crash-after-limit | lossy-continue
 *   sleep-long | version-drift | quota-twice | tui-quiet | stderr-only
 *   | stderr-auth-noise | weak-quota-exit | tui-quota | tui-quota-live
 *
 * tui-quiet is an interactive-TUI fixture: it answers --version, stays quiet
 * (no structured thread.started) and exits cleanly after a short delay.
 *
 * tui-quota is an interactive-TUI quota fixture. The first invocation paints a
 * terminal quota notice whose second line deliberately lacks a trailing
 * newline, so only the supervisor's exit-tail flush can recover the reset time;
 * it then exits cleanly. The resumed invocation answers with a short plain-text
 * banner (below CONFIRM_MIN_OUTPUT_BYTES) and exits cleanly. Every invocation
 * records <workspace>/.limitless-received-args.json.
 *
 * tui-quota-live is the same notice but with BOTH lines newline-terminated and
 * the process kept alive afterwards (the real TUI stays open too), proving the
 * supervisor classifies the quota live while the agent is still running.
 *
 * quota-twice lifecycle (release-blocker §4): fresh call → quota window 1 →
 * resume → quota window 2 → resume → completion. The session file counts
 * accepted turns ("turns"), incremented by saveSession() on every call.
 * Session identity is durably kept in <workspace>/.limitless-mock-sessions/<provider>.json
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const scenario = process.env.LIMITLESS_MOCK_SCENARIO ?? "completion";
const provider = process.env.LIMITLESS_MOCK_PROVIDER ?? "codex";
const workspace = process.env.LIMITLESS_MOCK_WORKSPACE ?? process.cwd();
const resetSeconds = Number(process.env.LIMITLESS_MOCK_RESET_SECONDS ?? 2);

const argv = process.argv.slice(2);
if (argv[0] === "app-server" && argv.includes("--listen")) {
  runAppServer();
  await new Promise(() => {});
}
// Interactive fixtures must answer the provider probe (`--version`) without
// consuming a mock turn — exactly like the real TUI. Otherwise a CLI-level
// test's probe would paint the quota notice, increment `turns`, and the real
// first invocation would already look like a resume.
if (argv.includes("--version") &&
    (scenario === "tui-quiet" || scenario === "tui-quota" || scenario === "tui-quota-live" || scenario === "tui-title")) {
  console.log("codex-cli 0.0.0-mock");
  process.exit(0);
}
const args = parse(argv);

// ---- CLI surface parsing (mirrors the real providers) ----
function parse(list) {
  const a = { mode: "fresh", json: false, prompt: "", resumeRef: null, provider: providerShim(list[0] ?? provider) };
  let rest = list[0] === "exec" || (a.provider === "opencode" && list[0] === "run") ? list.slice(1) : /[\\/](claude|gemini|codex)/.test(list[0] ?? "") ? list.slice(1) : list;
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (a.provider === "opencode" && t === "--session") { a.resumeRef = rest[i + 1] ?? "LAST"; i++; continue; }
    if (a.provider === "opencode" && t === "--format") { a.json = rest[i + 1] === "json"; i++; continue; }
    if (a.provider === "opencode" && t === "run") { continue; }
    if (t === "resume" && a.provider === "codex") { a.resumeRef = "LAST"; continue; }
    if (t === "resume") { a.resumeRef = a.resumeRef === "LAST" ? (rest[i + 1] ?? "LAST") : "LAST"; continue; }
    if (t === "--resume") { a.resumeRef = rest[i + 1] ?? "LAST"; i++; continue; }
    if (t === "-r") { a.resumeRef = rest[i + 1] ?? "LAST"; i++; continue; }
    if (t === "--json") { a.json = true; continue; }
    if (t === "-p" || t === "-rp") { continue; }
    if (t.startsWith("-") || t === "exec") { continue; }
    out.push(t);
  }
  a.prompt = out.filter(p => p !== "__positional__").join(" ");
  // codex exec resume <id> <prompt> : the id sits between resume and prompt
  if (a.provider === "codex" && (argv.includes("resume") || argv[0] === "exec" && argv[1] === "resume")) {
    const idx = argv.indexOf("resume");
    const maybeId = argv[idx + 1];
    if (maybeId && !maybeId.startsWith("-")) a.resumeRef = maybeId;
  }
  if (a.resumeRef === "LAST" && storedRef()) a.resumeRef = storedRef().ref ?? "LAST";
  return a;
}

function runAppServer() {
  const rl = createInterface({ input: process.stdin });
  const mockDir = join(workspace, ".limitless-mock-sessions");
  const threadId = randomUUID();
  const rolloutPath = join(mockDir, `rollout-${threadId}.jsonl`);
  const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (typeof msg.id !== "number") return;
    if (msg.method === "initialize") { send({ id: msg.id, result: {} }); return; }
    if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: threadId, path: rolloutPath } } });
      return;
    }
    if (msg.method === "thread/name/set") {
      mkdirSync(mockDir, { recursive: true });
      writeFileSync(rolloutPath, JSON.stringify({ type: "session_meta", id: threadId, name: msg.params?.name }) + "\n");
      send({ id: msg.id, result: {} });
      return;
    }
    send({ id: msg.id, error: { code: -32601, message: "unknown method" } });
  });
  rl.on("close", () => process.exit(0));
}

function providerShim(arg) {
  // argv[0] is the mock entrypoint; the provider is fixed by env
  return provider;
}

// ---- session persistence ----
const dir = join(workspace, ".limitless-mock-sessions");
function storedRef() {
  try { return JSON.parse(readFileSync(join(dir, `${a_id()}.json`), "utf8")); } catch { return undefined; }
}
let idFile; function a_id() { return provider; }
function ensureDir() { mkdirSync(dir, { recursive: true }); }
function saveSession() {
  ensureDir();
  const known = jread(join(dir, `${a_id()}.json`)) ?? { id: `sess_${randomUUID().slice(0, 8)}`, turns: 0, windows: 0 };
  known.ref = known.ref ?? known.id;
  known.turns++;
  writeFileSync(join(dir, `${a_id()}.json`), JSON.stringify(known, null, 2));
  return known;
}
function jread(p) { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return undefined; } }

// ---- output shapes ----
function codexStarted(ref) { return JSON.stringify({ type: "thread.started", thread_id: ref }); }
function codexCompleted() { return JSON.stringify({ type: "turn.completed", usage: { tokens: 100 } }); }
function codexActivity(text) { return JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }); }
function codexQuota() {
  return JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Usage will reset at " + hhmmFromSeconds(resetSeconds) + ".", usage_limit_reached: true, resets_at: Math.floor((Date.now() + resetSeconds * 1000) / 1000) } });
}
function codexAuth() { return JSON.stringify({ type: "error", message: "Not logged in. Please log in with `codex login`." }); }
function codexApproval() { return JSON.stringify({ type: "item.completed", item: { type: "approval_request", question: "Do you want to proceed? [y/n]" } }); }

function claudeInit(ref) { return JSON.stringify({ type: "system", subtype: "init", session_id: ref, tools: [] }); }
function claudeResult(ok, text) { return JSON.stringify({ type: "result", subtype: ok ? "success" : "error_during_execution", is_error: !ok, result: text, session_id: sessRef() ?? "" }); }
function claudeQuotaText() { return `Claude usage limit reached. Your limit will reset at ${hhmmFromSeconds(resetSeconds)}.`; }

function geminiHeader() { return "Gemini CLI — mocked"; }

function opencodeEvent(ref, type, part = {}) {
  return JSON.stringify({ type, timestamp: Date.now(), sessionID: ref, part });
}
function opencodeQuota(ref) {
  return JSON.stringify({ type: "error", timestamp: Date.now(), sessionID: ref, error: { name: "ApiError", data: { message: "usage limit reached for this account" } } });
}

let REF;
function sessRef() { if (!REF) { const s = storedRef(); REF = s?.ref; } return REF; }

function hhmmFromSeconds(sec) {
  const d = new Date(Date.now() + sec * 1000);
  const h = d.getHours(); const ap = h >= 12 ? "PM" : "AM";
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, "0")}${ap}`;
}

// ---- main behavior ----
const known = storedRef();
const resuming = Boolean(args.resumeRef);

ensureDir();
switch (scenario) {
  case "completion": {
    const s = saveSession();
    REF = s.ref;
    if (provider === "opencode") { out([opencodeEvent(s.ref, "step_start"), opencodeEvent(s.ref, "text", { text: "working" }) ]); process.exitCode = 0; break; }
    out(provider === "codex" ? [codexStarted(s.ref), codexActivity("working"), codexCompleted()] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(true, "all tasks finished")] :
        [geminiHeader(), "Task completed successfully."]);
    process.exitCode = 0; break;
  }
  case "quota-with-reset": {
    const s = saveSession();
    REF = s.ref;
    if (resuming) {
      // Continuation was accepted: emit activity then a normal completion.
      out(provider === "codex" ? [codexStarted(s.ref), codexActivity("resumed work"), codexCompleted()] :
          provider === "claude" ? [claudeInit(s.ref), claudeResult(true, "resumed and finished all tasks")] :
          [geminiHeader(), "Resumed and task completed successfully."]);
      process.exitCode = 0; break;
    }
    const line = provider === "codex" ? [codexStarted(s.ref), codexQuota()] :
      provider === "claude" ? [claudeInit(s.ref), JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: claudeQuotaText() })] :
      ["429 RESOURCE_EXHAUSTED: quota exceeded for quota metric. Try again later."];
    out(line);
    process.exitCode = 1; break;
  }
  case "quota-persistent": {
    // Always emits a limit that pushes the next reset further out.
    const s = saveSession();
    REF = s.ref;
    if (provider === "opencode") {
      writeFileSync(join(workspace, ".limitless-received-args.json"), JSON.stringify({ argv, provider, resumes: resuming }, null, 2));
      if (resuming) {
        out([opencodeEvent(s.ref, "step_start"), opencodeEvent(s.ref, "text", { text: "resumed and finished" })]);
        process.exitCode = 0;
      } else {
        out([opencodeEvent(s.ref, "step_start"), opencodeQuota(s.ref)]);
        process.exitCode = 1;
      }
      break;
    }
    const line = provider === "codex" ? [codexStarted(s.ref), codexQuota()] :
      provider === "claude" ? [claudeInit(s.ref), claudeResult(false, claudeQuotaText())] :
      ["429 RESOURCE_EXHAUSTED: quota exceeded."];
    out(line);
    process.exitCode = 1; break;
  }
  case "quota-strong-no-reset": {
    // A CONCRETE provider quota banner with no date at all. Unlike the vague
    // rate-limit fixture, this must enter the authorized conservative policy
    // (estimated check), never park merely because the timestamp is missing.
    const s = saveSession(); REF = s.ref;
    writeFileSync(join(workspace, ".limitless-received-args.json"), JSON.stringify({ argv, provider, resumes: resuming, turns: s.turns }, null, 2));
    if (resuming) {
      out(provider === "codex" ? [codexStarted(s.ref), codexActivity("resumed after conservative check"), codexCompleted()]
        : provider === "claude" ? [claudeInit(s.ref), claudeResult(true, "resumed and completed all tasks")]
        : ["Resumed and task completed successfully."]);
      process.exitCode = 0; break;
    }
    out(provider === "codex" ? [codexStarted(s.ref), JSON.stringify({
      type: "error",
      message: "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits.",
    })] : provider === "claude" ? [claudeInit(s.ref), claudeResult(false, "Claude usage limit reached. Upgrade your plan to continue.")]
      : ["You've hit your usage limit. Upgrade to Pro to continue."]);
    process.exitCode = 1; break;
  }
  case "quota-no-reset": {
    const s = saveSession(); REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), JSON.stringify({ type: "error", message: "Rate limit exceeded. Too many requests." })] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(false, "Too many requests; rate limit exceeded.")] :
        ["Rate limit exceeded."]);
    process.exitCode = 1; break;
  }
  case "auth-fail": {
    const s = saveSession(); REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), codexAuth()] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(false, "Invalid API key. Please run claude /login")] :
        ["Please sign in. Authentication required."]);
    process.exitCode = 1; break;
  }
  case "approval-pending": {
    const s = saveSession(); REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), codexApproval()] :
        provider === "claude" ? [claudeInit(s.ref), "Do you want to proceed? [y/n]"] :
        ["Do you want to approve the command?"]);
    // Reproduce only when resumed; stays waiting otherwise.
    process.exitCode = (resuming ? 0 : 124); break;
  }
  case "crash-after-limit": {
    const s = saveSession(); REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), codexQuota()] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(false, claudeQuotaText())] :
        ["Usage limit reached."]);
    process.exitCode = 137; break; // hard-kill style exit after reporting the limit
  }
  case "weak-quota-exit": {
    // Weak/ambiguous limit signal followed by a CLEAN exit: the supervisor must
    // not infer COMPLETED, and with no reset plan it must park the session for
    // manual resume instead of stranding it with no child and no wake.
    const s = saveSession(); REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), "up interrupted"] :
        provider === "claude" ? [claudeInit(s.ref), "to continue, shall I retry?"] :
        [geminiHeader(), "request failed. retry later"]);
    process.exitCode = 0; break;
  }
  case "lossy-continue": {
    const s = saveSession(); REF = s.ref;
    if (resuming) {
      // Simulates the continuation being accepted by the backend while the
      // local process emits nothing observable: no events, clean exit.
      process.exitCode = 0; break;
    }
    out(provider === "codex" ? [codexStarted(s.ref), codexQuota()] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(false, claudeQuotaText())] :
        ["Usage limit reached."]);
    process.exitCode = 1; break;
  }
  case "echo-task": {
    // Regression fixture (spec Test A): persist the EXACT argv received so the
    // test can prove the original prompt reached the right agent process.
    for (const arg of ["--git-repo-check", "--skip-git-repo-check"]) { /* no-op */ }
    writeFileSync(join(workspace, ".limitless-received-args.json"), JSON.stringify({ argv, provider, resumes: resuming }, null, 2));
    // Also echo the prompt back on the structured stream for stream-level checks.
    out([codexStarted(`echo_${Date.now()}`), JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "PROMPT=" + (args.prompt ?? "") } }), codexCompleted()]);
    process.exitCode = 0; break;
  }
  case "sleep-long": {
    // Process-control fixture (cancel/pause of a RUNNING child): starts, emits
    // structured activity, then stays alive so tests can prove real termination.
    const s = saveSession();
    REF = s.ref;
    out(provider === "codex" ? [codexStarted(s.ref), codexActivity("long-running work")] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(true, "working...")] :
        [geminiHeader(), "working..."]);
    await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 120_000));
    process.exitCode = 0; break;
  }
  case "quota-twice": {
    ensureDir();
    const s = saveSession();
    REF = s.ref;
    // Persist the EXACT argv of every invocation so the lifecycle e2e can
    // prove the second resume targeted the SAME recorded conversation id.
    writeFileSync(join(workspace, ".limitless-received-args.json"), JSON.stringify({ argv, provider, resumes: resuming }, null, 2));
    // turns: 1 = initial task (quota) · 2 = first resume (quota again)
    //        3+ = second resume → normal completion.
    if (!resuming || (s.turns ?? 0) < 3) {
      out(provider === "codex" ? [codexStarted(s.ref), codexQuota()] :
          provider === "claude" ? [claudeInit(s.ref), claudeResult(false, claudeQuotaText())] :
          ["429 RESOURCE_EXHAUSTED: quota exceeded."]);
      process.exitCode = 1; break;
    }
    out(provider === "codex" ? [codexStarted(s.ref), codexActivity("second continuation worked"), codexCompleted()] :
        provider === "claude" ? [claudeInit(s.ref), claudeResult(true, "second resume completed all tasks")] :
        [geminiHeader(), "Second resume — Task completed successfully."]);
    process.exitCode = 0; break;
  }
  case "stderr-only": {
    // stderr is NOT evidence: confirmation-shaped lines on stderr must never
    // confirm a continuation, complete a session, or supply identity.
    const s = saveSession(); REF = s.ref;
    if (resuming) {
      await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 500));
      console.error(codexStarted(s.ref));
      console.error(codexCompleted());
      process.exitCode = 0; break;
    }
    out([codexStarted(s.ref), codexQuota()]);
    process.exitCode = 1; break;
  }
  case "stderr-auth-noise": {
    // MCP/tooling auth noise on stderr must not park a healthy session.
    const s = saveSession(); REF = s.ref;
    if (resuming) {
      console.error("2026-10-18T12:42:11.705794Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired");
      await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 500));
      out([codexStarted(s.ref), codexActivity("resumed despite stderr noise"), codexCompleted()]);
      process.exitCode = 0; break;
    }
    out([codexStarted(s.ref), codexQuota()]);
    process.exitCode = 1; break;
  }
  case "tui-title": {
    process.stdout.write("\x1b]0;MOCK-TITLE-OSC0\x07");
    process.stdout.write("\x1b]1;MOCK-TITLE-OSC1\x07");
    process.stdout.write("\x1b]2;MOCK-TITLE-OSC2\x1b\\");
    process.stdout.write("\x1b]8;;https://example.com\x07MOCK-LINK-TEXT\x1b]8;;\x07\r\n");
    process.stdout.write("\x1b[32mMOCK-COLOR-TEXT\x1b[0m\r\n");
    console.log("mock codex TUI ready");
    await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 300));
    process.exitCode = 0; break;
  }
  case "tui-quiet": {
    // Interactive TUI fixture: no structured thread.started, clean short exit.
    console.log("mock codex TUI ready");
    await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 1500));
    process.exitCode = 0; break;
  }
  case "tui-quota": {
    // Interactive TUI quota fixture. First invocation: a terminal repaint where
    // the line carrying the reset time has NO trailing newline, so the reset
    // time survives only in the supervisor's line buffer and must be recovered
    // by the exit-tail flush. Resumed invocation: 24-byte plain-text banner
    // (below CONFIRM_MIN_OUTPUT_BYTES) then a clean exit.
    const s = saveSession(); REF = s.ref;
    writeFileSync(join(workspace, ".limitless-received-args.json"),
      JSON.stringify({ argv, provider, resuming, turns: s.turns }, null, 2));
    if (s.turns <= 1) {
      process.stdout.write("\x1b[31mYou've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),\r\n");
      await sleep(Number(process.env.LIMITLESS_MOCK_QUOTA_HOLD_MS ?? 200));
      process.stdout.write(`visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${hhmmFromSeconds(resetSeconds)}.\x1b[0m`);
      await sleep(Number(process.env.LIMITLESS_MOCK_SLEEP_MS ?? 900));
      process.exitCode = 0; break;
    }
    process.stdout.write("mock codex TUI resumed\r\n");
    await sleep(Number(process.env.LIMITLESS_MOCK_RESUME_SLEEP_MS ?? 600));
    process.exitCode = 0; break;
  }
  case "tui-quota-live": {
    // Interactive TUI quota fixture with BOTH notice lines newline-terminated:
    // the supervisor must classify the quota and schedule the reset LIVE while
    // the TUI is still open. The process then stays alive (like the real TUI)
    // before exiting cleanly. Resumed invocation: small banner + clean exit.
    const s = saveSession(); REF = s.ref;
    writeFileSync(join(workspace, ".limitless-received-args.json"),
      JSON.stringify({ argv, provider, resuming, turns: s.turns }, null, 2));
    if (s.turns <= 1) {
      process.stdout.write("\x1b[31mYou've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),\r\n");
      process.stdout.write(`visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${hhmmFromSeconds(resetSeconds)}.\x1b[0m\r\n`);
      await sleep(Number(process.env.LIMITLESS_MOCK_QUOTA_HOLD_MS ?? 2500));
      process.exitCode = 0; break;
    }
    process.stdout.write("mock codex TUI resumed\r\n");
    await sleep(Number(process.env.LIMITLESS_MOCK_RESUME_SLEEP_MS ?? 600));
    process.exitCode = 0; break;
  }
  case "version-drift": {
    console.error("error: unknown option '--then-invalid-flag-of-a-future-version'");
    process.exitCode = 2; break;
  }
  default: {
    console.error(`mock-agent: unknown scenario ${scenario}`);
    process.exitCode = 2; break;
  }
}

function out(lines) {
  for (const l of lines) console.log(l);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

void dirname; void resolve;

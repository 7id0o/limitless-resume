import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, splitExplicitCodexResume } from "../../src/providers/codex.ts";

const THREAD_ID = "01a168b1-6194-7321-8872-ba890c0392fe";

let root: string;
let ws: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-codex-thread-"));
  ws = join(root, "ws");
  mkdirSync(ws);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeAppServerMock(opts: { hangNameSet?: boolean } = {}): { launcher: string; paramsPath: string; rolloutPath: string } {
  const paramsPath = join(root, "thread-start.json");
  const rolloutPath = join(root, "rollout.jsonl");
  const mockPath = join(root, "mock-appserver.mjs");
  writeFileSync(mockPath, [
    'import { createInterface } from "node:readline";',
    'import { writeFileSync } from "node:fs";',
    `const paramsPath = ${JSON.stringify(paramsPath)};`,
    `const rolloutPath = ${JSON.stringify(rolloutPath)};`,
    'const rl = createInterface({ input: process.stdin });',
    'const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (typeof msg.id !== "number") return;',
    '  if (msg.method === "initialize") { send({ id: msg.id, result: {} }); return; }',
    '  if (msg.method === "thread/start") {',
    '    writeFileSync(paramsPath, JSON.stringify(msg.params));',
    `    send({ id: msg.id, result: { thread: { id: ${JSON.stringify(THREAD_ID)}, path: rolloutPath } } });`,
    '    return;',
    '  }',
    '  if (msg.method === "thread/name/set") {',
    '    writeFileSync(rolloutPath, JSON.stringify(msg.params) + "\\n");',
    opts.hangNameSet ? '' : '    send({ id: msg.id, result: {} });',
    '    return;',
    '  }',
    '  send({ id: msg.id, error: { code: -32601, message: "unknown method" } });',
    '});',
  ].filter((line) => line !== '').join("\n"));

  if (process.platform === "win32") {
    const launcher = join(root, "mock-codex.cmd");
    writeFileSync(launcher, `@echo off\r\nnode "${mockPath}" %*\r\n`);
    return { launcher, paramsPath, rolloutPath };
  }
  const launcher = join(root, "mock-codex.mjs");
  writeFileSync(launcher, `#!/usr/bin/env node\nawait import(${JSON.stringify(mockPath)});\n`);
  chmodSync(launcher, 0o755);
  return { launcher, paramsPath, rolloutPath };
}

describe("codex interactive resume argv", () => {
  it("inserts resume <id> after explicit global flags", () => {
    const spec = new CodexAdapter().launch({
      workspace: ws,
      adapterArgs: ["--yolo", "--model", "gpt-test"],
      mode: "interactive",
      sessionRef: THREAD_ID,
    });
    expect(spec.argv).toEqual(["codex", "--yolo", "--model", "gpt-test", "resume", THREAD_ID]);
    expect(spec.cwd).toBe(ws);
    expect(spec.usePty).toBe(true);
    expect(spec.streamFormat).toBe("text");
  });

  it("keeps a fresh interactive launch unchanged when there is no id", () => {
    const spec = new CodexAdapter().launch({
      workspace: ws,
      adapterArgs: ["--yolo"],
      mode: "interactive",
      prompt: "start here",
    });
    expect(spec.argv).toEqual(["codex", "--yolo", "start here"]);
  });

  it("supervises the exact command `codex --yolo --no-daemon resume <id>`", () => {
    const parsed = splitExplicitCodexResume(["--yolo", "--no-daemon", "resume", THREAD_ID]);
    expect(parsed.receivedResume).toBe(true);
    expect(parsed.sessionRef).toBe(THREAD_ID);
    expect(parsed.adapterArgs).toEqual(["--yolo", "--no-daemon"]);

    // The persisted flags rebuild the user's native command with the explicit
    // thread id placed once after the global flags.
    const spec = new CodexAdapter().launch({
      workspace: ws,
      adapterArgs: parsed.adapterArgs,
      mode: "interactive",
      sessionRef: parsed.sessionRef,
    });
    expect(spec.argv).toEqual(["codex", "--yolo", "--no-daemon", "resume", THREAD_ID]);
  });

  it("reports a bare resume picker without an id", () => {
    const parsed = splitExplicitCodexResume(["--yolo", "resume"]);
    expect(parsed.receivedResume).toBe(true);
    expect(parsed.sessionRef).toBeUndefined();
    expect(parsed.adapterArgs).toEqual(["--yolo"]);
  });
});

describe("codex thread precreation", () => {
  it("creates a durable named thread and maps launch flags to thread options", async () => {
    const { launcher, paramsPath, rolloutPath } = writeAppServerMock();
    const id = await new CodexAdapter().prepareSessionRef({
      workspace: ws,
      binOverride: launcher,
      sessionId: "sess-1",
      adapterArgs: ["--model", "gpt-test", "--yolo", "--search"],
    });

    expect(id).toBe(THREAD_ID);
    const params = JSON.parse(readFileSync(paramsPath, "utf8")) as Record<string, unknown>;
    expect(params).toMatchObject({
      cwd: ws,
      ephemeral: false,
      model: "gpt-test",
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    });

    const named = JSON.parse(readFileSync(rolloutPath, "utf8")) as Record<string, unknown>;
    expect(named).toEqual({ threadId: THREAD_ID, name: "limitless-sess-1" });
  });

  it("returns the thread id when thread/name/set never responds", async () => {
    const { launcher, rolloutPath } = writeAppServerMock({ hangNameSet: true });
    const id = await new CodexAdapter().prepareSessionRef({
      workspace: ws,
      binOverride: launcher,
      sessionId: "sess-2",
    });

    expect(id).toBe(THREAD_ID);
    const named = JSON.parse(readFileSync(rolloutPath, "utf8")) as Record<string, unknown>;
    expect(named).toMatchObject({ threadId: THREAD_ID, name: "limitless-sess-2" });
  });
});

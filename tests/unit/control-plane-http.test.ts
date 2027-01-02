/**
 * Control-plane hardening (release spec Part 4.2) — REAL HTTP, not mocks:
 *   Bearer auth · one-time handoff nonce → cookie · loopback/host enforcement
 *   · cross-origin rejection · settings PATCH validation · SSE change push
 *   · no URL-borne long-lived token.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../../src/persist/store.ts";
import { startControlPlane, applySettings, resolveStaticTarget, type ControlPlaneDeps } from "../../src/ui/controlPlane.ts";
import { loadConfig, saveConfig, type AppConfig } from "../../src/config/config.ts";

let root: string;
let store: Store;
let deps: ControlPlaneDeps;
let handle: Awaited<ReturnType<typeof startControlPlane>>;
let token = "";
let port = 0;
const autostartCalls: boolean[] = [];
const cfgPath = () => join(root, "config.json");

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "limitless-ctl-http-"));
  store = new Store(join(root, "state.db"));
  let cfg = loadConfig(cfgPath()).config as AppConfig;
  saveConfig(cfg, cfgPath());
  deps = {
    store,
    controlDir: root,
    getConfig: () => cfg,
    configPath: cfgPath,
    saveConfigInto: (next: AppConfig) => { cfg = next; saveConfig(next, cfgPath()); },
    launchSession: async spec => ({ sessionId: randomUUID(), detail: `launched: ${spec.provider}/${spec.workspace}` }),
    controlSession: async (id, action) => ({ ok: true, detail: `${action} ok for ${id}` }),
    setSessionResetTime: async (id, atMs, timezone) => ({ ok: true, detail: `reset ${id} at ${atMs} (${timezone ?? "no tz"})` }),
    extendSessionBudget: async (id, extendMs) => {
      try {
        const r = store.extendSessionBudget(id, extendMs, "test-ui");
        return { ok: true, detail: "extended", ...r, previousDeadlineMs: r.previousDeadlineMs, newDeadlineMs: r.newDeadlineMs, state: r.state };
      } catch (e) {
        return { ok: false, detail: e instanceof Error ? e.message : String(e), previousDeadlineMs: 0, newDeadlineMs: 0, state: "" };
      }
    },
    archiveSession: (id) => {
      try { store.archiveSession(id); return { ok: true, detail: "archived" }; }
      catch (e) { return { ok: false, detail: e instanceof Error ? e.message : String(e) }; }
    },
    providerDiagnostics: async () => [{ provider: "codex", probe: "test" }],
    daemonPid: () => 4242,
    version: "0.1.1-test",
    statePath: join(root, "state.db"),
    defaultStatePath: join(root, "default-state.db"),
    openTerminal: async spec => ({ ok: true, detail: `terminal mock for ${spec.provider} in ${spec.workspace}` }),
    openFolder: async workspace => ({ ok: true, detail: `folder mock for ${workspace}` }),
    setLoginAutostart: async enabled => { autostartCalls.push(enabled); return { ok: true, detail: `autostart ${enabled ? "installed" : "removed"}` }; },
  };
  handle = await startControlPlane(deps, { port: 0, log: () => {} });
  port = handle.port;
  token = (await import("node:fs")).readFileSync(join(root, "control-token.txt"), "utf8").trim();
});

afterAll(async () => {
  await handle.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

// NOTE: must be a function — `token` is generated in beforeAll, so a module-level
// object literal would capture the empty load-time value.
const B = () => ({ authorization: `Bearer ${token}` });

function base(path: string): string {
  return `http://127.0.0.1:${port}${path}`;
}

function sess(): string {
  return store.createSession({ provider: "codex", displayName: "Codex", workspace: root }).id;
}

describe("transport hardening", () => {
  it("rejects requests without a token", async () => {
    const r = await fetch(base("/api/sessions"));
    expect(r.status).toBe(401);
    // The error body carries its own no-sniff marker, like every other reply.
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects a wrong Bearer token", async () => {
    const r = await fetch(base("/api/sessions"), { headers: { authorization: "Bearer deadbeef".repeat(4) } });
    expect(r.status).toBe(401);
  });

  it("rejects non-loopback Host headers (DNS rebinding)", async () => {
    const r = await fetch(base("/api/sessions"), { headers: { ...B(), host: "evil.example.com" } });
    // undici normalizes Host, so assert through a raw TCP request instead:
    const net = await import("node:net");
    const raw = await new Promise<string>(resolve => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.write(`GET /api/sessions HTTP/1.1\r\nHost: evil.example.com\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
      });
      let buf = "";
      s.on("data", d => { buf += String(d); });
      s.on("close", () => resolve(buf));
    });
    expect(raw).toContain("403");
    void r;
  });

  it("rejects a cross-origin Referer-like Origin", async () => {
    const r = await fetch(base("/api/sessions"), { headers: { ...B(), origin: `http://127.0.0.1:${port + 1}` } });
    expect(r.status).toBe(403);
  });

  it("accepts loopback origin on the same port", async () => {
    const r = await fetch(base("/api/sessions"), { headers: { ...B(), origin: `http://127.0.0.1:${port}` } });
    expect(r.status).toBe(200);
  });
});

describe("handoff nonce exchange", () => {
  it("issues a single-use nonce; second use is refused; URL never carries the token", async () => {
    const h = await fetch(base("/api/handoff"), { method: "POST", headers: B() });
    expect(h.status).toBe(200);
    const { nonce } = (await h.json()) as { nonce: string };
    expect(nonce).toBeTruthy();
    expect(nonce).not.toBe(token);
    const first = await fetch(base(`/auth?t=${nonce}`), { redirect: "manual" });
    expect(first.status).toBe(200);
    expect(first.headers.get("location")).toBeNull();
    expect(first.headers.get("content-type")).toContain("text/html");
    const handoffBody = await first.text();
    expect(handoffBody).toContain("/api/health");
    expect(handoffBody).toContain("location.replace(\"/\")");
    expect(handoffBody).not.toContain(token);
    expect(first.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    const cookie = first.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain(token);
    const second = await fetch(base(`/auth?t=${nonce}`), { redirect: "manual" });
    expect(second.status).toBe(403); // single use
    // the cookie authorizes subsequent API calls just like the Bearer header
    const r = await fetch(base("/api/sessions"), { headers: { cookie: cookie.split(";")[0]! } });
    expect(r.status).toBe(200);
  });

  it("an expired/unknown nonce is refused", async () => {
    const r = await fetch(base("/auth?t=ffffffffffffffffffffffffffffffff"), { redirect: "manual" });
    expect(r.status).toBe(403);
  });

  it("a malformed cookie is an auth failure, not a server error", async () => {
    const r = await fetch(base("/api/sessions"), { headers: { cookie: `${"limitless_ctl"}=%E0%A4%A` } });
    expect(r.status).toBe(401);
  });
});

describe("api surface", () => {
  it("health returns daemon pid + counts + REAL db/supervision state", async () => {
    sess(); sess();
    const r = await fetch(base("/api/health"), { headers: B() });
    const j = (await r.json()) as {
      daemonPid: number; counts: Record<string, number>;
      db: { ok: boolean; detail: string }; supervision: Record<string, boolean>;
      version: string; statePath: string; defaultStatePath: string; profile: string;
      configPath: string; totalSessions: number; uiPort: number;
    };
    expect(j.daemonPid).toBe(4242);
    expect(j.version).toBe("0.1.1-test");
    expect(j.statePath).toBe(store.file);
    expect(j.profile).toBe("isolated");
    expect(j.configPath).toBe(cfgPath());
    expect(j.totalSessions).toBeGreaterThanOrEqual(2);
    expect(j.uiPort).toBe(port);
    // No verified children exist for these freshly-created rows, so none may be
    // reported as running. The old `active` counter collapsed parked sessions.
    expect(j.counts.running).toBe(0);
    expect(j.counts.needsUser).toBe(0);
    expect(j.counts).toHaveProperty("scheduled");
    expect(j.counts).toHaveProperty("history");
    expect(j.db.ok).toBe(true); // the probe actually ran
    expect(j.db.detail).toMatch(/sqlite/i);
    expect(typeof j.supervision.autoResume).toBe("boolean");
  });

  it("archive hides a parked session from live lists but preserves history and never deletes it", async () => {
    const id = sess();
    store.updateSession(id, { state: "WAITING_FOR_USER", stateReason: "limit-related message without a resolvable reset time" });
    const a = await fetch(base(`/api/session/${id}/archive`), { method: "POST", headers: B() });
    expect(a.status).toBe(200);
    const live = await (await fetch(base("/api/sessions"), { headers: B() })).json() as { sessions: Array<{ id: string }> };
    expect(live.sessions.some(s => s.id === id)).toBe(false);
    const history = await (await fetch(base("/api/sessions?includeArchived=1"), { headers: B() })).json() as { sessions: Array<{ id: string; archivedAtMs?: number }> };
    const archived = history.sessions.find(s => s.id === id);
    expect(archived?.archivedAtMs).toBeDefined();
    expect(store.getSession(id)!.state).toBe("WAITING_FOR_USER"); // state/history preserved
  });

  it("set-reset-time forwards an explicit timestamp and timezone, never a provider claim", async () => {
    const id = sess();
    store.updateSession(id, { state: "WAITING_FOR_USER" });
    const r = await fetch(base(`/api/session/${id}/reset-time`), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ atMs: Date.now() + 3600_000, timezone: "Asia/Tokyo" }),
    });
    expect(r.status).toBe(200);
    const j = await r.json() as { ok: boolean; detail: string };
    expect(j.ok).toBe(true);
    expect(j.detail).toContain("Asia/Tokyo");
  });

  it("per-window continuation message saves, trims, clears, and rejects non-text", async () => {
    const id = sess();
    const post = (body: unknown) => fetch(base(`/api/session/${id}/message`), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const saved = await post({ message: "  Check the open tests first.  " });
    expect(saved.status).toBe(200);
    expect(store.getSession(id)!.continuationMessage).toBe("Check the open tests first.");
    const cleared = await post({ message: "" });
    expect(cleared.status).toBe(200);
    expect(store.getSession(id)!.continuationMessage).toBeUndefined();
    expect((await post({ message: 42 })).status).toBe(400);
  });

  it("budget extension changes only the cap and preserves reset, wake and conversation identity", async () => {
    const id = sess();
    const deadline = Date.now() + 3600_000;
    const reset = Date.now() + 48 * 3600_000;
    const wake = reset + 180_000;
    store.updateSession(id, {
      state: "WAITING_FOR_RESET", sessionRef: "thread-exact-1", budgetExpiresAtMs: deadline,
      resetAtMs: reset, nextWakeAtMs: wake, retryCount: 2, usageWindow: 1,
    });
    const r = await fetch(base(`/api/session/${id}/budget`), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ extendMs: 2 * 3600_000 }),
    });
    expect(r.status).toBe(200);
    const j = await r.json() as { ok: boolean; previousDeadlineMs: number; newDeadlineMs: number; state: string };
    expect(j.ok).toBe(true);
    expect(j.previousDeadlineMs).toBe(deadline);
    expect(j.newDeadlineMs).toBe(deadline + 2 * 3600_000);
    expect(j.state).toBe("WAITING_FOR_RESET");
    const after = store.getSession(id)!;
    expect(after.budgetExpiresAtMs).toBe(j.newDeadlineMs);
    expect(after.resetAtMs).toBe(reset);
    expect(after.nextWakeAtMs).toBe(wake);
    expect(after.sessionRef).toBe("thread-exact-1");
    expect(after.retryCount).toBe(2);
    expect(after.usageWindow).toBe(1);
  });

  it("redacts provider credentials from stored argv in API responses", async () => {
    const id = sess();
    store.updateSession(id, {
      adapterArgs: ["--token", "TOK-CLI-ONLY", "--api-key=plainApiValue123", "--model", "gpt-5"],
      masterArgv: "codex --token TOK-CLI-ONLY --api-key plainApiValue123 --model gpt-5",
    });
    const list = await (await fetch(base("/api/sessions"), { headers: B() })).json() as {
      sessions: Array<{ id: string; adapterArgs?: string[]; masterArgv?: string }>;
    };
    const row = list.sessions.find(s => s.id === id)!;
    expect(row.adapterArgs).toEqual(["--token", "***redacted***", "--api-key=***redacted***", "--model", "gpt-5"]);
    expect(row.masterArgv).not.toContain("TOK-CLI-ONLY");
    expect(row.masterArgv).not.toContain("plainApiValue123");
    expect(row.masterArgv).toContain("--model gpt-5");
  });

  it("sessions list and detail round-trip", async () => {
    const id = sess();
    store.updateSession(id, { state: "WAITING_FOR_RESET", resetAtMs: Date.now() + 60_000, nextWakeAtMs: Date.now() + 75_000 });
    const list = await (await fetch(base("/api/sessions"), { headers: B() })).json() as { sessions: Array<{ id: string }> };
    expect(list.sessions.some(s => s.id === id)).toBe(true);
    const one = await (await fetch(base(`/api/session/${id}`), { headers: B() })).json() as { session: { state: string } };
    expect(one.session.state).toBe("WAITING_FOR_RESET");
  });

  it("session pause/resume/cancel POSTs reach the owner", async () => {
    const id = sess();
    const r = await fetch(base(`/api/session/${id}/pause`), { method: "POST", headers: B() });
    const j = (await r.json()) as { ok: boolean };
    expect(r.status).toBe(200);
    expect(j.ok).toBe(true);
  });

  it("native-terminal launch goes through the same provider/workspace validation and reports the real result", async () => {
    let received: unknown;
    const saved = deps.openTerminal!;
    (deps as { openTerminal: NonNullable<ControlPlaneDeps["openTerminal"]> }).openTerminal = async spec => { received = spec; return { ok: true, detail: "terminal mock opened" }; };
    const r = await fetch(base("/api/launch-terminal"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", workspace: "C:/project with spaces", adapterArgs: ["--yolo"] }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, detail: "terminal mock opened" });
    expect(received).toMatchObject({ provider: "codex", workspace: "C:/project with spaces", adapterArgs: ["--yolo"] });
    (deps as { openTerminal: NonNullable<ControlPlaneDeps["openTerminal"]> }).openTerminal = saved;
  });

  it("open-folder resolves the workspace from the SESSION, not an arbitrary path", async () => {
    let received = "";
    const saved = deps.openFolder!;
    (deps as { openFolder: NonNullable<ControlPlaneDeps["openFolder"]> }).openFolder = async workspace => { received = workspace; return { ok: true, detail: "folder mock opened" }; };
    const id = sess();
    const r = await fetch(base("/api/open-folder"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id, workspace: "C:/somewhere/else" }),
    });
    expect(r.status).toBe(200);
    expect(received).toBe(store.getSession(id)!.workspace);
    const missing = await fetch(base("/api/open-folder"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "does-not-exist", workspace: "C:/anywhere" }),
    });
    expect(missing.status).toBe(404);
    (deps as { openFolder: NonNullable<ControlPlaneDeps["openFolder"]> }).openFolder = saved;
  });

  it("launch validation: missing provider/workspace are 400", async () => {
    const r1 = await fetch(base("/api/sessions"), { method: "POST", headers: { ...B(), "content-type": "application/json" }, body: JSON.stringify({}) });
    expect(r1.status).toBe(400);
    const r2 = await fetch(base("/api/sessions"), { method: "POST", headers: { ...B(), "content-type": "application/json" }, body: JSON.stringify({ provider: "codex" }) });
    expect(r2.status).toBe(400);
  });

  it("launch forwards provider + workspace + adapterArgs verbatim", async () => {
    let received: unknown;
    const saved = deps.launchSession;
    (deps as { launchSession: ControlPlaneDeps["launchSession"] }).launchSession = async spec => { received = spec; return { sessionId: "x" }; };
    const r = await fetch(base("/api/sessions"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", workspace: "C:/some dir with spaces", adapterArgs: ["--yolo", "--model", "gpt-5.2"] }),
    });
    expect(r.status).toBe(200);
    expect(received).toMatchObject({ provider: "codex", workspace: "C:/some dir with spaces", adapterArgs: ["--yolo", "--model", "gpt-5.2"] });
    (deps as { launchSession: ControlPlaneDeps["launchSession"] }).launchSession = saved;
  });

  it("settings PATCH merges validated values and persists", async () => {
    const r = await fetch(base("/api/settings"), {
      method: "PATCH", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ autoResume: true, postResetExtraDelayMs: 90_000, retry: { maxRetriesPerInterruption: 5 }, maxUnattendedMs: 72 * 3_600_000, unattendedRecoveryWindowMs: 8 * 3_600_000, unattendedExtendedMaxMs: 7 * 24 * 3_600_000 }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { ok: boolean; note: string };
    expect(j.ok).toBe(true);
    const onDisk = JSON.parse((await import("node:fs")).readFileSync(cfgPath(), "utf8")) as AppConfig;
    expect(onDisk.autoResume).toBe(true);
    expect(onDisk.postResetExtraDelayMs).toBe(90_000);
    expect(onDisk.retry.maxRetriesPerInterruption).toBe(5);
    expect(onDisk.maxUnattendedMs).toBe(72 * 3_600_000);
    expect(onDisk.unattendedRecoveryWindowMs).toBe(8 * 3_600_000);
    expect(onDisk.unattendedExtendedMaxMs).toBe(7 * 24 * 3_600_000);
    // unrelated nested defaults stay intact
    expect(onDisk.retry.maxUsageWindows).toBeGreaterThanOrEqual(1);
    const cfgGet = await (await fetch(base("/api/settings"), { headers: B() })).json() as { config: AppConfig };
    expect(cfgGet.config.postResetExtraDelayMs).toBe(90_000);
    expect(cfgGet.config.unattendedRecoveryWindowMs).toBe(8 * 3_600_000);
    expect(cfgGet.config.unattendedExtendedMaxMs).toBe(7 * 24 * 3_600_000);
  });

  it("settings PATCH merges and validates desktop launch defaults", async () => {
    const r = await fetch(base("/api/settings"), {
      method: "PATCH", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ defaults: { provider: "claude", workspace: "C:/Projects/app", mode: "native" } }),
    });
    expect(r.status).toBe(200);
    const onDisk = JSON.parse((await import("node:fs")).readFileSync(cfgPath(), "utf8")) as AppConfig;
    expect(onDisk.defaults).toEqual({ provider: "claude", workspace: "C:/Projects/app", mode: "native" });

    const bad = await fetch(base("/api/settings"), {
      method: "PATCH", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ defaults: { provider: "not-a-provider" } }),
    });
    expect(bad.status).toBe(400);
  });

  it("settings PATCH rejects bad values by revalidating through the schema", async () => {
    const r = await fetch(base("/api/settings"), {
      method: "PATCH", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ resumeSafetyMarginMs: -5 }),
    });
    expect(r.status).toBe(400);
    const unbounded = await fetch(base("/api/settings"), {
      method: "PATCH", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ unattendedExtendedMaxMs: 31 * 24 * 3_600_000 }),
    });
    expect(unbounded.status).toBe(400);
  });

  it("login autostart endpoint validates input and delegates the OS change", async () => {
    const bad = await fetch(base("/api/autostart"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ enabled: "yes" }),
    });
    expect(bad.status).toBe(400);
    expect(autostartCalls).toEqual([]);

    const on = await fetch(base("/api/autostart"), {
      method: "POST", headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, detail: "autostart installed" });
    expect(autostartCalls).toEqual([true]);
  });

  it("provider diagnostics are discoverable", async () => {
    const j = (await (await fetch(base("/api/providers"), { headers: B() })).json()) as { providers: Array<Record<string, unknown>> };
    expect(Array.isArray(j.providers)).toBe(true);
  });

  it("activity exposes sanitized audit rows", async () => {
    store.audit("diagnostic-probe", `workspace=${root} token=activity-secret-value`, "test");
    const r = await fetch(base("/api/activity?limit=20"), { headers: B() });
    expect(r.status).toBe(200);
    const j = await r.json() as { activity: Array<{ action: string; detail?: string }> };
    const row = j.activity.find(a => a.action === "diagnostic-probe")!;
    expect(row.detail).toContain("***redacted***");
    expect(row.detail).not.toContain("activity-secret-value");
  });

  it("diagnostics is a sanitized support bundle, not a state dump", async () => {
    const id = sess();
    store.updateSession(id, {
      state: "WAITING_FOR_USER",
      stateReason: `failed in ${root} token=diagnostic-secret-value`,
      adapterArgs: ["--token", "ARGV-SECRET"],
      sessionRef: "01a1fd2e-7cac-7772-b677-98e2d065e538",
    });
    store.audit("diagnostic-probe", `session=${id} workspace=${root} token=diagnostic-secret-value`, "test");
    const r = await fetch(base("/api/diagnostics?download=1"), { headers: B() });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toContain("attachment");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const j = await r.json() as { schema: string; sessions: Array<Record<string, unknown>>; recentActivity: Array<{ detail?: string }> };
    const serialized = JSON.stringify(j);
    expect(j.schema).toBe("limitless-resume.support/1");
    expect(serialized).not.toContain("ARGV-SECRET");
    expect(serialized).not.toContain("diagnostic-secret-value");
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(id);
    expect(serialized).not.toContain("01a1fd2e-7cac-7772-b677-98e2d065e538");
    expect(j.sessions.find(s => s.idPrefix === id.slice(0, 8))).toMatchObject({
      provider: "codex", hasSessionRef: true, needsUser: true,
    });
  });
});

describe("log tailing", () => {
  it("tails a session log with secret redaction and offsets", async () => {
    const id = sess();
    const logPath = join(root, "mock-session.log");
    (await import("node:fs")).writeFileSync(logPath, "line one\nBearer sk-a-very-long-secret-token-value-12345\nline three\n", { flag: "w" });      store.updateSession(id, { logPath });
    const j = (await (await fetch(base(`/api/logs/${id}`), { headers: B() })).json()) as { lines: string[]; nextOffset: number; total: number };
    expect(j.total).toBe(3);
    expect(j.lines[0]).toBe("line one");
    expect(j.lines[1]).toContain("***redacted***");
    expect(j.lines[1]).not.toContain("sk-a-very-long");
    const j2 = (await (await fetch(base(`/api/logs/${id}?after=${j.nextOffset}`), { headers: B() })).json()) as { lines: string[] };
    expect(j2.lines).toEqual([]);
  });

  it("tail=1 returns the last lines and points nextOffset at the end", async () => {
    const id = sess();
    const logPath = join(root, "mock-tail.log");
    (await import("node:fs")).writeFileSync(logPath, Array.from({ length: 25 }, (_, i) => `row ${i + 1}`).join("\n") + "\n", { flag: "w" });
    store.updateSession(id, { logPath });
    const j = (await (await fetch(base(`/api/logs/${id}?tail=1&limit=10`), { headers: B() })).json()) as { lines: string[]; nextOffset: number; total: number };
    expect(j.total).toBe(25);
    expect(j.lines).toEqual(["row 16", "row 17", "row 18", "row 19", "row 20", "row 21", "row 22", "row 23", "row 24", "row 25"]);
    expect(j.nextOffset).toBe(25);
    (await import("node:fs")).appendFileSync(logPath, "row 26\n");
    const j2 = (await (await fetch(base(`/api/logs/${id}?after=${j.nextOffset}`), { headers: B() })).json()) as { lines: string[]; nextOffset: number };
    expect(j2.lines).toEqual(["row 26"]);
    expect(j2.nextOffset).toBe(26);
  });

  it("counts a final line without a newline and still sees appended lines", async () => {
    const id = sess();
    const logPath = join(root, "mock-no-newline.log");
    const fs = await import("node:fs");
    fs.writeFileSync(logPath, "first\npartial", { flag: "w" });
    store.updateSession(id, { logPath });
    const j = (await (await fetch(base(`/api/logs/${id}`), { headers: B() })).json()) as { lines: string[]; nextOffset: number; total: number };
    expect(j.total).toBe(2);
    expect(j.lines).toEqual(["first", "partial"]);
    expect(j.nextOffset).toBe(2);
    fs.appendFileSync(logPath, " done\nthird\r\n");
    const j2 = (await (await fetch(base(`/api/logs/${id}?after=${j.nextOffset}`), { headers: B() })).json()) as { lines: string[]; nextOffset: number; total: number };
    expect(j2.total).toBe(3);
    expect(j2.lines).toEqual(["third"]);
    const whole = (await (await fetch(base(`/api/logs/${id}`), { headers: B() })).json()) as { lines: string[] };
    expect(whole.lines).toEqual(["first", "partial done", "third"]);
    expect(j2.nextOffset).toBe(3);
    const j3 = (await (await fetch(base(`/api/logs/${id}?tail=1&limit=2`), { headers: B() })).json()) as { lines: string[]; nextOffset: number };
    expect(j3.lines).toEqual(["partial done", "third"]);
    expect(j3.nextOffset).toBe(3);
  });

  it("rebuilds the line index when the log is truncated or replaced", async () => {
    const id = sess();
    const logPath = join(root, "mock-rotated.log");
    const fs = await import("node:fs");
    fs.writeFileSync(logPath, "one\ntwo\nthree\nfour\n", { flag: "w" });
    store.updateSession(id, { logPath });
    const first = (await (await fetch(base(`/api/logs/${id}?tail=1&limit=3`), { headers: B() })).json()) as { lines: string[]; total: number };
    expect(first.lines).toEqual(["two", "three", "four"]);
    fs.writeFileSync(logPath, "fresh\n", { flag: "w" });
    const second = (await (await fetch(base(`/api/logs/${id}`), { headers: B() })).json()) as { lines: string[]; total: number; nextOffset: number };
    expect(second.total).toBe(1);
    expect(second.lines).toEqual(["fresh"]);
    expect(second.nextOffset).toBe(1);
    fs.writeFileSync(logPath, "new one\nnew two\nnew three\n", { flag: "w" });
    const third = (await (await fetch(base(`/api/logs/${id}?tail=1&limit=2`), { headers: B() })).json()) as { lines: string[]; total: number };
    expect(third.total).toBe(3);
    expect(third.lines).toEqual(["new two", "new three"]);
  });
});

describe("prompt enhancer", () => {
  const fs = async () => import("node:fs");
  const workspaceDir = (): string => join(root, "prompt-ws");

  it("requires the control token like every other API route", async () => {
    const r = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft: "fix the total", workspace: root }),
    });
    expect(r.status).toBe(401);
  });

  it("reads the workspace and returns a brief with real facts", async () => {
    const dir = workspaceDir();
    const f = await fs();
    f.mkdirSync(join(dir, "src"), { recursive: true });
    f.writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: "prompt-sample",
      scripts: { test: "vitest run", build: "tsc" },
      devDependencies: { typescript: "^5.6.0", vitest: "^2.0.0" },
    }));
    f.writeFileSync(join(dir, "src", "index.ts"), "export {};\n");

    const r = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "Fix the rounding in the invoice total", workspace: dir }),
    });
    expect(r.status).toBe(200);
    const j = await r.json() as {
      prompt: string; kind: string; kindLabel: string;
      findings: Array<{ level: string; text: string }>;
      context: { exists: boolean; facts: string[]; fileCount: number; stack: string[] };
    };
    expect(j.kind).toBe("bug");
    expect(j.kindLabel).toBe("bug fix");
    expect(j.prompt).toContain("## Goal\nFix the rounding in the invoice total");
    expect(j.prompt).toContain("## Done means");
    expect(j.context.exists).toBe(true);
    expect(j.context.facts.some(fact => fact.includes("vitest") || fact.includes("npm run test"))).toBe(true);
    expect(j.context.fileCount).toBeGreaterThan(0);
    expect(j.context.stack).toContain("TypeScript");
  });

  it("uses the session workspace for a continuation message", async () => {
    const dir = workspaceDir();
    const id = store.createSession({ provider: "codex", displayName: "Codex", workspace: dir, taskRef: "invoice work" }).id;
    const r = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "Continue with the tests", sessionId: id, mode: "continuation" }),
    });
    expect(r.status).toBe(200);
    const j = await r.json() as { prompt: string; context: { workspace: string } };
    expect(j.context.workspace.endsWith("prompt-ws")).toBe(true);
    expect(j.prompt).toContain("Continue the same conversation");
    expect(j.prompt).not.toContain("## Goal");
  });

  it("returns a short brief on request", async () => {
    const r = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "Fix the rounding in the invoice total", workspace: workspaceDir(), mode: "short" }),
    });
    expect(r.status).toBe(200);
    const j = await r.json() as { prompt: string; kind: string };
    expect(j.kind).toBe("bug");
    expect(j.prompt.startsWith("Goal: Fix the rounding in the invoice total")).toBe(true);
    expect(j.prompt).not.toContain("## Goal");
    expect(j.prompt.length).toBeLessThanOrEqual(600);
  });

  it("reads the chat only when readChat is true, and never leaks a secret", async () => {
    const f = await fs();
    const logPath = join(root, "chat-tail.log");
    f.writeFileSync(logPath, [
      "I moved the rounding into src/money.ts and the invoice test still fails.",
      "API_KEY=sk-live-abc123",
      "2026-12-28T10:00:00.000Z INFO state {\"to\":\"WAITING_FOR_RESET\"}",
      "[LIMITLESS RESUME] Usage limit reached — supervision maintained",
    ].join("\n"));
    const id = store.createSession({ provider: "codex", displayName: "Codex", workspace: workspaceDir(), taskRef: "invoice work" }).id;
    store.updateSession(id, { logPath });

    const quiet = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "Continue with the tests", sessionId: id, mode: "continuation" }),
    });
    const quietJson = await quiet.json() as { transcript: { read: boolean }; prompt: string };
    expect(quietJson.transcript.read).toBe(false);
    expect(quietJson.prompt).not.toContain("The chat stopped at");

    const read = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "Continue with the tests", sessionId: id, mode: "continuation", readChat: true }),
    });
    expect(read.status).toBe(200);
    const raw = await read.text();
    const j = JSON.parse(raw) as { transcript: { read: boolean; lines: string[] }; prompt: string; context: { facts: string[] } };
    expect(j.transcript.read).toBe(true);
    expect(j.prompt).toContain("The chat stopped at");
    expect(j.prompt).not.toContain("INFO state");
    expect(j.context.facts.some(fact => fact.startsWith("Chat:"))).toBe(true);
    expect(raw).not.toContain("sk-live-abc123");
  });

  it("rejects an empty draft and a missing workspace", async () => {
    const empty = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "   ", workspace: root }),
    });
    expect(empty.status).toBe(400);
    const noWs = await fetch(base("/api/prompt/enhance"), {
      method: "POST",
      headers: { ...B(), "content-type": "application/json" },
      body: JSON.stringify({ draft: "do something" }),
    });
    expect(noWs.status).toBe(400);
  });
});

describe("sse", () => {
  it("pushes a coalesced sessions-changed event when the store is written", async () => {
    const ctrl = new AbortController();
    const resp = await fetch(base("/api/stream"), { headers: { cookie: `${"limitless_ctl"}=${token}` }, signal: ctrl.signal });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("text/event-stream");
    const reader = resp.body!.getReader();
    sess();
    let buf = "";
    const deadline = Date.now() + 5000;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      if (buf.includes("event: sessions-changed") || Date.now() > deadline) break;
    }
    ctrl.abort();
    expect(buf).toContain("event: sessions-changed");
  }, 15_000);
});

describe("static path boundary", () => {
  it("rejects a sibling directory that shares the UI root prefix", () => {
    const uiRoot = join(root, "ui");
    expect(resolveStaticTarget(uiRoot, "app.js")).toBe(join(uiRoot, "app.js"));
    expect(resolveStaticTarget(uiRoot, join("..", "ui-secret", "secret.txt"))).toBeUndefined();
  });
});

describe("applySettings policy", () => {
  it("providers entries are per-key merges, never wholesale", () => {
    const cfg = loadConfig(cfgPath()).config; // fresh from disk: providers empty
    const out = applySettings(cfg, { providers: { codex: { adapterArgs: ["--model", "gpt-5.2"] } } });
    expect(out.providers.codex!.adapterArgs).toEqual(["--model", "gpt-5.2"]);
    expect(out.providers.codex!.enabled).toBe(true); // schema defaults applied to the MERGED output
    expect(cfg.providers.codex).toBeUndefined(); // the INPUT config object was never mutated
  });

  it("defaults entries are per-key merges, never wholesale", () => {
    const cfg = loadConfig(cfgPath()).config;
    const out = applySettings(cfg, { defaults: { workspace: "C:/Projects/merged" } });
    expect(out.defaults.provider).toBe(cfg.defaults.provider);
    expect(out.defaults.mode).toBe(cfg.defaults.mode);
    expect(out.defaults.workspace).toBe("C:/Projects/merged");
  });

  it("unknown top-level keys are ignored (schema validates the rest)", () => {
    const out = applySettings(loadConfig(cfgPath()).config, { hackingMode: true, autoResume: true });
    expect((out as unknown as Record<string, unknown>).hackingMode).toBeUndefined();
    expect(out.autoResume).toBe(true);
  });
});

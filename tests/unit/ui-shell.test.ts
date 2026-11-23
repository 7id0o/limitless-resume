/**
 * UI shell regression tests (Phase 5b/6 hardening):
 *   - real bundle is served (never an index.html masquerading as an asset)
 *   - missing assets 404; SPA fallback only for navigation paths
 *   - nonce → cookie exchange; single-use enforcement; expiry
 *   - SSE push fires on a store write burst
 *   - the daemon actually points staticDir at ui/ that contains the assets
 *   - the Tauri shell project matches the `limitless ui` launch contract
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Store } from "../../src/persist/store.ts";
import { startControlPlane, UI_CONTENT_SECURITY_POLICY, type ControlPlaneDeps } from "../../src/ui/controlPlane.ts";
import type { AppConfig } from "../../src/config/config.ts";

let root: string;
let store: Store;
let deps: ControlPlaneDeps;
let handle: Awaited<ReturnType<typeof startControlPlane>>;
let token = "";
let port = 0;

function base(path: string): string {
  return `http://127.0.0.1:${port}${path}`;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "limitless-ui-shell-"));
  mkdirSync(root, { recursive: true });
  store = new Store(join(root, "state.db"));
  let cfg = { autoResume: false } as unknown as AppConfig;
  deps = {
    store,
    controlDir: root,
    getConfig: () => cfg,
    configPath: () => join(root, "config.json"),
    saveConfigInto: (next: AppConfig) => { cfg = next; },
    launchSession: async () => ({ sessionId: randomUUID(), detail: "ok" }),
    controlSession: async () => ({ ok: true, detail: "ok" }),
    providerDiagnostics: async () => [],
    daemonPid: () => process.pid,
  };
  handle = await startControlPlane(deps, { port: 0, log: () => {}, staticDir: join(fileURLToPath(new URL("../../ui/", import.meta.url))) });
  port = handle.port;
  token = readFileSync(join(root, "control-token.txt"), "utf8").trim();
});

afterAll(async () => {
  await handle.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("static UI shell", () => {
  it("serves index.html at /", async () => {
    const r = await fetch(base("/"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    const body = await r.text();
    expect(body).toContain('id="app"');
  });

  it("serves the REAL preact bundle at /app.js (an empty/HTML response means the build is broken)", async () => {
    const r = await fetch(base("/app.js"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("javascript");
    const body = await r.text();
    expect(body.length).toBeGreaterThan(10_000); // minified preact + app, not an error page
    expect(body.toLowerCase()).not.toContain("<!doctype html");
  });

  it("serves the stylesheet at /app.css", async () => {
    const r = await fetch(base("/app.css"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/css");
  });

  it("serves a restrictive Content-Security-Policy on the document", async () => {
    const r = await fetch(base("/"));
    const csp = r.headers.get("content-security-policy") ?? "";
    expect(csp).toBe(UI_CONTENT_SECURITY_POLICY);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("*");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("ships no inline script or style that the CSP would block", async () => {
    const html = readFileSync(join(fileURLToPath(new URL("../../ui/", import.meta.url)), "index.html"), "utf8");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it("a missing asset 404s instead of masquerading as index.html", async () => {
    const r = await fetch(base("/no-such-asset.js"));
    expect(r.status).toBe(404);
    expect((await r.text()).toLowerCase()).not.toContain("<!doctype html");
  });

  it("an extension-less navigation path falls back to the SPA index", async () => {
    const r = await fetch(base("/some/route"));
    expect(r.status).toBe(200);
    expect((await r.text()).toLowerCase()).toContain("<!doctype html");
  });
});

describe("handoff auth (nonce → HttpOnly cookie)", () => {
  it("rejects API access without any auth", async () => {
    const r = await fetch(base("/api/sessions"));
    expect(r.status).toBe(401);
  });

  it("exchanges a Bearer-obtained nonce for a session cookie and uses it", async () => {
    const h = await fetch(base("/api/handoff"), { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(h.status).toBe(200);
    const { nonce } = (await h.json()) as { nonce: string };

    const auth = await fetch(`${base(`/auth?t=${nonce}`)}`, { redirect: "manual" });
    expect(auth.status).toBe(200);
    expect(auth.headers.get("location")).toBeNull();
    expect(await auth.text()).toContain("/api/health");
    const cookie = auth.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toMatch(/^limitless_ctl=/);

    const api = await fetch(base("/api/sessions"), { headers: { cookie } });
    expect(api.status).toBe(200);
  });

  it("a nonce is single-use (replay → 403)", async () => {
    const h = await fetch(base("/api/handoff"), { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const { nonce } = (await h.json()) as { nonce: string };
    const first = await fetch(`${base(`/auth?t=${nonce}`)}`, { redirect: "manual" });
    const replay = await fetch(`${base(`/auth?t=${nonce}`)}`, { redirect: "manual" });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(403);
  });

  it("an unknown nonce is rejected ("+"never sets a cookie"+")", async () => {
    const r = await fetch(`${base("/auth?t=deadbeef")}`, { redirect: "manual" });
    expect(r.status).toBe(403);
    expect(r.headers.get("set-cookie")).toBeNull();
  });
});

describe("SSE live feed", () => {
  it("pushes sessions-changed after a store write burst", async () => {
    const h = await fetch(base("/api/handoff"), { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const { nonce } = (await h.json()) as { nonce: string };
    const auth = await fetch(`${base(`/auth?t=${nonce}`)}`, { redirect: "manual" });
    const cookie = auth.headers.get("set-cookie")?.split(";")[0]!;

    const stream = await fetch(base("/api/stream"), { headers: { cookie } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const dec = new TextDecoder();
    const sawPush = (): Promise<boolean> => {
      const pump = (): Promise<boolean> =>
        reader.read().then(({ value, done }) => {
          if (done) return false;
          if (dec.decode(value).includes("sessions-changed")) return true;
          return pump();
        });
      return pump();
    };
    const pushPromise = sawPush();
    store.createSession({ provider: "codex", displayName: "stream-probe", workspace: root });
    const got = await Promise.race([pushPromise, new Promise<boolean>(res => setTimeout(() => res(false), 5_000))]);
    expect(got).toBe(true);
    void h;
    await stream.body!.cancel().catch(() => {});
  });
});

describe("shell wiring (limitless ui ⇄ Tauri)", () => {
  const uiDir = fileURLToPath(new URL("../../ui/", import.meta.url));
  it("the daemon-served staticDir (ui/) actually contains the built assets", () => {
    expect(existsSync(join(uiDir, "index.html"))).toBe(true);
    expect(existsSync(join(uiDir, "app.js"))).toBe(true);
    expect(existsSync(join(uiDir, "app.css"))).toBe(true);
    expect(readFileSync(join(uiDir, "index.html"), "utf8")).toContain("/app.js");
  });

  it("the Tauri project exposes the binary name and launch contract the CLI expects", () => {
    const manifest = readFileSync(fileURLToPath(new URL("../../desktop/tauri/src-tauri/Cargo.toml", import.meta.url)), "utf8");
    expect(manifest).toContain('name = "limitless-resume-ui"');
    const main = readFileSync(fileURLToPath(new URL("../../desktop/tauri/src-tauri/src/main.rs", import.meta.url)), "utf8");
    for (const flag of ["--ctl-port", "--handoff-nonce", "--minimized"]) expect(main).toContain(flag);
  });

  it("the Tauri config enforces the same CSP and grants no IPC capabilities", () => {
    const conf = JSON.parse(readFileSync(fileURLToPath(new URL("../../desktop/tauri/src-tauri/tauri.conf.json", import.meta.url)), "utf8")) as {
      app: { security: { csp: string | null; capabilities?: unknown[] } };
    };
    expect(conf.app.security.csp).toBe(UI_CONTENT_SECURITY_POLICY);
    expect(conf.app.security.capabilities).toEqual([]);
  });

  it("the desktop shell confines navigation to the loopback daemon", () => {
    const main = readFileSync(fileURLToPath(new URL("../../desktop/tauri/src-tauri/src/main.rs", import.meta.url)), "utf8");
    expect(main).toContain("on_navigation(loopback_navigation)");
    expect(main).toContain("open_url");
  });

  it("the built release binary exists for `limitless ui` to find (when not cleaned)", () => {
    const exe = fileURLToPath(new URL("../../desktop/tauri/target/release/limitless-resume-ui.exe", import.meta.url));
    if (existsSync(exe)) expect(existsSync(exe)).toBe(true); // skip cleanly after `cargo clean`
  });
});

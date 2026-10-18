import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";

let root: string;
let store: Store;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-ctl-"));
  store = new Store(join(root, "state.db"));
});

afterEach(() => store.close());

describe("control_requests channel (Bugs 3/4 cross-process control)", () => {
  it("round-trips: request → take pending → complete → CLI observes verified outcome", async () => {
    const s = store.createSession({ provider: "codex", displayName: "mock", workspace: root });
    const req = store.requestControl(s.id, "cancel");
    expect(req.status).toBe("pending");

    // Owning supervisor side: oldest pending request is taken.
    const taken = store.takePendingControl(s.id);
    expect(taken?.id).toBe(req.id);

    store.completeControl(req.id, "done", "child pid 42: process tree terminated");
    const done = await store.waitForControl(req.id, 2_000);
    expect(done?.status).toBe("done");
    expect(done?.detail).toContain("terminated");
  });

  it("waitForControl returns undefined when the owner never answers (no fake success)", async () => {
    const s = store.createSession({ provider: "codex", displayName: "mock", workspace: root });
    const req = store.requestControl(s.id, "pause");
    const t0 = Date.now();
    const none = await store.waitForControl(req.id, 400);
    expect(none).toBeUndefined();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
  });

  it("waitForControl surfaces a FAILED outcome as failure, never as success", async () => {
    const s = store.createSession({ provider: "codex", displayName: "mock", workspace: root });
    const req = store.requestControl(s.id, "cancel");
    store.completeControl(req.id, "failed", "process survived SIGKILL escalation");
    const done = await store.waitForControl(req.id, 2_000);
    expect(done?.status).toBe("failed");
  });
});

describe("externalOwner (ownership liveness, not a bare PID)", () => {
  it("returns undefined when the pid is this very process (not external)", () => {
    const s = store.createSession({ provider: "codex", displayName: "mock", workspace: root });
    store.claimSession(s.id, { heartbeatMs: 15_000 });
    expect(store.externalOwner(s.id)).toBeUndefined();
  });

  it("returns undefined for a dead but recorded owner (stale ownership)", () => {
    const s = store.createSession({ provider: "codex", displayName: "mock", workspace: root });
    store.seedOwnershipForTest?.(s.id, 999_999_999);
    expect(store.externalOwner(s.id)).toBeUndefined();
  });
});

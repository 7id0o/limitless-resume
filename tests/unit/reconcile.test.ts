import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { reconcileAll, reconcileSession } from "../../src/recovery/reconcile.ts";

const dirs: string[] = [];
function store() {
  const dir = mkdtempSync(join(tmpdir(), "limitless-reconcile-"));
  dirs.push(dir);
  return new Store(join(dir, "state.db"));
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("read-only historical reconciliation", () => {
  it("classifies exact rearmable, live-owned, scheduled, identity-less and terminal sessions without writing", () => {
    const s = store();
    const exact = s.createSession({ provider: "codex", displayName: "Codex", workspace: "C:/ws", sessionRef: "01a1-exact" });
    s.updateSession(exact.id, { state: "WAITING_FOR_USER", stateReason: "limit-related message without a resolvable reset time" });
    const live = s.createSession({ provider: "codex", displayName: "Codex", workspace: "C:/ws", sessionRef: "01a1-live" });
    s.updateSession(live.id, { state: "WAITING_FOR_USER", detachPid: process.pid, stateReason: "original agent process is STILL alive" });
    const scheduled = s.createSession({ provider: "codex", displayName: "Codex", workspace: "C:/ws", sessionRef: "01a1-sched" });
    s.updateSession(scheduled.id, { state: "WAITING_FOR_RESET", resetAtMs: Date.now() + 60_000, nextWakeAtMs: Date.now() + 120_000 });
    const noIdentity = s.createSession({ provider: "codex", displayName: "Codex", workspace: "C:/ws" });
    s.updateSession(noIdentity.id, { state: "WAITING_FOR_USER", stateReason: "supervisor crashed; no provider conversation id" });
    const done = s.createSession({ provider: "codex", displayName: "Codex", workspace: "C:/ws" });
    s.updateSession(done.id, { state: "COMPLETED" });
    s.close();

    // Reopen read-only: reconciliation must not need write access or a claim.
    const ro = new Store(s.file, { readOnly: true });
    const items = reconcileAll(ro);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(exact.id)?.verdict).toBe("rearmable-exact");
    expect(byId.get(exact.id)?.suggestedAction).toContain(`limitless resume ${exact.id}`);
    expect(byId.get(live.id)?.verdict).toBe("live-agent-untouched");
    expect(byId.get(live.id)?.livePid).toBe(process.pid);
    expect(byId.get(scheduled.id)?.verdict).toBe("scheduled");
    expect(byId.get(noIdentity.id)?.verdict).toBe("needs-identity");
    expect(byId.get(done.id)?.verdict).toBe("historical");
    ro.close();
  });

  it("requires an exact persisted conversation id, never the newest provider thread", () => {
    const rec = {
      id: "s1", provider: "codex", displayName: "Codex", workspace: "C:/ws",
      state: "WAITING_FOR_USER" as const, createdAtMs: 1, updatedAtMs: 1,
      retryCount: 0, usageWindow: 1,
    };
    expect(reconcileSession(rec as never, false).verdict).toBe("needs-identity");
    const exact = { ...rec, sessionRef: "01a1-exact" };
    expect(reconcileSession(exact as never, false).verdict).toBe("rearmable-exact");
  });
});

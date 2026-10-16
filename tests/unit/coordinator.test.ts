import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { Store } from "../../src/persist/store.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string; let store: Store; let coord: ResumeCoordinator;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "limitless-coord-"));
  store = new Store(join(dir, "state.db"));
  coord = new ResumeCoordinator(store, log, new FakeClock());
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function session() {
  return store.createSession({
    provider: "codex", displayName: "Codex", workspace: dir,
    state: "WAITING_FOR_RESET", sessionRef: "sess_abc",
  });
}

describe("resume coordinator", () => {
  it("with no prior op: deliver-new", () => {
    const s = session();
    const d = coord.decide(s);
    expect(d.action).toBe("deliver-new");
  });

  it("committed (not yet delivered): still deliver-new", () => {
    const s = session();
    const op = coord.commit(s, ["codex", "exec", "resume", "sess_abc", "continue"], "exec-resume");
    // A crash before delivery: nothing was sent; safe to deliver again.
    const d = coord.decide(store.getSession(s.id)!);
    expect(d.action).toBe("deliver-new");
    expect(op.state).toBe("committed");
  });

  it("sent-unconfirmed evidence never triggers blind resend", () => {
    const s = session();
    const op = coord.commit(s, ["codex", "exec", "resume", "sess_abc", "continue"], "exec-resume");
    coord.markDelivered(op);
    const res = store.getSession(s.id)!;
    const d = coord.decide(res);
    expect(d.action).toBe("wait-for-user");
    expect(d.reason).toMatch(/sent-unconfirmed/);
  });

  it("post-delivery activity reconciles to confirmed", () => {
    const s = session();
    const op = coord.commit(s, ["codex", "exec", "resume"], "exec-resume");
    coord.markDelivered(op);
    // simulate agent output after delivery
    store.appendEvent({ sessionId: s.id, kind: "COMPLETED", confidence: 1, source: "structured", summary: "result" });
    const d = coord.decide(store.getSession(s.id)!);
    expect(d.action).toBe("reconcile-confirm");
    expect(store.resumeOp(op.id)!.state).toBe("confirmed");
  });

  it("superseded/unknown states allow fresh delivery", () => {
    const s = session();
    const op = coord.commit(s, ["codex", "exec", "resume"], "exec-resume");
    coord.markSupersededOrAbandoned(op, "superseded");
    expect(coord.decide(store.getSession(s.id)!).action).toBe("deliver-new");
  });
});

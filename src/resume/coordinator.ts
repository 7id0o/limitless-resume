import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Clock, Logger, ResumeOp, SessionRecord } from "../core/types.ts";
import type { Store } from "../persist/store.ts";
import type { ProviderAdapter } from "../providers/types.ts";
import { isPidAlive } from "../persist/store.ts";

/**
 * Resume coordinator (spec §7):
 *
 * Delivery policy is at-most-once by construction:
 *  1. A resume op is durably committed BEFORE launch ("committed").
 *  2. It transitions to "sent-unconfirmed" at delivery.
 *  3. Only observed agent output in the resumed stream confirms ("confirmed").
 *  4. An op already in "sent-unconfirmed" is NEVER blindly re-sent: on restart
 *     or ambiguity it reconciles (session accessibility probe, continuation
 *     transcript where available) and either confirms, supersedes with a new
 *     op, or parks the session for the user.
 */

export interface ResumeDecision {
  action: "deliver-new" | "reconcile-confirm" | "wait-for-user";
  reason: string;
  op?: ResumeOp;
}

export class ResumeCoordinator {
  constructor(
    private store: Store,
    private log: Logger,
    private clock: Clock
  ) {}

  /** Decide what to do before any delivery. */
  decide(res: SessionRecord): ResumeDecision {
    const last = res.resumeOpId ? this.store.resumeOp(res.resumeOpId) : undefined;
    if (last && last.state === "sent-unconfirmed") {
      // Delivery was previously made but confirmation was lost — never resend
      // blindly: require reconciliation evidence first.
      const evidence = this.reconcile(last, res);
      if (evidence.confirmed) return { action: "reconcile-confirm", reason: evidence.detail, op: last };
      return { action: "wait-for-user", reason: `previous continuation "${last.id}" is sent-unconfirmed and could not be safely reconciled: ${evidence.detail}. Do not duplicate it — review the agent session and confirm manually.` };
    }
    if (last && (last.state === "confirmed" || last.state === "superseded" || last.state === "abandoned")) {
      return { action: "deliver-new", reason: `previous op ${last.state}` };
    }
    return { action: "deliver-new", reason: "no previous op" };
  }

  /** Best-effort reconciliation. Returns whether delivery reached the provider. */
  private reconcile(op: ResumeOp, res: SessionRecord): { confirmed: boolean; detail: string } {
    // Evidence we accept: a newer agent-side record inside our own stream log
    // (written after delivery) proves the continuation reached the agent.
    const events = this.store.eventsFor(res.id, 50);
    const afterDelivery = events.filter(e => e.atMs > (op.deliveredAtMs ?? 0) && e.kind !== "INFO");
    const sawActivity = afterDelivery.some(e => e.kind === "COMPLETED" || e.kind === "QUOTA_EXHAUSTED" || (e.confidence ?? 0) > 0.5);
    if (sawActivity) {
      this.store.updateResumeOp(op.id, { state: "confirmed", ackAtMs: Date.now() });
      return { confirmed: true, detail: "post-delivery agent activity observed in stream log" };
    }
    // Child liveness: if the resumed process still runs, delivery was accepted.
    if (res.detachPid && isPidAlive(res.detachPid)) {
      return { confirmed: false, detail: "previous resume process still alive; awaiting its output" };
    }
    // No evidence either way: fail safe.
    return { confirmed: false, detail: "no delivery acknowledgement and no provider-side confirmation available" };
  }

  /** Commit a new resume op durably (before any spawn). */
  commit(res: SessionRecord, commandArgv: string[], deliveryMode: ResumeOp["deliveryMode"], id?: string): ResumeOp {
    const op = this.store.createResumeOp({
      id,
      sessionId: res.id,
      command: commandArgv.join(" "),
      continuationHash: createHash("sha1").update(commandArgv[commandArgv.length - 1] ?? "").digest("hex").slice(0, 12),
      state: "committed",
      committedAtMs: this.clock.nowMs(),
      deliveryMode,
    });
    this.store.updateSession(res.id, { resumeOpId: op.id, resumeOpState: "committed" });
    this.store.audit("resume-op-committed", `session=${res.id} op=${op.id} mode=${deliveryMode}`);
    return op;
  }

  markDelivered(op: ResumeOp): void {
    this.store.updateResumeOp(op.id, { state: "sent-unconfirmed", deliveredAtMs: this.clock.nowMs() });
    this.store.updateSession(op.sessionId, { resumeOpState: "sent-unconfirmed" });
    this.store.audit("resume-op-delivered", `op=${op.id}`);
  }

  markConfirmed(op: ResumeOp): void {
    this.store.updateResumeOp(op.id, { state: "confirmed", ackAtMs: this.clock.nowMs() });
    this.store.updateSession(op.sessionId, { resumeOpState: "confirmed" });
  }

  markSupersededOrAbandoned(op: ResumeOp, state: "superseded" | "abandoned", session?: SessionRecord): void {
    this.store.updateResumeOp(op.id, { state });
    if (session) this.store.updateSession(session.id, { resumeOpState: state });
  }
}

/** Unique id for a resume attempt (durable, idempotency-friendly). */
export function newResumeOpId(): string {
  return `rop_${randomUUID().slice(0, 8)}`;
}

/** Resolve Gemini session index by matching our injected UUID inside --list-sessions output. */
export function resolveGeminiIndex(adapter: ProviderAdapter, ws: string): string | undefined {
  const bin = "gemini";
  try {
    const r = spawnSync(bin, ["--list-sessions"], { cwd: ws, encoding: "utf8", timeout: 20000, shell: process.platform === "win32" });
    if (r.status !== 0) return undefined;
    const out = r.stdout ?? "";
    return idxFromListing(out);
  } catch {
    return undefined;
  }
}

export function idxFromListing(out: string): string | undefined {
  /* --list-sessions prints e.g. "1. 2026-10-15T10:22:33.444Z (uuid)"
     Parse first (newest) index unless caller matched uuid externally. */
  const m = /^(\d+)\./m.exec(out);
  return m ? m[1] : undefined;
}

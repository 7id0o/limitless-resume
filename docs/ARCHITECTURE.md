# Architecture

## Overview

```
┌────────────────────────────────────────────────────────────┐
│                       limitless CLI                        │
│  run · sessions · status · pause/resume/cancel · logs ·    │
│  dashboard · doctor · providers · config · test            │
└───────────────────────────┬────────────────────────────────┘
                            │
                   ┌────────▼────────┐
                   │  SessionManager │  multi-agent orchestration,
                   │                 │  ownership, detach, recovery
                   └───┬────────┬────┘
        one per session │        │
              ┌─────────▼──┐  ┌──▼──────────────┐
              │ SessionSup │  │  ResumeCoordinator│  at-most-once
              │   ervisor  │  │                   │  resume ops
              └───┬────────┘  └──┬────────────────┘
                  │ FSM · events │
      ┌───────────▼──┐   ┌───────▼────────┐   ┌──────────────┐
      │ AgentProcess │   │  Classifier     │   │  Scheduler   │
      │ (pty / pipe) │──►│  (structured >  │──►│  one wake /  │
      └──────────────┘   │   headers > text)│  │  session     │
                          └───────┬─────────┘   └──────┬───────┘
                                  │                    │
                          ┌───────▼─────────┐   ┌──────▼───────┐
                          │ ResetTimeParser │   │    Store     │
                          │                 │   │ (node:sqlite)│
                          └─────────────────┘   └──────────────┘
```

## Module responsibilities

### `core/stateMachine.ts`
Explicit FSM (spec §7). States: `INITIALIZING, RUNNING, RATE_LIMITED, WAITING_FOR_RESET, CHECKING_AVAILABILITY, RESUMING, PAUSED, WAITING_FOR_USER, COMPLETED, FAILED, CANCELLED`. Transitions are only through the supervisor's `apply()` guard table — nothing implicit moves state, and terminal states are immutable.

### `detect/` — versioned rules + classifier
- `rules.ts`: rule sets carry a `RULESET_VERSION`; per-provider patterns for quota exhaustion, transient limits, network, auth, billing, context-window, approvals, completion.
- `classifier.ts`: precedence structured (0.99) > HTTP headers (0.95) > text (rule confidence). `AUTO_RESUME_THRESHOLD = 0.75`; anything weaker is parked, never acted on.

### `providers/`
One adapter per provider implementing `ProviderAdapter` (launch / resumeExec / parseStreamLine / probe / capabilities). Capabilities are declared per **verified CLI version**, verified in `tests/integration/`. Tier‑2 agents (OpenCode, Aider, Copilot CLI, Cursor, Windsurf) are honest capability declarations, not adapters.

Verified interfaces (assembly):

| Provider | Fresh | Resume |
|---|---|---|
| Codex | `codex exec --json <prompt>` | `codex exec resume <SESSION_ID> "<continuation>" --json` |
| Claude | `claude -p --output-format=stream-json <prompt>` | `claude -p --resume < SID > --output-format=stream-json "<continuation>"` |
| Gemini | `gemini -p "<prompt>" --session-id <uuid>` | `--list-sessions` → uuid→index → `gemini --resume <idx> -p "<continuation>"` |

### `supervisor/`
- `sessionSupervisor.ts`: owns one session. Drives the FSM, consumes classified events, computes wake times, delivers continuations, handles exits. Child exits carry a monotonic token so a stale child's close cannot corrupt a newer child's state.
- `process.ts`: `node-pty` (ConPTY on Windows) with an automatic pipe fallback; `close` (not `exit`) is used to avoid losing tail output.
- `streamBuffer.ts`: newline-tolerant JSONL/text drainer (ConPTY sometimes strips newlines between JSON objects).
- `fingerprint.ts`: workspace signature at timeout; compared before resuming; external changes park recovery.
- `manager.ts`: concurrency caps, ownership claim/heartbeat, detach/run, restart recovery of persisted sessions.

### `resume/coordinator.ts`
Delivery lifecycle `committed → sent-unconfirmed → confirmed`. Decisions:
- no prior op → commit + deliver
- `committed` (crash before delivery) → deliver is safe
- `sent-unconfirmed` without post-delivery evidence → **do not resend**; reconcile or park for user
- activity observed after delivery → confirm

### `persist/store.ts`
SQLite via `node:sqlite` (WAL). Tables: `sessions`, `events`, `resume_ops`, `audit`, `ownership`. Ownership is pid+liveness+heartbeat; stale/failed owners are replaceable. All methods no-op safely after `close()` (late child callbacks can outlive the store legitimately).

### `scheduler/`
Exactly one pending timer per session. While WAITING_FOR_RESET the scheduler sends nothing anywhere — a waiting session consumes zero quota.

### `time/resetTime.ts`
Preference order: structured epoch → `Retry-After` → relative delay → ISO 8601 → provider wall-clock (only when the caller permits the local-time assumption). Ambiguous inputs are never silently committed to UTC or local.

## Crash & restart protocol

1. Every meaningful mutation is durable *before* side effects (`resume-op committed` precedes spawn).
2. On startup, `limitless run --detach`/restart re-claims a persisted WAITING session whose previous owner is dead/stale and re-loads the wake time from disk — the same stored continuation is not re-committed (single ledger row prevents duplicates).
3. Detached mode spawns a OS-detached supervisor writing into `~/.limitless-resume/logs`.

## Deliberate non-goals

- No provider quirk normalization beyond declared versions; command drift fails loudly (`tests: CLI version drift`).
- No credential storage, network polling while waiting, or GUI window interjection.

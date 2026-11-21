# Architecture

## Shape of the system

```
┌──────────────────────────────────────────────────────────────────┐
│  Native terminal (primary)       Desktop shell (optional viewer)  │
│  limitless <provider>            Tauri + Preact on loopback       │
└───────────────┬───────────────────────────────┬──────────────────┘
                │ spawn / PTY                   │ HTTP + SSE
                ▼                               ▼
        ┌───────────────────────────────────────────────┐
        │          CLI / daemon control plane           │
        │  lifecycle · sessions · settings · providers  │
        └───────────────────────┬───────────────────────┘
                                │
                    ┌───────────▼───────────┐
                    │    SessionManager     │
                    │ ownership · limits    │
                    │ restart reconciliation│
                    └───────────┬───────────┘
                                │ one supervisor per session
                    ┌───────────▼───────────┐
                    │   SessionSupervisor   │
                    │                       │
                    │ FSM · child lifecycle │
                    │ classification sink   │
                    │ wake planning         │
                    └───┬───────┬───────┬───┘
                        │       │       │
             ┌──────────▼─┐ ┌───▼────┐ ┌▼──────────────┐
             │AgentProcess│ │Classifier│ │Scheduler      │
             │PTY / pipes │ │rules    │ │one timer      │
             └────────────┘ └───┬────┘ └┬──────────────┘
                                │       │
                         ┌──────▼───────▼──────┐
                         │ Reset-time parser   │
                         └──────────┬──────────┘
                                    │
                    ┌───────────────▼────────────────┐
                    │ ResumeCoordinator + Store       │
                    │ at-most-once ledger · SQLite WAL│
                    └─────────────────────────────────┘
```

The **daemon** is the authority. The CLI may run a foreground supervisor or hand sessions to the daemon. The desktop window owns neither process nor plan.

## Core modules

### `src/core`

- `stateMachine.ts` defines the explicit FSM and guarded transitions.
- `clock.ts` supplies an injectable clock for accelerated tests.
- Shared types keep provider events and session state typed.

States: `INITIALIZING`, `RUNNING`, `RATE_LIMITED`, `WAITING_FOR_RESET`, `CHECKING_AVAILABILITY`, `RESUMING`, `PAUSED`, `WAITING_FOR_USER`, `COMPLETED`, `FAILED`, `CANCELLED`.

Terminal states are immutable. Every transition goes through the supervisor's table; no module writes a state arbitrarily.

### `src/detect`

- `rules.ts` holds versioned textual rules per provider.
- `classifier.ts` applies precedence: structured events (highest) → HTTP-style headers → text rules.
- Low-confidence text never triggers automatic continuation.
- Categories distinguish subscription quota, transient rate limit, network, authentication, billing, context-window, approval, completion and unknown.

Provider output is always data. It can select a fixed event kind; it cannot execute a supervisor action.

### `src/providers`

One adapter per provider, implementing a small typed interface:

- `probe()` — binary and version, no credential check;
- `launch()` — interactive or headless argv and environment;
- `resumeExec()` — exact-conversation continuation;
- `parseStreamLine()` — documented structured events;
- `newSessionId()` — only where the CLI accepts a supplied ID;
- capability declarations.

`capabilities.ts` is the source of truth for the UI and `limitless providers`. It records evidence and limitations per capability, not per product.

Registering a provider is explicit; there is no plugin loading of untrusted code. See [DEVELOPMENT.md](DEVELOPMENT.md).

### `src/supervisor`

- `sessionSupervisor.ts` owns one session's lifecycle, child handles, classification sink, wake plan and delivery.
- `process.ts` uses `node-pty` when available and falls back to pipes. `close` is observed, not only `exit`, so tail output is not lost.
- `streamBuffer.ts` repairs newline-stripped JSONL blobs without trusting malformed input.
- `fingerprint.ts` records a workspace signature around quota time and compares it before recovery.
- `manager.ts` enforces concurrency, claims ownership, supports detach and reconciles restarts.
- `recoveryGate.ts` (and related policy) re-applies budgets, workspace, ownership and delivery policy before any continuation.

A child-exit callback carries a monotonic token. A stale child cannot mutate a newer child's state.

### `src/resume`

`coordinator.ts` implements the delivery ledger:

```
committed ──► sent-unconfirmed ──► confirmed
     │                  │
     │                  └── no evidence: park, never resend
     └── crash before send: delivery is safe
```

A durable row is written **before** spawning a continuation. If delivery cannot be proven, the session parks for explicit reconciliation. Exactly-once delivery is not available through current provider interfaces; the system provides at-most-once plus reconciliation.

### `src/scheduler`

At most one pending wake per session. A waiting session sends nothing to the provider. Wake times are persisted so they survive a daemon crash or machine restart.

### `src/time`

`resetTime.ts` resolves, in order:

1. structured epoch;
2. `Retry-After`;
3. relative delay;
4. ISO 8601;
5. provider wall-clock text, only with an explicit local-time assumption.

The result carries a `resetBasis` and an assumption. Ambiguous input is not silently converted.

### `src/persist`

SQLite through built-in `node:sqlite`, WAL mode, serialized `BEGIN IMMEDIATE` writes and a 5-second busy timeout.

Main tables:

- `sessions` — identity, state, reset evidence, budgets, paths, counts;
- `events` — classified event summaries and bounded excerpts;
- `resume_ops` — the at-most-once ledger;
- `audit` — actions and actors;
- `ownership` — host, pid, heartbeat and process-start identity;
- `control_requests` — pause/resume/cancel requests to the owning supervisor.

Store methods are safe no-ops after close so late child callbacks cannot crash shutdown.

### `src/daemon`

- daemon lifecycle, identity-fenced pid record, lock and readiness;
- restart reconciliation and orphan adoption;
- login autostart install/uninstall;
- control-plane hosting;
- native terminal launch.

A pid record contains pid, process-start token, instance ID, host, phase and heartbeat. A recycled pid is reported stale and never killed.

### `src/ui`

The loopback HTTP control plane:

- authentication: bearer token → nonce → HttpOnly cookie;
- Host/Origin validation and loopback bind;
- sessions, events, audit, logs and folder actions;
- provider diagnostics;
- settings validation through the same Zod schema;
- SSE `sessions-changed` and `settings-changed` events.

The UI serves static assets from `ui/`. It does not own a provider process.

### `ui/src` — Preact application

- `app.tsx` — shell, routes, SSE subscription, global toast and confirm contexts, keyboard shortcuts, theme.
- `shared.tsx` — icons, header, empty state, badges, copy and error helpers.
- `api.ts` — typed control-plane client.
- `theme.ts` — persisted dark/light token switch.
- `argv.ts` — quote-aware provider-argument parsing.
- `sessionView.ts` — status filters and next-action language.
- `pages/Overview.tsx` — metrics, search/filter, session rows, onboarding, runtime identity.
- `pages/SessionDetail.tsx` — recovery plan, events, logs, process, audit, management.
- `pages/Launcher.tsx` — native/headless launch flow and policy.
- `pages/Providers.tsx` — capability detail and honest evidence.
- `pages/Settings.tsx` — grouped live settings.

One SSE connection drives instant invalidation for writes made inside the daemon. Native-terminal sessions are written by their own supervisor process, so the shell also performs a 5-second reconciliation fetch; only an open log viewer tails its file. Both paths are read-only.

### `desktop/tauri`

Tauri 2 shell with single-instance focus, tray, close-to-tray, and `--ctl-port`, `--handoff-nonce`, `--minimized`. It launches a loopback URL. Quitting the shell does not signal the daemon.

## Recovery sequence

1. Provider output is read from PTY/pipes.
2. The drainer emits lines and repaired JSON objects.
3. The adapter parses structured identity and quota evidence.
4. The classifier emits a typed event with confidence and source.
5. The supervisor persists the event.
6. If the event is quota exhaustion, it computes reset eligibility and a wake.
7. Before arming, it persists the plan, exact conversation ID, workspace fingerprint and budgets.
8. At wake time, the recovery gate checks ownership, cancellation, policy, budgets, workspace and child liveness.
9. The coordinator commits a resume op **before** spawn.
10. The adapter delivers the exact continuation.
11. Later activity or provider evidence confirms the op; otherwise it stays unconfirmed and the session parks.

## Crash and restart protocol

- Every meaningful mutation is durable before its side effect.
- A restarted daemon reconciles non-terminal rows through the same gates as a normal wake.
- An orphaned session with a live child is parked, never duplicated.
- A dry run remains a dry run after a restart.
- A stale wake time becomes eligible immediately.
- A persisted `sent-unconfirmed` op is never automatically retried.

## Performance posture

The daemon should idle without busy polling. Wakes are timers, not loops. SQLite writes are short and serialized. The UI bundle is a single minified file. Measured values are maintained in [PERFORMANCE.md](PERFORMANCE.md).

## Deliberate non-goals

- No cross-provider session migration.
- No credential storage or refresh.
- No GUI window injection.
- No account rotation.
- No universal "supported" claim.
- No silent continuation when identity or delivery is ambiguous.

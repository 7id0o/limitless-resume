# Known limitations

This document records what the current release does **not** claim. Absence of a limitation here is not proof of universal behaviour; provider terms and CLI versions change.

## Recovery semantics

- **A reset without a provider timestamp is an estimate.** The conservative policy schedules a bounded check and stores `resetBasis=conservative-policy`. It never fabricates a provider-confirmed time.
- **A provider can still report the limit at its stated reset.** The effective eligibility time includes a one-time `postResetExtraDelayMs` (default 60 seconds after the reset) and the optional `resumeSafetyMarginMs` (default 0).
- **Exactly-once delivery is unattainable** with current provider interfaces. The implementation provides at-most-once plus reconciliation: an unconfirmed send is never automatically repeated.
- **The first continuation is billable.** A wake necessarily makes a provider request. `requireVerifiedAvailability` defaults to true, but no provider can promise a zero-cost probe.
- **A closed machine cannot wake.** Wake times persist, but execution resumes only after the OS and daemon are running again.
- **No cross-provider migration.** A task interrupted on Codex stays on Codex.

## Native interactive TUIs

- **A live TUI is not converted in place.** The supervisor will not inject a continuation while the provider process owns the conversation. By default it waits for that process to exit, then resumes the exact conversation.
- **Idle handoff is a process handoff.** With explicit opt-in, a verified quota-blocked TUI that has been quiet for `handoffIdleMs` can be tree-terminated and its exact conversation reopened. It is not seamless in-process continuation, and it cannot observe provider-internal tool state. The quiet period is a safety heuristic.
- **An interactive exit is not completion.** Closing a TUI or terminal parks the session. Inferring `COMPLETED` from an interactive exit would be dishonest.
- **Windows input fidelity depends on `node-pty`.** The pipe fallback supervises correctly but may lose full-screen TUI fidelity.
- **Multiline prompts through `.cmd` shims can be altered by `cmd.exe`.** Native executables and direct argv are unaffected.

## Provider-specific

### Codex

- A natural live provider quota reset was not available in the current productization round. The controlled real-TUI quota E2E uses a local fake endpoint and is not presented as a live-provider proof.
- A still-open quota-blocked TUI remains `WAITING_FOR_USER` unless the gated idle handoff is enabled and all safety conditions hold.

### Claude Code

- A live post-quota continuation and completion were not verified in the reference environment. The installed OAuth session was expired. Exact argv and stream parsing are verified at zero cost.
- Live recovery requires an authenticated `claude` session owned by the user.
- **A first run in an untrusted folder stops at Claude's trust-folder menu.** That is correct provider behaviour, but it means automated identity capture cannot complete until a human accepts the folder. Trusted projects do not show it.
- Interactive TUI identity is captured from Claude's stream output. A plain interactive launch that never emits that stream keeps `sessionRef` empty, so automatic recovery is not armed.

### Gemini CLI

- Exact resume is listing-index based; UUID resume is not available in 0.70.0. The adapter injects a launch UUID (`--session-id`) and resolves that UUID to its unique list index before resuming; it never falls back to `latest`.
- A completed resume can remove the session from `--list-sessions`, so a second automatic resume may park.
- `--list-sessions` can block on summary generation under provider errors.
- Workspace trust is not bypassed. Headless use may need an explicit `--skip-trust` or environment setting.
- Free-tier request caps are small; production unattended use requires adequate quota.

### OpenCode

- A fresh TUI does not expose its `ses_…` ID. The supervisor does not list-and-guess.
- Exact resume argv is verified, but a live post-quota continuation was not run.
- From 2.x, `--session <id>` creates the session when the id is unknown, so a stale id can start a new conversation instead of failing.
- A Windows npm shim can shadow the binary; the adapter resolves known locations and otherwise needs `providers.opencode.bin`.

### Freebuff

- Freebuff has no headless mode and no launch-prompt argument. Automatic continuation only happens inside the open window: with `resume.allowPtyInjection`, the supervisor types the continuation after the free session ends and Freebuff starts the next session in the same chat. A closed window must be reopened manually with `freebuff --continue <chat-id>`.
- A chat id is the local chat directory name. It is read from Freebuff's own store, not from a structured event stream. The adapter binds a launch to exactly one new chat directory; if zero or several appear, the id stays unknown.
- Upstream `--continue` with an unknown id reopens the most recent chat. The adapter refuses such an id before any launch.
- No live free-session continuation was exercised in this environment. Quota detection is textual only, and multi-window recovery is not verified.

### Cursor CLI and Copilot CLI

- Adapters exist from official documentation. Neither CLI was installed in the reference environment.
- All runtime capabilities are `NOT VERIFIED`.
- Cursor editor GUI automation is out of scope.

### Aider and Goose

- Aider has no stable exact provider-session identity.
- Goose has no verified exact-session contract.
- Neither is advertised for automatic recovery.

## Database and concurrency

- **SQLite contention is bounded, not eliminated.** Writes use serialized `BEGIN IMMEDIATE` and a 5-second busy timeout. Sustained contention beyond that degrades the supervisor: it preserves the plan and holds continuations until writes recover.
- **Heartbeat writes are synchronous.** A contended write can block the tick for up to the busy timeout.
- **Foreign PID liveness is best-effort.** Own records use process-start tokens. A foreign live-looking but stale process may require operator review.
- **Hard power loss** relies on SQLite WAL recovery at the next open.
- **Archive never deletes provider history.** It removes history rows from active views and refuses sessions with a live process or active recovery plan.

## Desktop and packaging

- **The Windows installer is unsigned.** SmartScreen and endpoint protection may warn or quarantine a new binary. Release builds should be signed in CI.
- **Installation is per-user.** It does not install a Windows service or require elevation.
- **The Tauri build fails if the installed UI is running** (`Access is denied` on Windows). Quit the tray app before linking; do not stop the supervising daemon.
- **Desktop shell and UI assets are built, not shipped from source in this repository.** A clean clone must run `npm run ui:build` and the Tauri build.
- **No auto-updater.** Update by installing a new build over the existing one; the procedure is in [RELEASE.md](RELEASE.md#manual-update-procedure). User state lives outside the install directory and is preserved.

## Security boundaries

- A process running as the same OS user can read the local control token and state. This is the local-user trust boundary, not a defended multi-tenant boundary.
- Event rows can contain a bounded excerpt of provider output. Treat the state database and logs as project-sensitive.
- Provider permission-bypass flags supplied by the user are not blocked; they are warned about because they expand the agent's authority.
- The supervisor cannot see provider-internal tool execution. Handoff safety is therefore a conservative heuristic, not telemetry.

## Support claims

- Support is per capability. There is no universal "supported" badge.
- A controlled fake-endpoint test is never evidence of live-provider quota recovery.
- A skipped real-provider test is reported as skipped, not passed.

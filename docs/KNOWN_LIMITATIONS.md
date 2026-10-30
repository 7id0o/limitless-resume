# Known Limitations

Verified against: codex-cli 0.161.0 (resume path re-probed live on 0.163.0), Claude Code 2.1.263, Gemini CLI 0.53.1, Windows 11 (primary test environment), Node 22.19.

**Final stabilization round (2026-10-20) — database + lifecycle honesty:**

- **SQLite contention is bounded, not eliminated.** Every write runs in a serialized `BEGIN IMMEDIATE` transaction with a guaranteed rollback and a 5s busy timeout; under EXTREME sustained contention (another process holding the write lock beyond the busy window), a heartbeat fails with a CLASSIFIED busy error, the supervisor enters a degraded mode (no continuations launch, the existing recovery plan is preserved untouched), and supervision resumes automatically when the database frees. Heartbeats are synchronous (node:sqlite): a contended write waits up to 5s inside the call — that waiting does not crash anything, but it does block the tick while it runs.
- **PID-reuse fencing is asymmetric by OS limitation.** A supervisor protects its OWN record against PID reuse via process-start tokens. For a FOREIGN pid it relies on pid liveness + heartbeat freshness (a live-looking reused PID with a stale heartbeat may be adopted — a repair action, never a duplicate-supervisor race, because the whole claim is serialized inside one write transaction).
- **Interactive-to-headless transition is deliberately conservative.** If the original interactive agent process is still alive when a quota reset fires, the supervisor never starts a second agent on the same conversation — it parks with the exact pid and the exact manual command. The automatic chain resumes only after the interactive process exits by itself. We never silently kill an actively-working agent to force the transition.
  **Codex-specific:** while the original `codex` TUI process is STILL ALIVE, automatic interactive recovery is limited by design — the supervisor parks the session (`WAITING_FOR_USER`) instead of delivering `codex exec resume <id>` for that conversation, because another live process owns the conversation. Only after the TUI process exits does the wake deliver the exact-session `exec resume` continuation (or `limitless resume <id>` in the foreground). Manual workaround: exit the TUI, then `limitless resume <id>`; the parked session explains the exact pid and command.
- **A hard OS kill of the supervisor while the state DB write lock is held** can only be recovered by SQLite's own WAL recovery at the next open; the bounded-retention design (no destructive resets, ever) relies on it. `limitless doctor` reports — with repair actions — any state that a recovery process will pick up.

**Production-hardening round (2026-10-30) — crash/restart proof and exit-path honesty:**

- **Crash/restart recovery is now proven end-to-end, not just unit-simulated.** `tests/e2e/cli-lifecycle.test.ts` test 4 SIGKILLs a real CLI process while the session is `WAITING_FOR_RESET`; a NEW `SessionManager.recoverAndSupervise()` discovers the dead-owner session through the same `findOrphanable()` path the daemon uses, claims it, wakes it, resumes the EXACT provider conversation exactly once, and reaches `COMPLETED`. Residual: the test exercises the recovery path the daemon uses, not the daemon OS process itself, and a real post-reset turn under the daemon remains unobserved.
- **An agent exiting immediately after reporting quota can no longer strand a session in `RUNNING`.** If a wake is already planned, the plan is preserved and the scheduled resume proceeds; if not, the session parks `WAITING_FOR_USER` with a `recovery-failed` notification instead of pretending it is still running.
- **Events are persisted once.** `applyEvent` is the single sink for text, structured, interactive-accumulator and confirmation paths; the INFO throttle keeps its single append, so duplicate non-INFO event rows cannot be produced.
- **Still open:** interactive TUI exit `0` parks `WAITING_FOR_USER` (not `COMPLETED`); older Codex `thread/name/set` behavior and `codex --yolo resume` flag ordering are unproven; the exact-thread live probe exit code was not captured; three dev-only audit advisories remain (`vitest`/`@vitest/mocker`/`tinypool`).

**Live-verified during final hardening (2026-10-17):** Windows daemon autostart installs and removes cleanly without elevation (scheduled task attempted first; per-user Startup-folder script fallback); the Startup script demonstrably launches the daemon (verified `daemon: RUNNING`); `daemon install`/`uninstall` CLI commands exist alongside the setup-wizard question.

**Live-probed with user authorization (2026-10-18, zero billing):** the resume argv shapes for codex (`exec resume <id> <prompt> --json --skip-git-repo-check`, verified against live codex-cli 0.163.0) and claude (`-p --resume <id> --output-format=stream-json --verbose`, live 2.1.263, which returned the real `stream-json` result event at zero cost) were executed against the real CLIs with a fabricated session UUID and rejected at session resolution — proving parse/flag validity provably precedes billing. Gemini `--list-sessions` and the `exactIndexFromListing` parser were exercised on real machine state. Remaining honest gaps: the gemini numbered listing format is doc-validated (not yet captured from a live billable session), and the full real-quota recovery chain (exhaustion → wake → deliver → complete) remains mock-verified unless you run the `LIMITLESS_ALLOW_REAL=1` opt-in.

## Provider-level

1. **Gemini CLI session resumption is index-based.** `--resume` accepts `latest` or a list index, not a UUID, in 0.53.1. LIMITLESS RESUME supplies its own `--session-id <uuid>` at launch and resolves it against `--list-sessions` at wake time by **exact UUID match only**. The adapter now *throws* rather than defaulting to `latest`, so no code path can resume the newest conversation silently; if the mapping cannot be verified (deleted session, ambiguous listing), the supervisor parks the session and asks you. We also no longer pass `--skip-trust` (it would silently trust the workspace); a folder-trust prompt is classified as an approval prompt and parks the session. Users who explicitly want it can add `--skip-trust` themselves via `providers.gemini.adapterArgs`.
2. **Codex interactive resume is pick-by-id.** `codex exec resume <id>` works non-interactively; `codex resume <id>` rebuilds a TUI. Attaching to an *external, already-running* interactive TUI process is not attempted; it would require PTY injection into a process the supervisor did not launch (out of scope by design).
3. **Claude Code structured events** (`stream-json`) include `session_id` — captured. But Claude's textual reset times ("resets at 4:30 PM") lack timestamps of a timezone, so they are resolved under the local-clock assumption, always recorded in `resetBasis`/`assumption` for auditability.
4. **Provider text rules are version-coupled.** Wording changes in a provider update may weaken text detection temporarily; rewiring the ruleset is one file (`src/detect/rules.ts`), and structured-event detection takes precedence where providers offer it.
5. **Codex `queue` is exposed but unused by default.** `codex queue --thread <id>` was verified in help output, but it targets a live session; our default delivery (`exec resume`) works even when the process is gone, so it remains the primary path. Queue-based delivery is a config-level future enhancement.

## System-level

**Headless stdin is closed by design (2026-10-18 real-probe fix).** Codex `exec` and Claude `-p` read stdin to EOF whenever it is not a tty; headless pipe children get an EOF stdin so they start immediately. Residual: an interactive provider run still requires a PTY or a terminal writer — pipe fallback without node-pty degrades TUI fidelity only.

**Newline-stripped provider streams are repaired, not assumed away (2026-10-18 real-probe fix).** Windows pipe redirection coalesces codex `exec --json` output into one blob without newlines, gluing stderr text (including brace-bearing debug output) around JSON events. The supervisor now re-splits such blobs with a string-aware brace-matching walk; every recovered object is gated by strict JSON.parse, and the reset-time evidence at the message tail is always preserved (head+tail bounding). Residual: unknown-identity or unparsable segments are ignored exactly as a clean stream would ignore them — nothing is guessed from malformed input.

**Control plane (cancel/pause from any terminal, 2026-10-18).** `limitless cancel <id>` / `limitless pause <id>` no longer just write a DB row: they enqueue a pending request in SQLite (`control_requests`), the owning supervisor processes it on its tick and performs a **verified tree kill** (Windows `taskkill /T /F`; POSIX process-group `SIGTERM`→`SIGKILL` escalation guarded by PID start-time, so PID reuse cannot hit an innocent process), and the CLI only reports success when the owner returns "done" with the child confirmed reaped — an unanswered request times out and says so. PAUSED rearming never spawns a second child. Residual honest gaps: the "verified alive" check is best-effort liveness (no zombie handle), and a supervisor that is hard-killed by the OS cannot be reached at all, in which case cancel still permanently marks the row and reports the owner unreachable.

6. **Power loss stops waiting.** A supervisor cannot honor a wake time while the machine is off. On restart, sessions persist and resume at the next natural opportunity (the wake time is reloaded from state; a stale time resumes immediately).
7. **Daemon autostart is opt-in and two-tier.** `limitless daemon start` keeps supervision in one background process. `limitless daemon install` (or the setup wizard) installs login autostart *only with explicit consent*: a Windows scheduled task when the session is elevated, otherwise a per-user Startup-folder script (no admin rights needed — both verified live); systemd user unit on Linux; LaunchAgent on macOS. OS logout/shutdown still stops execution — a supervisor cannot honor wake times while the machine is logged off; wake times persist and are recovered on the next start.
8. **Windows `node-pty` build is environment-dependent.** The pipe fallback covers all core behavior without it (including interactive attach); visual TUI fidelity may drop slightly.

## Guarantee-level

9. **Exactly-once continuation delivery is unattainable** with current provider interfaces — in-flight continuations leave no transactional ack visible to a supervisor. The implementation therefore provides **at-most-once with reconciliation**: a continuation whose delivery cannot be confirmed is *never* automatically resent; the supervisor parks and asks you.
10. **Quota-avatar risk of a resumed first turn**: after wake, the first continuation is the first billable request — this is inherent to the feature request. The `requireVerifiedAvailability` gate defaults to true (never mid-unavailable), and the resume op is idempotent-by-ledger, but the provider cannot promise zero-cost probing.
11. **No automated migration between providers.** Stranded-on-provider-X tasks stay on provider X; implementing cross-provider migration is intentionally out of scope (spec §10).

## Prompt-transport honesty

Argument fidelity was fixed end-to-end (prompts with spaces/commas now reach the agent correctly; multiline prompts are passed as a single argv entry to the provider binary). Two residual notes:

- **Multiline prompts via `.cmd`/`.bat` shims can be mangled by cmd.exe itself** when the provider is installed via an npm shim. Real provider CLIs that are native executables (codex.exe, native node CLIs launched via node) receive multiline arguments intact. If a provider is shim-only and you need multiline initial prompts, use the provider's own stdin prompt or a config `adapterArgs` file reference.
- Quota detection on the interactive TUI path relies on literal wording; structured events from resumed sessions take precedence whenever a provider emits them.

## Integration-status honesty

Tier-2 agents (OpenCode, Aider, Copilot CLI, Cursor, Windsurf) are capability *declarations*, not integrations. `limitless providers` and `doctor` report them as `experimental`/`limited`/`unsupported` — none of them will pretend to be functional.

## Desktop UI + shell (2026-10-22)

- **The desktop shell binary is built by toolchain, not shipped in-repo.** `limitless ui` discovers `desktop/tauri/target/release/limitless-resume-ui.exe` and falls back to the browser when absent — on this dev machine AV regularly quarantines the fresh unsigned binary minutes after `cargo build --release`; production/release builds produce it in a fresh environment.
- **The browser UI trusts the loopback token exchange, not the browser.** `/auth?t=<nonce>` grants an HttpOnly cookie on 127.0.0.1 only; the long-lived token is never in a URL. Residual: any local process running as the SAME user can read the token file (this is a per-user trust boundary, identical to every local config/CLI secret).
- **Live settings apply only to fields the daemon shares by reference.** `stateFile` / background log dir / control-plane port changes take effect after a daemon restart (the PATCH response says so explicitly).

## Test coverage vs. real quota

The automated suite validates through mock provider processes. Real-CLI integration verifies installation, version probing, and documented resume syntax **without** triggering real quota exhaustion or billable requests (`LIMITLESS_ALLOW_REAL=1` is the documented manual opt-in for a user-authorized billable continuation check).

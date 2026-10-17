# Known Limitations

Verified against: codex-cli 0.161.0, Claude Code 2.1.263, Gemini CLI 0.53.1, Windows 11 (primary test environment), Node 22.19.

## Provider-level

1. **Gemini CLI session resumption is index-based.** `--resume` accepts `latest` or a list index, not a UUID, in 0.53.1. LIMITLESS RESUME supplies its own `--session-id <uuid>` at launch and resolves it against `--list-sessions` at wake time by **exact UUID match only**. If the mapping cannot be verified (deleted session, ambiguous listing), the supervisor parks the session and asks you — it will never silently resume the newest conversation.
2. **Codex interactive resume is pick-by-id.** `codex exec resume <id>` works non-interactively; `codex resume <id>` rebuilds a TUI. Attaching to an *external, already-running* interactive TUI process is not attempted; it would require PTY injection into a process the supervisor did not launch (out of scope by design).
3. **Claude Code structured events** (`stream-json`) include `session_id` — captured. But Claude's textual reset times ("resets at 4:30 PM") lack timestamps of a timezone, so they are resolved under the local-clock assumption, always recorded in `resetBasis`/`assumption` for auditability.
4. **Provider text rules are version-coupled.** Wording changes in a provider update may weaken text detection temporarily; rewiring the ruleset is one file (`src/detect/rules.ts`), and structured-event detection takes precedence where providers offer it.
5. **Codex `queue` is exposed but unused by default.** `codex queue --thread <id>` was verified in help output, but it targets a live session; our default delivery (`exec resume`) works even when the process is gone, so it remains the primary path. Queue-based delivery is a config-level future enhancement.

## System-level

6. **Power loss stops waiting.** A supervisor cannot honor a wake time while the machine is off. On restart, sessions persist and resume at the next natural opportunity (the wake time is reloaded from state; a stale time resumes immediately).
7. **Daemon autostart is opt-in and best-effort.** `limitless daemon start` keeps supervision in one background process, and `limitless setup` can install login autostart (Windows scheduled task / systemd user unit / LaunchAgent) *only with explicit consent*. OS logout/shutdown still stops execution — a supervisor cannot honor wake times while the machine is logged off; wake times persist and are recovered on the next start.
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

## Test coverage vs. real quota

The automated suite validates through mock provider processes. Real-CLI integration verifies installation, version probing, and documented resume syntax **without** triggering real quota exhaustion or billable requests (`LIMITLESS_ALLOW_REAL=1` is the documented manual opt-in for a user-authorized billable continuation check).

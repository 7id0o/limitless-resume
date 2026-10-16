# Known Limitations

Verified against: codex-cli 0.161.0, Claude Code 2.1.263, Gemini CLI 0.53.1, Windows 11 (primary test environment), Node 22.19.

## Provider-level

1. **Gemini CLI session resumption is index-based.** `--resume` accepts `latest` or a list index, not a UUID, in 0.53.1. LIMITLESS RESUME supplies its own `--session-id <uuid>` at launch and resolves it against `--list-sessions` at wake time. If the user deletes sessions meanwhile, the mapping degrades to `latest` and the supervisor warns rather than silently aiming at the wrong conversation.
2. **Codex interactive resume is pick-by-id.** `codex exec resume <id>` works non-interactively; `codex resume <id>` rebuilds a TUI. Attaching to an *external, already-running* interactive TUI process is not attempted; it would require PTY injection into a process the supervisor did not launch (out of scope by design).
3. **Claude Code structured events** (`stream-json`) include `session_id` — captured. But Claude's textual reset times ("resets at 4:30 PM") lack timestamps of a timezone, so they are resolved under the local-clock assumption, always recorded in `resetBasis`/`assumption` for auditability.
4. **Provider text rules are version-coupled.** Wording changes in a provider update may weaken text detection temporarily; rewiring the ruleset is one file (`src/detect/rules.ts`), and structured-event detection takes precedence where providers offer it.
5. **Codex `queue` is exposed but unused by default.** `codex queue --thread <id>` was verified in help output, but it targets a live session; our default delivery (`exec resume`) works even when the process is gone, so it remains the primary path. Queue-based delivery is a config-level future enhancement.

## System-level

6. **Power loss stops waiting.** A supervisor cannot honor a wake time while the machine is off. On restart, sessions persist and resume at the next natural opportunity (the wake time is reloaded from state; a stale time resumes immediately).
7. **Detach is process-level, not service-level.** `--detach` creates an OS-detached process. Surviving *logoff* (Windows service, systemd user unit, launchd) is specified in `docs/ARCHITECTURE.md` OS-integration notes but not installed automatically — a future milestone.
8. **Windows `node-pty` build is environment-dependent.** The pipe fallback covers all core behavior without it (including interactive attach); visual TUI fidelity may drop slightly.

## Guarantee-level

9. **Exactly-once continuation delivery is unattainable** with current provider interfaces — in-flight continuations leave no transactional ack visible to a supervisor. The implementation therefore provides **at-most-once with reconciliation**: a continuation whose delivery cannot be confirmed is *never* automatically resent; the supervisor parks and asks you.
10. **Quota-avatar risk of a resumed first turn**: after wake, the first continuation is the first billable request — this is inherent to the feature request. The `requireVerifiedAvailability` gate defaults to true (never mid-unavailable), and the resume op is idempotent-by-ledger, but the provider cannot promise zero-cost probing.
11. **No automated migration between providers.** Stranded-on-provider-X tasks stay on provider X; implementing cross-provider migration is intentionally out of scope (spec §10).

## Integration-status honesty

Tier-2 agents (OpenCode, Aider, Copilot CLI, Cursor, Windsurf) are capability *declarations*, not integrations. `limitless providers` and `doctor` report them as `experimental`/`limited`/`unsupported` — none of them will pretend to be functional.

## Test coverage vs. real quota

The automated suite validates through mock provider processes. Real-CLI integration verifies installation, version probing, and documented resume syntax **without** triggering real quota exhaustion or billable requests (`LIMITLESS_ALLOW_REAL=1` is the documented manual opt-in for a user-authorized billable continuation check).

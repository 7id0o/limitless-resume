# LIMITLESS RESUME

A local-first supervisor for **native interactive coding-agent CLIs** that **automatically resumes the same conversation after a genuine usage/rate limit resets** — legitimately, without bypassing provider restrictions, rotating accounts, or touching undocumented private endpoints.

> The purpose is *automatic continuity after legitimate quota availability returns* — not unlimited model access.

```powershell
limitless codex                     # native Codex TUI, supervised
limitless claude                    # native Claude Code TUI, supervised
limitless gemini                    # native Gemini CLI TUI, supervised
limitless opencode                  # native OpenCode TUI, supervised
limitless cursor                    # Cursor Agent CLI (adapter present; not installed here)
limitless copilot                   # GitHub Copilot CLI (adapter present; not installed here)

limitless codex --auto-resume -- --yolo   # opt in to unattended recovery; provider args preserved
```

`limitless <provider>` is the primary workflow. It opens the provider's real TUI in your terminal — colors, resize, raw input, slash commands, model selection, and approvals are the provider's own. Headless launches remain available as a secondary mode.

When the agent reports a genuine usage-limit interruption, LIMITLESS RESUME:

1. Records the exact session identity, workspace and interruption classification (persistently — it survives supervisor restarts).
2. Extracts the provider's stated reset time (structured event, ISO 8601, `Retry-After`, or provider wall-clock text) or falls back to a conservative bounded policy — it never invents a time.
3. Waits, consuming **zero provider quota**.
4. At the eligible time (plus a safety margin), verifies cancellation state, workspace continuity and retry budgets, records a durable resume-op, and resumes **the exact saved conversation** through the provider's documented CLI.
5. Repeats if quota interrupts again — within configured bounds.

---

## Requirements

- Node.js ≥ 22.13 (uses the built-in `node:sqlite`)
- Windows 10/11, Linux, or macOS (developed and tested on Windows 11; PTY via Node ConPTY through `node-pty`)
- One or more provider CLIs (all optional; detected at runtime):
  - OpenAI Codex CLI (verified against `0.161.0` and `0.163.0`)
  - Anthropic Claude Code (verified against `2.1.263`)
  - Google Gemini CLI (verified against `0.53.1`)
  - OpenCode (`1.19.6`: real session-id listing + exact `--session` argv verified; live post-quota turn not run)
  - Cursor CLI / GitHub Copilot CLI (adapters implemented from current docs; **NOT VERIFIED** because the CLIs are not installed here)

Capabilities are tracked separately per provider — see [docs/PROVIDERS.md](docs/PROVIDERS.md) or run `limitless providers`. An installed binary is never presented as verified recovery.

Live verification status (2026-11-05): Codex and Gemini post-reset daemon `COMPLETED` are live-proven. Gemini: the daemon woke a seeded session, resolved exact session `66d0bbb6-f409-4834-a392-8327b7604eb1`, delivered one `exec-resume` continuation (`resumeOpState=confirmed`), and completed on agent exit 0 (`--model gemini-2.5-flash`). Claude argv/`stream-json` handling is proven at zero cost, but a live resume requires an authenticated Claude login. OpenCode 1.19.6 exact session identity and `--session` resume argv are verified against the real CLI and a supervisor mock lifecycle; Cursor/Copilot adapters are implemented from current docs but are **NOT VERIFIED** because their CLIs are not installed here. No provider quota was spent in this round.

## Installation

```bash
git clone https://github.com/7id0o/limitless-resume.git limitless-resume
cd limitless-resume
npm install
npm run build
node bin/limitless.mjs doctor        # verify environment + provider probing
```

Optional global install:

```bash
npm link            # makes `limitless` available on PATH
limitless doctor
```

## Configuration

```bash
limitless config init              # writes ~/.limitless-resume/config.json
limitless config show
```

Key defaults (see `examples/limitless.config.json` for a full annotated example):

| Setting | Default | Meaning |
|---|---|---|
| `autoResume` | `false` | **Opt-in required** for unattended automatic resumption |
| `resumeSafetyMarginMs` | `120000` | Extra wait added after the provider's reset time |
| `retry.maxRetriesPerInterruption` | `3` | Resume attempts per interruption |
| `retry.maxUsageWindows` | `5` | Quota windows consumed per session |
| `maxUnattendedMs` | `86400000` | Hard cap on unattended operation per session |
| `resume.resume.delivery` | `exec-resume` | Non-injective delivery via provider CLI |
| `resume.allowPtyInjection` | `false` | PTY keystroke injection is a last resort, opt-in |
| `resume.handoffOpenTui` | `false` | Opt-in: after a verified quota-blocked TUI is idle for `handoffIdleMs`, end that process tree and reopen the **same** conversation. Never used for an active agent. |
| `resume.handoffIdleMs` | `60000` | Required quiet period before an idle TUI handoff (minimum 5s) |
| `manualOnly` / `dryRun` | `false` | Safe operation modes |

Automatic resumption requires **explicit opt-in**: either `autoResume: true` in config or the `--auto-resume` flag. Without it, the supervisor waits for you and says so.

## Usage

### Just run `limitless`

```bash
limitless          # guided launch: provider, workspace, optional task, resume options
limitless start    # same wizard, explicit command form
```

The wizard lists the providers it finds (with versions), validates the workspace, and asks only the decisions that matter: the initial task (blank to type it in the TUI), whether to resume automatically after a limit reset, whether to reopen the TUI at reset, and whether to bypass approvals/sandboxing. It then launches through the exact same verified `limitless run` path. With no interactive terminal it prints the equivalent `run` command instead of hanging.

### Supervise a native interactive session

```powershell
limitless codex                                      # native TUI in current dir
limitless claude --workspace C:\dev\api             # native TUI, no initial prompt required
limitless gemini -- my extra --flags                 # provider arguments forwarded verbatim
```

You interact with the agent normally; the supervisor watches the same child process and parks state across quota interruptions and exits. A normal TUI exit is **not** treated as completion or cancellation: the exact conversation is preserved for an explicit resume.

### Cancellation semantics

`CANCELLED` is written only when you explicitly cancel or stop (CLI command or the UI's explicit Cancel action), with the source and process outcome audited. Ctrl+C keeps the provider's own interrupt semantics. Closing the TUI, closing the desktop UI, a provider quota exit, and a daemon restart do not cancel the session. An interactive exit without an explicit cancel parks as `WAITING_FOR_USER` (or keeps its quota plan).

### Chat normally, continue automatically

Start an interactive session with no initial prompt, then let the supervisor take over when the provider limit hits:

```powershell
limitless codex --auto-resume -- --yolo
```

Windows PowerShell 5.1 consumes a bare `--` before it reaches the npm shim; quote it (`'--'`) or use `cmd /c`:

```powershell
limitless codex --auto-resume '--' --yolo
```

You get the normal Codex TUI. When a genuine usage-limit message appears, leave the TUI open and let the supervisor handle it, or exit it when convenient. If it stays open, the default behavior parks in `WAITING_FOR_USER` (“waiting for original TUI”) instead of starting a second agent on the same conversation. After that process exits, the supervisor waits for the reset and resumes the same thread automatically with its built-in continuation prompt — no message from you. With the explicit opt-in `resume.handoffOpenTui=true` (and `resume.reopenTui=true`), a quota-blocked TUI that has produced no output for the configured quiet period is tree-killed, verified dead, and the exact same conversation is reopened after the reset. This is a supervised handoff, not keystroke injection, and is never applied to an active agent. The window title stays live for the whole run — a 24h `HH:MM:SS` clock plus the reset time and resume countdown. The supervisor filters the agent's own OSC window-title sequences out of the forwarded stream, so the TUI can no longer overwrite that title (colors, hyperlinks and all other terminal output pass through untouched); while parked between TUI generations the same clock and countdown are also drawn as a single line on stderr. For the same view in a second terminal run `limitless status --watch <id>`.

Add `--reopen-tui` to reopen the provider TUI at reset time instead, so you can keep chatting in the same conversation:

```powershell
limitless codex --auto-resume --reopen-tui '--' --yolo
```

Keep the `limitless` process running. When the reset fires, the exited TUI is replaced by the resumed one; `Ctrl+C` while the TUI is live is forwarded to the agent, while `Ctrl+C` during the wait stops supervision. Reattach requires an identified conversation (Codex or Claude), `resume.reopenTui` enabled, and a working PTY; otherwise delivery falls back to the headless resume.

To avoid the separator entirely, put `--yolo` in `providers.codex.adapterArgs` in `~/.limitless-resume/config.json` and run `limitless codex --auto-resume`.

### Supervise headless

```bash
limitless run --provider codex --headless --prompt "build the report module"
```

### Background / detach

```bash
limitless codex --detach --prompt "refactor tests"
# the supervisor keeps running after your terminal closes (Windows: detached process); auto-resume is NOT force-enabled by detach — it follows your config
limitless sessions      # stays observable from anywhere
limitless status <id>
limitless daemon status # or hand supervision to the always-on daemon: limitless daemon start
```

### Everyday commands (preferred)

```bash
limitless setup                    # guided first-time setup (providers, config, autostart)
limitless                          # guided launch (same as `limitless start`)
limitless codex                    # launch + supervise Codex (same as run --provider codex)
limitless claude                   # launch + supervise Claude Code
limitless gemini                   # launch + supervise Gemini CLI
limitless opencode                 # launch + supervise OpenCode
limitless cursor                   # launch + supervise Cursor CLI (if installed)
limitless copilot                  # launch + supervise GitHub Copilot CLI (if installed)
limitless sessions                 # list all sessions
limitless status [id]              # full status (reset time, next wake, retries)
limitless status --watch [id]      # live 1s reset countdown in a second terminal (Ctrl+C to stop)
limitless dashboard                # interactive terminal dashboard (viewer — quitting it never stops supervision)
```

### Desktop UI (dashboard web app)

```bash
limitless ui    # opens the control center: native shell (see below), else the default browser
limitless ui --web   # force the browser UI
limitless ui --minimized   # launch the desktop shell minimized to the system tray
```

The UI is a small Preact bundle served ONLY on 127.0.0.1 by the control plane inside the owning daemon process. It is a companion to the native terminal, not a replacement. Features: live status/readiness labels, a session table with pause/resume/explicit-cancel controls, a detail view (events, audit trail, log tail, **Open project folder**, **Copy reconnect command**), a native launcher (**provider → project → open terminal**, no initial prompt required), optional headless mode, live-editable settings, and a diagnostics card showing daemon PID/executable/version, DB path, config path, profile, total persisted sessions, UI port, and DB health. Live updates arrive over an SSE change feed (`/api/stream`) — the UI never polls.

Authentication: `limitless ui` performs the one-time handoff (60-second nonce) against the loopback control plane; the webview exchange is `/auth?t=<nonce> → HttpOnly cookie`. The long-lived token is never placed on a command line, link or URL, and cross-origin/DNS-rebinding requests are refused.

The native shell lives in `desktop/tauri` (Tauri 2): single instance, tray icon with Show/Quit, close-to-tray, and passing `--ctl-port/--handoff-nonce/--minimized`. `limitless ui` discovers the cargo output (`desktop/tauri/src-tauri/target/release/limitless-resume-ui.exe`), an installed copy, or `LIMITLESS_UI_EXE`; otherwise it falls back to the browser (`ui.controlPlane.webFallback`). Closing the shell NEVER stops supervision; supervision lives in the daemon.

```bash
# Build the Windows installer (product + exe version 0.1.1, per-user NSIS):
cd desktop/tauri && npx --yes @tauri-apps/cli@2 build
# → src-tauri/target/release/limitless-resume-ui.exe
# → src-tauri/target/release/bundle/nsis/Limitless Resume UI_0.1.1_x64-setup.exe
```

The installer is unsigned: Windows SmartScreen/endpoint protection may warn, and some AV engines quarantine a freshly built binary. Release builds should be signed; never disable AV to work around it (see `docs/KNOWN_LIMITATIONS.md`).

The UI distinguishes the facts that are easy to confuse: **agent running**, **auto-recovery ready**, **waiting for provider quota**, **waiting for the original TUI to exit**, **needs authentication/approval**, and **unrecoverable without user action**. A waiting session missing its conversation id, with auto-resume off, manual-only, or dry-run is shown as **not armed with the reason** — it never pretends recovery is ready. The sidebar/Overview also report state-database health, total persisted sessions and the exact profile/database in use; a non-default profile is labeled unmistakably.

```bash
limitless pause <id>               # pause supervision (wake timer cancelled)
limitless resume <id>              # manually resume supervision now (stays supervised)
limitless stop <id>                # stop/cancel a session (alias of cancel)
limitless cancel <id>              # cancel permanently
limitless logs <id>                # structured event history
limitless doctor                   # environment + provider diagnostics
limitless test --mock              # run the mock e2e suite (no quota used; dev checkout only)

# Background supervisor lifecycle (survives terminal close; restores persisted sessions):
limitless daemon start             # start + restore orphaned sessions (idempotent, race-safe)
limitless daemon status            # running? pid + how identity was verified, or why not
limitless daemon stop              # stop (all wake times stay persisted)
limitless daemon restart
# The pid file is identity-fenced (pid + process start time + instance id + heartbeat).
# A recycled PID is never reported as the daemon and is NEVER killed; concurrent
# `daemon start` calls elect exactly one daemon.
```

### Exact examples per provider

```bash
# Codex — exact-session preservation (never blindly resumes --last when an id exists):
limitless run --provider codex
# Resume machinery used internally: codex exec resume <session-id> "<continuation>" --json
#                                     codex exec --json (fresh non-interactive)
#                                     codex queue --thread <id> --message <text> (live queueing, when enabled)

# Claude Code (live resume requires an authenticated `claude` login):
limitless run --provider claude
# Resume machinery used internally: claude -p --resume <session-id> --output-format=stream-json "<continuation>"
#                                     claude --resume <session-id>   (interactive)

# Gemini CLI (sessions tracked via our injected --session-id UUID):
limitless run --provider gemini
# Resume machinery used internally: gemini --list-sessions → exact UUID→index resolution → gemini --resume <idx> -p "<continuation>"
# Headless/daemon runs need the workspace trusted: add "--skip-trust" via providers.gemini.adapterArgs
# (or set GEMINI_CLI_TRUST_WORKSPACE=true in the daemon environment). Free-tier quota is low-volume;
# expect the supervisor to park honestly when the account's daily request cap is exhausted.
```

### Retaining the original task

The original task reference (your prompt or its hash) and the workspace path are persisted with the session; every continuation re-anchors to the same workspace directory. For **headless/detached** runs the full prompt is also persisted locally (SQLite, your machine) so a computer restart can re-deliver the task; interactive sessions keep it in memory only. Continuations are delivered to the **exact session id** captured from the provider's own stream — never "latest"; if identity cannot be verified (Gemini), the supervisor parks and asks you instead of resuming a possibly-wrong conversation.

## How the classification works

The supervisor distinguishes (spec §5):

| Category | Behavior |
|---|---|
| A — Subscription quota exhausted | Wait for the provider's stated reset (or conservative policy if none given) |
| B — Transient API rate limit | Honor `Retry-After`, else bounded exponential backoff |
| C — Network interruption | Note it; the agent usually self-recovers |
| D — Authentication expired | Pause; **you** must authenticate |
| E — Billing / credits | Pause; **you** must intervene |
| F — Context window exhausted | Pause; provider-side context management is not overridden |
| G — Manual approval required | Pause; the supervisor **never approves** anything |
| H — Normal completion | Mark COMPLETED; no continuation is sent |
| I — Unknown | Record and park — never blindly "continue" |

Machine-readable provider events take precedence over text; text confidence below `0.75` never triggers automatic resumption.

## State & safety

- SQLite persistence (`~/.limitless-resume/state.db`) with transactional writes and WAL
- One active supervisor **owner** per session (pid + hostname + heartbeat + liveness) — a restart cannot double-resume
- Durable **resume-op ledger**: `committed → sent-unconfirmed → confirmed` — a continuation whose delivery could not be confirmed is **never resent automatically**; the session parks for you instead
- Workspace fingerprinting (git HEAD/diff status, top-level entries) detects external changes while waiting and pauses recovery when continuity would be unsafe

## What this tool will never do

- Bypass subscription limits or rotate accounts to evade them
- Touch credentials, subscription/billing settings, or provider auth state
- Approve tool actions on your behalf
- Send continuation prompts while quota may not have returned
- Inject text into unrelated windows or unlock dangerous permission modes

See `docs/SECURITY.md` for the full model.

## Testing

```bash
npm test                # 413 active tests pass; 18 optional/real-CLI checks honestly SKIPPED
limitless test --mock   # same via the CLI
LIMITLESS_ALLOW_REAL=1  # opt-in for billed real-provider checks; not required for the mock suite
```

Mock suite covers the full recovery matrix (normal completion, exact reset timestamps, unknown reset times, persistent quota, killed children, supervisor restarts, multi-provider isolation, auth/approval parking, duplicate-delivery uncertainty, external workspace changes, accelerated multi-hour waits, CLI version drift).

## Repository layout

```
src/
  core/         types, FSM, injectable clock
  detect/       versioned rules + classifier
  providers/    codex / claude / gemini / opencode / cursor / copilot adapters,
                capability matrix, tier-2 declarations
  supervisor/   session FSM engine, process/pty handling, multi-session manager
  resume/       at-most-once resume coordinator
  scheduler/    single-wake scheduler
  persist/      SQLite store (node:sqlite)
  time/         reset-time parser
  config/       zod-validated config
  notify/       terminal + native notifications
  logging/      structured logger
  dashboard/    terminal dashboard
  cli/          commander CLI
mocks/          provider simulators for the test matrix
tests/
  unit/         parser, classifier, FSM, store, scheduler, coordinator
  e2e/          15-scenario mock recovery matrix
  integration/  real-CLI checks (no auth/billing required)
docs/           architecture, user guide, security, troubleshooting, limitations
```

## Known limitations

See `docs/KNOWN_LIMITATIONS.md`. Highlights: Gemini resumption relies on `--resume latest|<index>` (uuid-level resume not documented by 0.53.1), and Gemini 0.53.1 can remove a session from `--list-sessions` after a completed resume, so a second automatic resume may park for the user; Gemini free-tier quota is low-volume; interactive-resume reattach for Codex TUI requires user presence; a live Claude resume requires an authenticated login; exact-once delivery of continuations is genuinely unattainable — the supervisor implements confirmed at-most-once plus explicit reconciliation instead.

## License

MIT (project-local code). Provider CLIs remain subject to their vendors' terms; this tool respects them.

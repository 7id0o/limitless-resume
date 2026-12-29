# LIMITLESS RESUME

**Keep the conversation. Survive the quota window.**

LIMITLESS RESUME is a local-first supervisor for native coding-agent terminals. It watches an agent you already use, recognises a genuine usage-limit interruption, waits for availability to return, and continues the **same provider conversation** through the provider's documented CLI.

It does not bypass quotas, rotate accounts, read credentials, approve tools, or claim that every provider has the same recovery guarantees.

```bash
limitless codex                 # native Codex TUI, supervised
limitless claude                # native Claude Code TUI, supervised
limitless gemini                # native Gemini CLI TUI, supervised
limitless opencode              # native OpenCode TUI, supervised
limitless cursor                # Cursor CLI, when installed
limitless copilot               # GitHub Copilot CLI, when installed
limitless freebuff              # Freebuff TUI, supervised
```

`limitless <provider>` opens the provider's real terminal — colours, resizing, raw input, slash commands, model selection and approval prompts are the provider's own. Supervision happens beside it.

Put `limitless` in front of a provider command to forward the provider's arguments:

```bash
limitless codex --yolo --no-daemon resume 01a2163b-e3cf-79d1-8cd6-206802e16aaf
limitless claude --dangerously-skip-permissions
limitless gemini --model gemini-2.5-pro
```

Any argument Limitless does not own is forwarded as a separate argv value. Once the agent arguments start, all remaining tokens — including `-p` or `--config` — go to the agent verbatim. Limitless launch flags (`--headless`, `--detach`, `--workspace`, `--prompt`, `--budget-ms`) are read when they come before the agent arguments, and `--auto-resume` still works in this form. Put `--config` and `--state-file` before the provider name.

To start every new window with its own continuation message, open the session in the desktop UI and use **Change for this window**.

The desktop companion is a viewer, not a second supervisor:

```bash
limitless ui
```

Run this command after you install the desktop shell. The Start Menu shortcut alone cannot sign in, so it shows a page that asks for this command.

![LIMITLESS RESUME overview](docs/screenshots/overview-dark.png)

<sub>Captured from an isolated demo profile with seeded sessions and mock provider binaries. Screens: [dark](docs/screenshots/overview-dark.png) · [light](docs/screenshots/overview-light.png) · [compact](docs/screenshots/overview-compact.png) · [sessions](docs/screenshots/sessions.png) · [session detail](docs/screenshots/session-detail.png) · [activity](docs/screenshots/activity.png) · [diagnostics](docs/screenshots/diagnostics.png) · [launcher](docs/screenshots/launcher.png) · [providers](docs/screenshots/providers.png) · [settings](docs/screenshots/settings.png)</sub>

---

## The problem

Coding agents are useful for long tasks, but a quota window ends the run. Restarting with `--continue` is unsafe: it may pick the wrong conversation, duplicate an agent, or lose the thread entirely.

LIMITLESS RESUME persists the exact conversation identity and a durable wake plan. While waiting it makes **zero provider requests**. When the provider says work may resume, the supervisor re-validates the plan and continues that one conversation — never "the latest" and never a second agent while the first still owns the thread.

## What actually happens

1. **Observe** — the provider stream is classified. Structured events outrank text; low-confidence guesses never trigger action.
2. **Persist** — the session, exact conversation ID, workspace, reset evidence and recovery plan are written to SQLite before any continuation.
3. **Wait** — a single local timer. No polling, no provider traffic, no quota consumed.
4. **Re-validate** — ownership, cancellation, workspace continuity, retry/window/runtime budgets and the delivery policy are checked again.
5. **Continue** — the exact conversation is resumed through the provider's documented command. A durable resume-op ledger makes delivery at-most-once: an unconfirmed send is never silently repeated.
6. **Stop on blockers** — authentication, billing, approvals, ambiguous identity, context limits and exhausted budgets park the session for a human.

A provider reset timestamp is used when the provider supplied one. When it did not, a bounded check may be scheduled and is labelled **estimated** — never presented as a provider-confirmed reset.

## Safety boundaries

- **No quota bypass.** Waiting consumes nothing.
- **No account rotation.** One session, one provider identity.
- **No credential access.** Authentication belongs to the provider CLI.
- **No automatic approvals.** Permission prompts wait for you.
- **No dangerous flags added.** User-supplied provider arguments are forwarded as separate argv values, never through a shell.
- **No duplicate agents.** A live process that owns the conversation is not raced.
- **No blind keystrokes.** Typing into an open agent window happens only after verified quota evidence, only into a window this supervisor owns, and only when the agent has stopped producing output.
- **No telemetry.** The daemon binds to loopback only.

See [docs/SECURITY.md](docs/SECURITY.md) for the threat model and data inventory.

## Provider reality

Support is tracked per capability. An executable on `PATH` is not evidence that exact-conversation recovery works.

| Provider | Native TUI | Exact ID | Exact resume | Honest status |
|---|---|---|---|---|
| Codex CLI | Yes | Yes | Yes | Strongest path; controlled real-TUI quota E2E and live daemon continuations |
| Gemini CLI | Yes | Yes | Index-based | Live post-reset daemon `COMPLETED`; a session can disappear from the listing after resume |
| Claude Code | Yes | Yes | Yes | Argv and stream-json verified at zero cost; live post-quota completion **not verified here** |
| OpenCode | Yes | Headless only | Yes | Identity and argv verified; live post-quota turn not exercised |
| Cursor CLI | Yes | Documented | Documented | **Not verified** — CLI not installed in the reference environment |
| Copilot CLI | Yes | Supplied UUID | Documented | **Not verified** — CLI not installed in the reference environment |
| Freebuff | Yes | Local chat id | Interactive only | Auto-continues in the open window after the free session ends; no headless mode |

Full matrix, evidence and adapter commands: [docs/PROVIDERS.md](docs/PROVIDERS.md), or run `limitless providers`.

> The current release does **not** claim universal, natural live-provider quota recovery. Controlled tests and available live evidence are labelled separately in [docs/TESTING.md](docs/TESTING.md).

## Requirements

- Node.js **≥ 22.13** (uses the built-in `node:sqlite`)
- Windows 10/11, Linux, or macOS
- At least one supported provider CLI, installed and authenticated by you

The optional `node-pty` dependency gives full terminal fidelity. Without it, a pipe fallback keeps core supervision working.

## Install

```bash
git clone https://github.com/7id0o/limitless-resume.git
cd limitless-resume
npm ci
npm run build
node bin/limitless.mjs doctor
```

Make `limitless` available globally:

```bash
npm link
limitless doctor
```

Or install the packed package:

```bash
npm pack
npm install -g ./limitless-resume-1.0.0.tgz
```

## Start supervising

Native interactive session, no initial prompt:

```bash
cd path/to/project
limitless codex
```

Automatic continuation is **on by default**. `--auto-resume` still works, but you no longer need it:

```bash
limitless codex
```

`limitless config init` also offers login autostart, with **Yes** as the default answer, so the supervisor starts again after a reboot.

To watch the session, open the dashboard in a second terminal:

```bash
limitless ui
```

Pass provider arguments directly after the provider name:

```bash
limitless codex --auto-resume --model gpt-5.2
limitless codex --auto-resume --yolo --no-daemon resume 01a2163b-e3cf-79d1-8cd6-206802e16aaf
```

The older `--` separator still works. Windows PowerShell 5.1 can consume a bare `--`; quote it:

```powershell
limitless codex --auto-resume '--' --model gpt-5.2
```

Headless task:

```bash
limitless run --provider codex --headless --prompt "migrate the billing module"
```

Keep supervision alive after the terminal closes:

```bash
limitless codex --detach --prompt "refactor the test fixtures"
limitless daemon start
```

Closing a terminal, closing the desktop app, a quota exit, or a daemon restart does **not** cancel a session. Only an explicit cancel marks it terminal.

## Pause, resume, cancel

| Action | Meaning |
|---|---|
| **Pause / Stop supervision** | Stop the supervised process and cancel the current wake timer. The session remains resumable. |
| **Resume** | Re-enter supervision now for the same conversation. |
| **Cancel** | Explicitly terminate the supervised process tree and mark the session `CANCELLED`. The provider's own conversation history still exists. |
| **Archive** | Remove a finished row from active views. Nothing is deleted; live recovery plans are refused. |

```bash
limitless pause <id>
limitless resume <id>
limitless cancel <id>
```

Archive is available from the desktop UI for finished history rows; it is not a CLI deletion command.

## Desktop control centre

```bash
limitless ui              # native shell when built, browser fallback otherwise
limitless ui --web        # force browser
limitless ui --minimized  # start in the system tray
```

The UI includes:

- live session overview with verified process state and recovery readiness;
- searchable, filterable sessions and safe multi-select archive;
- session detail with reset evidence, resume ledger, audit trail, bounded log tail, project folder access and a per-window continuation message;
- a default continuation message for new windows, with a per-window message that takes priority;
- launcher flow: **provider → project → open native terminal**, with no required initial prompt;
- optional headless task mode with a runtime budget;
- grouped settings for recovery, handoff, launch defaults, notifications, theme and advanced safety;
- provider capability detail that distinguishes *installed* from *verified*.

It is served only on `127.0.0.1` by the owning daemon. Authentication is a one-time 60-second nonce exchanged for an HttpOnly cookie; the long-lived token is never placed in a URL. Daemon-side changes arrive instantly over Server-Sent Events; a 5-second reconciliation fetch also picks up state written by native-terminal supervisors, which run outside the daemon process.

The Tauri shell lives in [`desktop/tauri`](desktop/tauri). It is single-instance, starts in the tray, and closing it never stops the daemon.

### Build the Windows installer

```bash
cd desktop/tauri
npx --yes @tauri-apps/cli@2 build
```

Outputs:

```
desktop/tauri/src-tauri/target/release/limitless-resume-ui.exe
desktop/tauri/src-tauri/target/release/bundle/nsis/Limitless Resume UI_1.0.0_x64-setup.exe
```

The installer is per-user and **unsigned** in this repository. SmartScreen or endpoint protection may warn. Release builds should be signed in CI; never disable security software to work around a warning.

Start the dashboard with `limitless ui`, not with the Start Menu shortcut. The shortcut starts the viewer alone and has no dashboard to show; it displays the command to run.

See [docs/RELEASE.md](docs/RELEASE.md).

## Configuration

```bash
limitless config init
limitless config show
```

The file lives at `~/.limitless-resume/config.json`. Important defaults:

| Setting | Default | Meaning |
|---|---|---|
| `autoResume` | `true` | Continue the same conversation after a quota reset. Set it to `false` to resume by hand. |
| `resume.allowPtyInjection` | `true` | Type the continuation into an agent window that is still open. Set it to `false` to continue only after the window closes. |
| `manualOnly` | `false` | Force every recovery to wait for a human |
| `dryRun` | `false` | Compute and log a plan without delivering it |
| `resumeSafetyMarginMs` | `0` | Optional extra margin before the stated reset time; advanced use only |
| `postResetExtraDelayMs` | `60000` | Wait before sending the continuation after the reset; default one minute |
| `retry.maxRetriesPerInterruption` | `3` | Continuations allowed per interruption |
| `retry.maxUsageWindows` | `5` | Quota windows allowed per session |
| `maxUnattendedMs` | `259200000` | Standard per-session local supervision cap (72h). Reset-aware within the cap at the first quota wait; never extended silently. |
| `unattendedRecoveryWindowMs` | `21600000` | Local time reserved after the provider-safe wake for one governed recovery (6h). Not a provider deadline. |
| `unattendedExtendedMaxMs` | `0` | Explicit opt-in long-running local cap (0 = disabled; maximum 30 days) |
| `retry.autoResumeWithoutReset` | `true` | Permit bounded estimated checks when no timestamp exists |
| `resume.reopenTui` | `false` | Reopen the provider TUI after a reset |
| `resume.handoffOpenTui` | `false` | Opt-in safe handoff for a verified idle, quota-blocked TUI |
| `resume.handoffIdleMs` | `60000` | Required quiet period before handoff (minimum 5s) |
| `resume.allowPtyInjection` | `true` | Type the continuation into an agent window that is still open; never used for approvals |
| `resume.continuationMessage` | `""` | Default message after a reset; empty uses the provider default (`Continue` for an open TUI). A per-window message set in the UI takes priority. |
| `defaults.provider` | `codex` | Launcher prefill only |
| `defaults.workspace` | `""` | Launcher prefill only |
| `defaults.mode` | `native` | `native` or `unattended` |

A UI-saved setting is validated by the daemon schema and written to the same file. It does not start an agent.

## Everyday commands

```bash
limitless setup                 # guided first-time setup
limitless                       # guided launch
limitless sessions              # list sessions
limitless status [id]           # recovery detail
limitless status --watch [id]   # live countdown in a second terminal
limitless dashboard             # terminal dashboard (viewer)
limitless logs <id>             # structured event history
limitless doctor                # environment and provider diagnostics
limitless providers             # exact capability matrix
limitless daemon start
limitless daemon status
limitless daemon stop
limitless ui
```

`sessions`, `status`, `providers` and `doctor` accept `--json` for scripts and agents. The output has a fixed shape (`{"sessions": [...]}`, `{"providers": [...], "tier2": [...]}`) and leaves stored argv, the task prompt and the continuation message out. `limitless diagnostics` emits the sanitized support bundle as JSON.

## Architecture in one minute

```
CLI / daemon / Tauri UI
        │
        ▼
 SessionManager ─── owns at most one supervisor per session
        │
        ▼
 SessionSupervisor ─┬─ AgentProcess (PTY or pipes)
                    ├─ Classifier (structured > headers > text)
                    ├─ Reset-time parser
                    ├─ Scheduler (one durable wake)
                    └─ ResumeCoordinator (committed → sent → confirmed)
        │
        ▼
 SQLite (WAL): sessions · events · resume_ops · audit · ownership · control_requests
```

The native terminal remains the primary interface. The daemon is the only authority; the desktop window is replaceable and never owns a child process.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the crash protocol and module contracts.

## Documentation

| Document | Contents |
|---|---|
| [User guide](docs/USER_GUIDE.md) | Every workflow, with real commands |
| [Providers](docs/PROVIDERS.md) | Capability matrix and adapter commands |
| [FAQ](docs/FAQ.md) | 32 direct answers |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Real failure signatures and safe repairs |
| [Security](docs/SECURITY.md) | Boundaries, threat model, local data |
| [Architecture](docs/ARCHITECTURE.md) | Processes, state, persistence, crash recovery |
| [Development](docs/DEVELOPMENT.md) | Repository layout, UI build, conventions |
| [Testing](docs/TESTING.md) | Suites, skips, live-test policy, evidence |
| [Release](docs/RELEASE.md) | Installer, signing, CI, checksums |
| [Known limitations](docs/KNOWN_LIMITATIONS.md) | What is deliberately not claimed |
| [Performance](docs/PERFORMANCE.md) | Measured numbers and method |

## Testing

```bash
npm test
npm run typecheck
npm run ui:typecheck
npm run ui:build
```

The mock matrix exercises quota classification, exact-session resumption, crash/restart reconciliation, retry bounds, workspace continuity and multi-provider isolation. Tests that require an installed, authenticated provider skip with a reason. Billed live checks require explicit opt-in.

`LIMITLESS_ALLOW_REAL=1` enables manual real-provider checks; it is never required for CI.

See [docs/TESTING.md](docs/TESTING.md) for the split between controlled and live evidence.

## Known limitations, briefly

- A quota reset without a provider timestamp can only be **estimated**.
- A live TUI that still owns a conversation is not safely convertible into an in-process continuation. Exit it, or explicitly enable the gated idle handoff.
- Gemini's exact resume is index-based and can become unresolvable after a completed resume.
- Claude live post-quota completion is not verified in the reference environment.
- Cursor and Copilot adapters are documented, not live-verified here.
- Exactly-once delivery is unattainable with current provider interfaces; the implementation guarantees at-most-once plus reconciliation.
- The desktop installer is unsigned.
- A supervisor cannot honour wake times while the machine is powered off.

Full list: [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md).

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), follow the [Code of Conduct](CODE_OF_CONDUCT.md), and never include credentials, provider transcripts or personal paths in a report.

Security reports: [SECURITY.md](SECURITY.md).

## License

MIT for this project's code. Provider CLIs remain subject to their vendors' terms. LIMITLESS RESUME is not affiliated with OpenAI, Anthropic, Google, OpenCode, Cursor, or GitHub.

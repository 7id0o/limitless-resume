# User Guide

## Scenario 1: Codex hits its limit mid-task

```bash
cd path/to/project
limitless run --provider codex --prompt "build the invoice module"
```

Work normally in the TUI. When Codex prints *"You've hit your usage limit… limit resets at 4:30 PM"*:

1. LIMITLESS RESUME records the classification (`QUOTA_EXHAUSTED`, confidence ~0.95), the reset time.
2. The console prints `next attempt at 04:32PM local (in 2h 3m)` (your `resumeSafetyMarginMs` added).
3. Under supervision, kill the terminal, reboot Windows, or walk away — nothing is sent while waiting; zero quota is consumed.
4. At the wake time the supervisor verifies the workspace, resumes via `codex exec resume <original-session-id>` and lets Codex continue the *same* conversation.
5. If the task completes — session marked `COMPLETED`, and the supervisor disengages. No stray "continue" is ever sent to an already-finished agent.

## Scenario 1b: Chat first, continue automatically

If you want your normal interactive Codex chat without an initial prompt:

```bash
limitless codex --auto-resume
```

To pass provider flags such as `--yolo`:

```powershell
limitless codex --auto-resume '--' --yolo
```

On Windows PowerShell 5.1, the npm shim drops a bare `--`; quoting it (`'--'`) or using `cmd /c "..."` preserves it. Alternatively, set `providers.codex.adapterArgs: ["--yolo"]` in config and run `limitless codex --auto-resume`.

Chat normally. When the limit message appears, exit the TUI (`Ctrl+C` twice or `/quit`). The supervisor will not start a second agent while the TUI is alive; once it exits, the reset-time wake resumes the same thread with the built-in continuation prompt. By default it resumes headlessly.

## Scenario 1c: Reopen the TUI when the resume fires

Pass `--reopen-tui` to bring the provider TUI back at reset time instead of running the continuation headlessly:

```powershell
limitless codex --auto-resume --reopen-tui '--' --yolo
```

Keep the `limitless` process running. When the reset fires, the TUI you exited is replaced by the resumed one, already continuing the same conversation. While the reopened TUI is live, `Ctrl+C` is forwarded to the agent; while the supervisor is waiting, `Ctrl+C` stops it. The same config key is available as `"resume": { "reopenTui": true }`.

Reattach needs an identified conversation (Codex/Claude), the opt-in flag/config, and a working PTY. If any is missing — Gemini cannot resume by id here, the session id was not captured, or PTY creation fails — delivery falls back to the normal headless resume and the CLI exits with instructions instead of opening a second agent.

## Scenario 2: The CLI dies when the quota hits

The supervisor keeps the persisted session state. After the wait it still resumes by session id — the provider's CLI (not a live process) rebuilds the conversation.

## Scenario 3: You want control first

Leave `autoResume: false` (default). Sessions that hit a limit simply settle into `WAITING_FOR_USER`:

```bash
limitless resume <session-id>     # resume supervision manually
limitless cancel <session-id>     # abandon
```

## Scenario 4: Overnight autonomous continuation

```bash
limitless run --provider claude --detach --budget-ms 28800000 --prompt "migrate the ORM layer"
```

`--budget-ms` caps unattended operation (8h here). You stay notified; the budget expiring pauses the session instead of churning retries.

## Scenario 5: Mixed providers in parallel

Each session carries its own adapter, wake timer, retry budget, and ledger. Combine freely:

```bash
limitless run --provider codex  --detach --workspace ~/api    --prompt "…" &
limitless run --provider claude --detach --workspace ~/web    --prompt "…" &
limitless run --provider gemini --detach --workspace ~/infra  --prompt "…" &
limitless dashboard
```

## Provider notes (live-verified 2026-11-05)

- **Codex:** the post-reset daemon path is live-proven through `COMPLETED` (exact-thread `codex exec resume`). Interactive TUI recovery still requires the original TUI process to exit first.
- **Gemini:** the post-reset daemon path is live-proven through `COMPLETED` (exact-session `--resume <index> -p ...`, one confirmed resume op, agent exit 0). Headless/daemon runs need the workspace trusted: add `"--skip-trust"` to `providers.gemini.adapterArgs` (or set `GEMINI_CLI_TRUST_WORKSPACE=true` in the daemon environment). Free-tier quota is low-volume: default routing hit `gemini-3.1-pro` (0 free-tier requests), and the tested `gemini-3.6-flash` path allows 20 requests/day; the successful 2026-11-05 daemon proof used `--model gemini-2.5-flash`. When exhausted, the supervisor parks honestly. Gemini 0.53.1 can also make a session disappear from `--list-sessions` after a completed resume, so a second automatic resume may ask for you instead of guessing `latest`.
- **Claude:** argv and `stream-json` parsing are verified, but a live resume requires an authenticated Claude Code login. If `claude -p` reports `authentication_failed`, run `claude` interactively once and complete the login, then retry.

## Notifications

Terminal notices always fire. Native notifications (Windows balloon / macOS notification / Linux `notify-send`) can be enabled via `notifications.native: true`.

## Understanding the dashboard

```
LIMITLESS RESUME — supervision dashboard
| # | Agent | Session | Status | Next action | Retries |
|---|-------|---------|--------|--------------|---------|
| 1 | OpenAI Codex CLI | a1b2c3d4 | WAITING_FOR_RESET | resume at 04:32PM (in 1h 58m) | 1 |
```

Keys: `1..9` select session · `p` pause · `r` resume · `c` cancel · `l` logs · `d` diagnostics · `q` quit.

## Choosing a provider

`limitless providers` prints the capability matrix. The short version:

| Provider | Use it for | Caveat |
|---|---|---|
| Codex | Full interactive/headless supervision with exact-thread recovery | A live quota-blocked TUI must exit before automatic recovery |
| Claude Code | Exact `--resume` sessions, headless or TUI | Live post-quota continuation is not verified on this machine (expired login) |
| Gemini CLI | Headless and TUI, exact session via listing index | UUID resume is unavailable; `latest` is never used |
| OpenCode | Headless runs with exact `ses_…` identity | A fresh TUI exposes no id; live post-quota run not exercised |
| Cursor / Copilot | Adapters exist for their documented CLIs | Not installed here: status is NOT VERIFIED, not “supported” |

Provider status is deliberately per capability. An installed binary alone never means automatic recovery is proven.

## Desktop app (optional)

```bash
limitless ui              # opens the tray shell when built/installed, else the browser
limitless ui --minimized  # start in the system tray
limitless ui --web        # always use the browser
```

Build/install the Windows app:

```bash
cd desktop/tauri && npx --yes @tauri-apps/cli@2 build
# installer: src-tauri/target/release/bundle/nsis/Limitless Resume UI_0.1.1_x64-setup.exe
```

The installer is per-user and unsigned (SmartScreen may warn). Closing the window hides it to the tray; quitting the shell never stops the daemon or its agents. A second launch focuses the existing window — it cannot create a second supervisor.

## Reading session status

The UI reports three separate facts, never conflated:

| Indicator | Meaning |
|---|---|
| **process running (pid N)** | A verified agent child process exists right now. |
| **auto-resume armed** | A wake is scheduled AND auto-resume is enabled (not manual-only/dry-run) AND the provider conversation id is captured. |
| **needs you** | Manual action required: paused, approval/login prompt, ambiguous delivery, exhausted retry budget, or an interactive TUI that is still open. |

A `WAITING_FOR_RESET` session that lacks a conversation id, or where policy disables automation, shows **NOT armed** with the exact reason. The sidebar also reports state-database health (a degraded DB is explicit, because no continuation launches while state cannot be persisted).

## Safety opt-ins summary

| Control | Effect |
|---|---|
| `autoResume` | Required for unattended resumption |
| `--budget-ms` / `maxUnattendedMs` | Kill switch on unattended operation |
| `manualOnly` | Stop automatic resumption entirely |
| `dryRun` | Verify recovery plan without delivering anything |
| `resume.allowPtyInjection` | Off by default; last-resort keystroke path |
| Notifications | Terminal + optional native |

## Uninstalling

Delete the project. Session state is local (`~/.limitless-resume/state.db`); remove the directory to forget everything.

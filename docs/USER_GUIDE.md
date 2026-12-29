# User guide

This guide describes the shipped behaviour. For the raw provider matrix, see [PROVIDERS.md](PROVIDERS.md). For failures, see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 1. Before you start

You need:

- Node.js 22.13 or newer;
- a supported provider CLI that you have installed and signed into yourself;
- a project directory.

Check the environment:

```bash
limitless doctor
limitless providers
```

`doctor` reports Node, the state database, the daemon and each CLI. `providers` reports capabilities one row at a time. An executable is not treated as proof of recovery.

## 2. Launch a native session

```bash
cd C:\Projects\my-app
limitless codex
```

The provider's real TUI opens. Type in it normally. Approval prompts remain yours.

Supervision is on, but automatic continuation is not. If the provider reports a quota interruption, the session records the evidence and waits for you unless you opted in:

```bash
limitless codex --auto-resume
```

Put `limitless` in front of the agent command. Provider arguments go directly after the provider name:

```bash
limitless codex --yolo --no-daemon resume 01a2163b-e3cf-79d1-8cd6-206802e16aaf
limitless claude --dangerously-skip-permissions
limitless codex --auto-resume --model gpt-5.2
```

Arguments are forwarded as an argv array. LIMITLESS does not construct a shell command. Once the agent arguments start, all remaining tokens — including `-p` or `--config` — go to the agent verbatim. Limitless launch flags (`--headless`, `--detach`, `--workspace`, `--prompt`, `--budget-ms`) are read when they come before the agent arguments. Put `--config` and `--state-file` before the provider name.

The older `--` separator still works:

```bash
limitless codex --auto-resume -- --model gpt-5.2
```

Windows PowerShell 5.1 can consume a bare `--`. Quote it:

```powershell
limitless codex --auto-resume '--' --model gpt-5.2
```

Or place stable flags in `providers.<id>.adapterArgs`.

## 3. What happens when the limit hits

For a supported path:

1. The provider's limit message or structured event is classified.
2. A reset time is extracted only when the provider supplied one, or a check is scheduled under the conservative policy and labelled **estimated**.
3. The exact conversation ID, workspace, reset evidence and wake plan are persisted.
4. No provider request is made while waiting.
5. At wake time, ownership, cancellation, workspace continuity and budgets are checked again.
6. The exact conversation is resumed.

By default the continuation is sent one minute after the reset time. `postResetExtraDelayMs` is `60000` and `resumeSafetyMarginMs` is `0`. Change **Wait after reset** in **Settings → Recovery**. **Extra safety margin** is under **Advanced settings**.

A normal interactive exit is not completion. Closing a terminal is not cancellation. If the task genuinely finished, the provider's completion evidence or a clean exit in headless mode marks it `COMPLETED`.

## 4. Understand the states

| State | Meaning |
|---|---|
| `INITIALIZING` | The supervisor is creating the child process. |
| `RUNNING` | The provider process is alive under supervision. |
| `RATE_LIMITED` | A transient rate-limit signal was classified. |
| `WAITING_FOR_RESET` | A quota/reset plan is durable; a local timer is armed. |
| `CHECKING_AVAILABILITY` | Eligibility is being verified before delivery. |
| `RESUMING` | A continuation is being delivered. |
| `PAUSED` | Supervision was stopped. The session is resumable. |
| `WAITING_FOR_USER` | A human decision is required; the reason is recorded. |
| `COMPLETED` | The agent completed its run. |
| `FAILED` | The agent or recovery failed. |
| `CANCELLED` | You explicitly cancelled. The provider conversation is untouched. |

The desktop UI also shows readiness labels. **Recovery armed** requires a persisted plan, a captured exact conversation ID, an eligible delivery policy, and remaining budgets. An installed binary never produces that label on its own.

## 5. Automatic continuations and estimates

Automatic operation requires all of:

- `autoResume: true` (the default; `--auto-resume` also sets it for one run);
- `manualOnly: false` and `dryRun: false`;
- a captured exact conversation identity;
- no authentication, billing or approval block;
- remaining retry, usage-window and runtime budgets.

If a provider gives no reset time, `retry.autoResumeWithoutReset=true` permits a bounded check after `retry.noResetTimeDelayMs` (default 30 minutes), then exponential backoff capped by `retry.maxBackoffMs`. This is an estimate. It is never displayed as a provider-confirmed reset.

## 6. Pause, resume, cancel

```bash
limitless pause <id>    # stop the supervised child and cancel the current wake
limitless resume <id>   # resume the same conversation now
limitless cancel <id>   # explicitly terminate and mark CANCELLED
limitless stop <id>     # alias of cancel
```

`pause` keeps the session recoverable. `cancel` is terminal. The UI distinguishes them in its confirmation dialogs.

Cancellation has a source and an audit row. Ctrl+C inside the provider TUI keeps the provider's own interrupt semantics.

Archive is deliberately not a CLI command. In the desktop UI, history rows can be archived in bulk; an active recovery plan or a live process is refused. Archiving deletes no provider conversation and no local event rows needed by diagnostics.

## 7. Reopen the TUI after a reset

```bash
limitless codex --auto-resume --reopen-tui
```

Equivalent config:

```json
{
  "resume": { "reopenTui": true }
}
```

Requirements: an identified conversation, a live supervisor at wake time, and a working PTY. If any is missing, delivery falls back to the documented headless resume. It never starts a second visible agent.

### Custom continuation message

Each window can have its own message. Open the session in the desktop UI and select **Change for this window** under **Next step → Message**. Save the text, or leave it empty to use the default again.

Set the default for new windows in **Settings → Recovery → Default message after reset**, or set `resume.continuationMessage` in `config.json`. Leave it empty to use the provider default (`Continue` in an open agent window). A per-window message takes priority over the default. Limitless reads both values again when the reset fires, so a change applies to running sessions too. For an open agent window, the message is typed into that window and Enter is pressed after a short pause. Line breaks become spaces in the typed message.

## 8. Idle TUI handoff

Some providers keep a quota-blocked TUI alive. By default LIMITLESS waits: the live process owns the conversation, and a second agent must not race it.

An explicit opt-in handoff exists:

```json
{
  "resume": {
    "reopenTui": true,
    "handoffOpenTui": true,
    "handoffIdleMs": 60000
  }
}
```

It requires:

- verified quota/reset evidence;
- an exact conversation ID;
- an owned live child;
- no output for the quiet period (minimum 5 seconds);
- no approval prompt;
- explicit configuration.

The supervisor then tree-terminates that process, verifies it is gone, and reopens the exact conversation after the reset. This is a process handoff, not in-process continuation. It is not universal: Gemini's TUI path remains index-limited, and no provider is claimed to support seamless in-place continuation.

## 9. Headless and detached work

```bash
limitless run --provider codex --headless --prompt "build the report module"
limitless codex --detach --prompt "refactor tests"
```

Headless mode is intentionally different: there is no TUI, the task is supplied up front, stdout is structured where the provider supports it, and completion is tied to process exit plus provider evidence.

`--detach` survives the terminal close on Windows and POSIX. It does not change the automatic resume policy.

Add a hard runtime cap:

```bash
limitless run --provider claude --detach --budget-ms 28800000 --prompt "migrate the ORM"
```

When the budget expires, the session pauses. It does not keep retrying.

The local supervision budget and the provider quota reset are different deadlines. The default local cap is 72h and is made reset-aware at the first quota wait: within that cap, it covers the provider-safe wake plus a 6h local recovery window. If the provider's confirmed reset is even later, the session is reported as **not recovery-armed**, with both deadlines and the shortfall shown. The cap is never extended silently.

To show both deadlines and ask Limitless to calculate the extension that covers the provider-safe wake and recovery window:

```bash
limitless budget <id> --cover-reset
```

Or authorize a custom extension:

```bash
limitless budget <id> --extend-hours 24
```

The command shows the current and proposed local deadlines and asks for explicit confirmation. In a non-interactive shell, `--yes` is required; without it the command refuses and changes nothing. If the prompt’s input stream closes, it reports that nothing was extended instead of pretending the answer was yes. To authorize the exact displayed coverage extension directly:

```bash
limitless budget <id> --cover-reset --yes
```

The session-detail UI shows provider reset, provider-safe wake, local budget, coverage target and any shortfall behind an explicit **Extend local budget** confirmation. Extending a paused session does **not** resume it.

For deliberately longer supervision, enable **Longer-running supervision cap** in Settings (or set `unattendedExtendedMaxMs`), then choose a bounded cap up to 30 days. This does not bypass provider quotas, approvals, retries or usage-window limits.

## 10. The always-on daemon

```bash
limitless daemon start
limitless daemon status
limitless daemon stop
limitless daemon restart
```

Supervision should live in one daemon process. The daemon:

- adopts orphaned persisted sessions after a crash;
- owns the control plane on loopback;
- honours wake times from SQLite;
- refuses to double-own a session;
- reports its pid, process-start token, instance id and heartbeat.

The pid file is identity-fenced. A recycled PID is reported as stale, never adopted and never killed.

`limitless daemon install` adds login autostart only with your consent. `limitless config init` offers it too, with **Yes** as the default answer, so resume keeps working after a reboot. The desktop UI's **Settings → Start the daemon at login** toggle performs the same real install/removal after a confirmation prompt. On Windows it uses a per-user mechanism; Linux uses a systemd user unit; macOS uses a LaunchAgent. A supervisor cannot run while the machine is powered off; wake times resume at the next start.

## 11. The desktop control centre

```bash
limitless ui
limitless ui --web
limitless ui --minimized
```

Opening flow:

1. **New session** selects an installed provider.
2. Choose a project folder from recent projects or type a path.
3. Choose **Native terminal** or **Headless task**.
4. Native mode requires no prompt; it opens the provider TUI outside the dashboard.
5. Run-a-task mode takes the task text. **Improve prompt** turns that text into a work brief (see section 18).
6. Recovery settings are changed in **Settings**, not on the launch screen.

The desktop app has these areas:

- **Overview** — one focus card with the next reset, continuation time, message preview, and live sessions.
- **Sessions** — Active, Needs you, and History filters, search, recovery controls, and archive.
- **New session** — agent and project selection, recent projects, terminal or background task mode.
- **Settings** — Recovery (including **Default message after reset** and **Wait after reset**), New sessions, Desktop, collapsible Advanced, and System links.
- **Providers** — installed agent CLIs, versions, and the resume capability matrix.
- **Activity** — recent supervisor actions and session events.
- **Diagnostics** — health checks, support bundle, and recovery details.
- **Session detail** — plain status, next-step card, controls, and collapsed session details, activity, log, and history.

**Jump to…** in the sidebar (or Ctrl+K / Cmd+K, or `/`) opens the command palette. Type part of a page name, a session name, a folder or a session id; arrow keys move, Enter opens, Esc closes. The palette also runs Refresh data, switches the theme and opens the shortcut list. Press `?` anywhere outside a text box to see the keyboard map. Focus returns to where you were when a dialog closes.

Alt+1 to Alt+7 open Overview, Sessions, New session, Providers, Activity, Diagnostics, and Settings. Theme is remembered per device and mirrored to the daemon config. The UI uses Server-Sent Events for changes and reconciles sessions every five seconds for supervisors outside the daemon. Only the log viewer tails at a two-second interval, and only while it is open.

Need a support artifact without the UI?

```bash
limitless diagnostics --out support.json
```

The bundle is sanitized: no prompts, transcripts, provider argv, workspace paths, log contents or full conversation identifiers.

Closing the desktop window never stops the daemon. The shell supports a tray, close-to-tray and single-instance focus.

## 12. Reading a session

Useful commands:

```bash
limitless sessions
limitless status <id-prefix>
limitless status --watch <id>
limitless logs <id>
```

`status` reports the reset basis, next wake, retry count, usage windows, exact conversation reference and the reason automation is or is not armed. `logs` is the structured event history, not a raw transcript dump.

In the UI, **Recovery plan** shows what will happen. **Activity** shows classified events with confidence and source. **Process** shows only OS-verified facts. **Audit trail** records control actions.

The per-window **Message** editor has an **Improve message** button. It keeps your sentence and adds the session facts that matter to a follow-up: the last stop, the continuation number, the original task and the real test command. The message stays short, because Limitless types it into the agent window. Nothing is saved until you press **Save message**.

## 13. Workspace continuity

At quota time the supervisor records a workspace fingerprint. Before a continuation it compares the workspace. External edits park the session rather than resuming into a changed tree.

Review the change, then either `limitless resume <id>` to accept the current workspace or `limitless cancel <id>`.

## 14. Notifications

Terminal notices are on by default. Native notifications are opt-in:

```json
{ "notifications": { "native": true } }
```

Notifications use fixed headlines and a session prefix. They never contain provider output, credentials or transcript text.

## 15. Updating

```bash
git pull
npm ci
npm run build
npm run ui:build
```

When adding the desktop shell, rebuild it after UI changes:

```bash
cd desktop/tauri
npx --yes @tauri-apps/cli@2 build
```

Version numbers are synchronized across `package.json`, Tauri config, Cargo and the UI title. See [RELEASE.md](RELEASE.md).

## 16. Uninstall and data

Remove the package:

```bash
npm uninstall -g limitless-resume
```

Remove the optional desktop app from Windows *Settings → Apps*. If you installed login autostart:

```bash
limitless daemon uninstall
```

Local state lives under `~/.limitless-resume/`:

- `state.db` — sessions, events, resume ledger, audit, ownership;
- `config.json` — your settings;
- `logs/` — daemon and session logs;
- `control-token.txt` and `control-port.txt` — loopback control credentials.

Do not delete `state.db` as a generic repair. Back it up first and read [TROUBLESHOOTING.md](TROUBLESHOOTING.md). Deleting it forgets every recovery plan and session; it does not delete provider conversations.

## 17. Command reference

```text
limitless [start]                 guided launch
limitless run                     explicit run
limitless codex|claude|gemini|opencode|cursor|copilot|freebuff
limitless sessions
limitless status [id] [--watch]
limitless pause <id>
limitless resume <id>
limitless cancel <id>
limitless stop <id>
limitless logs <id>
limitless reconcile
limitless dashboard
limitless ui [--web|--minimized]
limitless enhance [draft...] [-w <dir>] [--mode task|continuation|short]
limitless diagnostics [--out <path>]
limitless doctor
limitless providers
limitless config init|show
limitless daemon start|stop|restart|status|install|uninstall
limitless setup
limitless test --mock
```

## 18. Improve a prompt

**New session → Run a task** has an **Improve prompt** button under the task box. **Session detail → Message** has **Improve message**. Both are opt-in: nothing happens until you press the button, and nothing is sent to an agent.

What the button does:

1. It reads the project folder you chose: stack, package manager, real scripts, main folders, file count, entry files, your own rule files such as `AGENTS.md`, the git branch, uncommitted files and the last commits. It reads the first lines of your rule files only, never other file contents, and it skips `node_modules`, `dist`, `target` and the like.
2. It keeps your own words verbatim as **Goal** and adds a start rule for the kind of work it recognised (bug fix, feature, refactor, tests, docs or review), a **Done means** check with the real commands, and the limits this project follows: no commit or push unless asked, no silent data deletion, no credentials.
3. It shows what it found, what your draft is missing, and the full text. Press **Use this brief** to insert it, **Copy** to keep it elsewhere, or **Keep mine**. **Undo** puts your own text back.

The enhancer does not call a model. It needs no quota, no account and no network, and the same draft always gives the same brief. A second feature uses the same rule: it never invents files, commands or requirements. If the folder is missing, the brief is built without project facts and says so.

### More in the panel

- **Rules from your folder.** The panel shows the first lines of `AGENTS.md`, `CLAUDE.md`, `.cursorrules` or `copilot-instructions.md`. The brief repeats them. Fenced code, secret-shaped lines and long lines are skipped: 6 lines per file, 2 files.
- **Files that match your words.** Words in your draft are matched against the real paths in the folder. The brief points at the files it finds, and it prints no path that is not there.
- **Read this chat.** A checkbox appears in a session. When you tick it and press the button, the enhancer reads the last lines of that session on this machine and adds **Where the chat stopped** to the brief. Interactive sessions keep a small side file for this: `<log file>.chat`, 64 KB at most, trimmed to 16 KB of the newest text. Headless runs keep no chat text, and the panel says `read: false`. The checkbox is unticked by default.
- **Short.** A compact brief of five lines (Goal, Files, Check, Done, Limits) for a small box.
- **Earlier briefs.** The last five briefs for the current folder are kept in this browser only. Press **Use** to insert one, or **Clear history** to remove them. A different folder shows its own list.

### From the terminal

```
limitless enhance "add a discount line to the invoice page" --workspace .
limitless enhance --file draft.txt -w C:/work/shop --mode short
limitless enhance "continue the fix" --session 47b1baa8 --read-chat --json
```

| Flag | Meaning |
| --- | --- |
| `-w, --workspace <dir>` | The project folder. Default: the current folder. |
| `-f, --file <path>` | Read the draft from a file instead of the arguments. |
| `-s, --session <id>` | Use the workspace of that session. Add `--read-chat` to read its tail. |
| `--read-chat` | Read the last lines of the session. Off unless you set it. |
| `--mode task\|continuation\|short` | Full brief, a short continuation message, or the five-line brief. |
| `--json` | Print the whole result as JSON. |

The brief goes to stdout and the notes go to stderr. This keeps `limitless enhance ... > brief.md` clean. With no arguments and no `--file`, the draft is read from stdin: `cat draft.txt | limitless enhance -w .`.

The brief is a starting point. Read it, cut what you do not want, and start the session yourself.

# Troubleshooting

Start with the read-only diagnostics:

```bash
limitless doctor
limitless providers
limitless daemon status
```

Do not delete `state.db` as a first attempt. It contains the only recovery ledger; deletion forgets every session and cannot be undone.

## The daemon

### `daemon: NOT RUNNING — unverified live pid N`

The pid file describes a process that cannot be proven to be this daemon. Nothing was killed.

- Inspect pid `N` with Task Manager / `Get-Process -Id N` / `ps -p N`.
- If it is unrelated, the stale record can be removed after confirming it is not a LIMITLESS daemon.
- `limitless daemon start` refuses to race an unverified owner so two supervisors cannot be created.

### `daemon: pid N was recycled`

The OS reused an old pid. The stale record is discarded; the unrelated process is untouched. Start the daemon normally.

### `daemon start` did not become ready

The child was spawned but did not claim identity and readiness. Read:

```
~/.limitless-resume/logs/daemon.log
```

Common causes:

- the database is held by a crashed writer;
- the configured Node binary cannot start;
- the control port is blocked;
- antivirus quarantined a freshly built shell.

A daemon is not reported running until its own identity record is verified.

### `limitless ui` opens a browser instead of the desktop shell

`limitless ui` searches:

1. `LIMITLESS_UI_EXE`;
2. the Cargo release output under `desktop/tauri/src-tauri/target/release/`;
3. the installed per-user location.

If none exists, it uses the browser fallback. Build the shell or install it. `limitless ui --web` forces the browser intentionally.

### UI says the handoff link expired

The nonce is valid for 60 seconds and is single-use. Run `limitless ui` again. Never reuse or share a nonce URL.

### `State database degraded`

A real probe failed; typically another process holds the SQLite write lock beyond the busy window.

- The existing recovery plan remains durable.
- Continuations are held until writes recover.
- Supervision resumes automatically when the lock clears.
- `limitless doctor` reports the database state.

If it persists, find the process holding `state.db`. Do not run another writer against the same file.

### The UI is stale after an update

The daemon serves `ui/`, so the desktop shell and the UI bundle update independently. Rebuild the bundle and reopen the shell:

```bash
npm run ui:build
```

Quit the tray shell and run `limitless ui` again. Rebuild/reinstall the Tauri shell only when `desktop/tauri` changed. The UI refreshes on its own for native-terminal sessions within about 5 seconds; a manual **Refresh** is only needed if the daemon itself is unreachable.

### The window is black when started from the Start Menu

The Start Menu shortcut starts the viewer alone. It gets no dashboard URL, so there is nothing to show at first. The shell shows a page that asks you to run `limitless ui`. That command starts the supervisor and loads the dashboard in the same window. To open the dashboard, always run `limitless ui` rather than the shortcut. A second `limitless ui` also loads the dashboard in a window that is already open.

### The window is blank, unstyled, or some controls do nothing

Check the webview console for `Refused to …` messages. The daemon must serve the Content-Security-Policy header, and the bundle must contain no inline script, inline `style=` attribute or `eval`. Verify the live header:

```bash
curl -s -D - -o /dev/null http://127.0.0.1:<control-port>/
```

Do not add `unsafe-inline`, `unsafe-eval` or a wildcard to silence an error; fix the asset or attribute that violates the policy. `tests/unit/ui-shell.test.ts` pins the policy and the absence of inline code.

## Native terminals

### `codex`, `claude`, `gemini`, `opencode`, `cursor`, `copilot` or `freebuff` is not found

The CLI is not on `PATH`. Install it, or configure an explicit binary:

```json
{
  "providers": {
    "codex": { "bin": "C:\\Users\\you\\AppData\\Roaming\\npm\\codex.cmd" }
  }
}
```

Run `limitless providers` after the change. A probe detects the binary and version but does not test authentication.

### The native terminal does not open

On Windows the launcher prefers Windows Terminal (`wt.exe`) and falls back to PowerShell. Check that the command it reports is valid in your shell. Run the equivalent manually:

```bash
limitless codex --workspace "C:\Projects\my-app"
```

Closing the launcher window is not a cancellation. The daemon keeps the session.

### `unknown option '--yolo'` in Windows PowerShell

PowerShell 5.1 can consume the bare `--` separator before it reaches the npm shim. Use:

```powershell
limitless codex --auto-resume '--' --yolo
```

or:

```powershell
cmd /c "limitless codex --auto-resume -- --yolo"
```

or put the flag in `providers.codex.adapterArgs`.

### No agent output under supervision

Without `node-pty`, the pipe fallback still supervises but loses full TUI fidelity.

```bash
npm rebuild node-pty
```

`npm install` prints whether the optional dependency built. Do not force a native build in an environment without build tools; the fallback is intentional.

### A multiline prompt is mangled

Native executables receive multiline values as one argv entry. A `.cmd`/`.bat` npm shim can be altered by `cmd.exe` before the provider sees it. Prefer the provider's own stdin prompt or a file reference in `adapterArgs`. This is an OS shim limitation, not a supervisor rewrite.

## Quota recovery

### `WAITING_FOR_USER — auto-resume not enabled`

Automatic continuation is on by default. If the log says `auto-resume not enabled`, that setting is off in your config. Turn it on:

```bash
limitless codex --auto-resume
```

or press **Turn on automatic resume** in the dashboard overview, or set `"autoResume": true` in config, then:

```bash
limitless resume <id>
```

### `not armed` even though auto-resume is on

Check the reason in `limitless status <id>`. Possible causes:

- no exact conversation ID was captured;
- `manualOnly` or `dryRun` is enabled;
- authentication, billing or approval evidence is present;
- the retry, usage-window or runtime budget is exhausted;
- the original TUI still owns the conversation;
- the workspace fingerprint changed;
- the database is degraded.

The UI shows the same reason. It does not display "armed" for a plan that cannot execute.

### "Resume delivery unconfirmed; your confirmation required"

The provider never produced proof that the continuation reached the exact conversation. The ledger holds the send and refuses to resend automatically.

1. Inspect `limitless logs <id>`.
2. Inspect the provider conversation.
3. Decide whether another continuation is correct.
4. Run `limitless resume <id>` explicitly, or cancel.

### "workspace changed externally while waiting"

The project changed during the wait. This is a deliberate safety gate.

```bash
limitless status <id>
limitless logs <id>
```

Review the changes. Resume to accept the current workspace, or cancel.

### "retry budget exhausted; manual resumption required"

`retry.maxRetriesPerInterruption` or `retry.maxUsageWindows` was reached, or the local supervision budget expired. The local budget is separate from the provider quota reset; a wake after the cap will pause instead of resume. Extend it only if repeated continuation is genuinely intended. Otherwise resume manually.

To cover the provider-safe wake and the configured local recovery window, review the displayed provider reset, wake, local deadline and shortfall, then authorize explicitly:

```bash
limitless budget <id> --cover-reset
```

If the confirmation prompt cannot read an answer (for example, the input stream closed), re-run with the exact non-interactive authorization after reviewing the deadlines:

```bash
limitless budget <id> --cover-reset --yes
```

A custom local extension is also available:

```bash
limitless budget <id> --extend-hours 24
```

Non-interactive use requires `--yes`. The extension preserves the provider reset time, wake time, retry counters, state and exact conversation id; it never starts a continuation. A paused session remains paused. If the provider's reset is beyond the standard cap, enable the explicit longer-running supervision cap in Settings; it remains bounded at 30 days and never bypasses quotas or approvals.

### The provider reset time looks wrong

Reset times can be relative, timezone-free, or approximate. `limitless status <id>` records the `resetBasis`. A conservative check is labelled estimated. You can supply a verified reset time from the session detail UI or wait for the next authoritative provider message.

### The session is stuck after a previous TUI exit

If the original TUI is still alive, the supervisor will not start a second agent. Exit it; the durable wake then continues. If it is already gone, `limitless resume <id>` re-enters supervision.

### A resumed session is `RUNNING` but nothing appears

For headless runs, inspect the log file and `limitless logs <id>`. A provider can hang without producing output. Pause and resume with a known-good provider state rather than starting a duplicate.

## Provider-specific

### Claude: first-run folder trust

On the first run in an untrusted folder, Claude Code shows a trust-folder menu before it starts a conversation. LIMITLESS deliberately does not accept it for you.

1. Run `limitless claude -w <absolute-folder>` in a real terminal (not headless/detached).
2. Choose the trust option for that folder in Claude's menu.
3. If Claude asks you to sign in, complete `/login` in the same terminal.
4. Leave the TUI running normally. Once it accepts input, the supervisor captures Claude's exact `session_id`; identity and recovery work from then on.

For unattended runs, the folder and credentials must already be trusted and authenticated. Do not add `--skip-trust` unless you intend to trust that workspace.

### Claude: `authentication_failed` or expired OAuth

Run `claude` interactively once and complete login. LIMITLESS does not refresh credentials. Claude's live post-quota completion is not verified in the reference environment, so treat a parked Claude continuation honestly.

### Gemini: workspace trust prompt

The adapter does not silently trust a workspace. For headless/daemon use, explicitly add:

```json
{ "providers": { "gemini": { "adapterArgs": ["--skip-trust"] } } }
```

Only do this in a workspace you trust. Alternatively set `GEMINI_CLI_TRUST_WORKSPACE=true` in the daemon environment.

### Gemini: `--list-sessions` hangs or the second resume parks

Gemini CLI may generate a summary while listing, and a completed resume can recreate the session file so it disappears from the listing. The adapter resolves by exact UUID→index and refuses `latest`. A second automatic continuation may therefore park. Start a fresh session or resume manually while it is listable. This is an upstream CLI limitation; it was observed on 0.53.1 and the same `--session-id`/`--list-sessions`/`-r <index>` interface is still documented by 0.70.0.

### Gemini free-tier quota is tiny

The tested free tier allowed 20 requests/day for one model, and model overrides did not always change the quota bucket. The supervisor parks when exhausted. Use a paid/quota-available key for production.

### OpenCode: not found through a Windows npm shim

The adapter resolves `opencode` and the common `%APPDATA%\npm\opencode.cmd` shim. If both fail, set `providers.opencode.bin`. Identity is available from headless `run --format json`; a fresh TUI does not expose it, so interactive recovery is limited.

### Cursor or Copilot: not verified

The adapters are implemented from official documentation. If the CLI is absent, every capability is reported `NOT VERIFIED`. Installing it and running `limitless providers` only proves the binary/version; live recovery still needs a real quota interruption.

### Aider or Goose

Aider is limited (no stable provider-level session identity or exact-resume interface). Goose is unavailable. Neither should be used for unattended quota recovery.

## Desktop build and installer

### `cargo build` fails with `Access is denied`

The installed desktop shell or its exe is running and the linker cannot replace it. Quit the tray app first. Do not kill the supervising daemon.

### Running the NSIS installer directly from Git Bash hangs

Use PowerShell and wait:

```powershell
Start-Process -FilePath ".\Limitless Resume UI_0.1.1_x64-setup.exe" -ArgumentList "/S" -Wait -PassThru
```

The installer is per-user and unsigned. SmartScreen or endpoint protection may warn. Do not disable security software. Release artifacts should be signed in CI.

### Antivirus quarantines a freshly built shell

Expected on some development machines for unsigned, newly compiled binaries. Rebuild in a clean release environment and sign the binary. Never disable antivirus to work around it; do not distribute a quarantined build.

### Installer left an old version

Uninstall through Windows *Settings → Apps*, then install the new build. The per-user install location is under `%LOCALAPPDATA%\Limitless Resume UI\`.

## Configuration and state

### Settings don't seem to apply

UI settings are validated by the daemon schema and written to `config.json`. Some values are read at startup (for example the control-plane port or background log directory) and require a daemon restart. The settings API returns a note when that applies.

### Where do I inspect raw state?

```bash
limitless sessions
limitless status <id>
limitless logs <id>
sqlite3 ~/.limitless-resume/state.db "select id,provider,state,state_reason from sessions"
sqlite3 ~/.limitless-resume/state.db "select * from resume_ops order by committed_at_ms desc limit 5"
sqlite3 ~/.limitless-resume/state.db "select * from audit order by id desc limit 20"
```

On Windows without `sqlite3`, use any SQLite browser against a copy while writers are stopped.

### Is it safe to delete the database?

It is safe only as a deliberate "forget everything" action, and it is not a repair. It removes recovery plans and audit history. It does not delete provider conversations.

If you must preserve evidence:

1. Stop the daemon.
2. Copy `state.db`, `state.db-wal`, and `state.db-shm` together.
3. Verify the copy with `limitless doctor` only after pointing a test profile at it.
4. Keep the original until you have completed the investigation.

## Reporting a security issue

Do not open a public issue containing credentials, provider transcript content, personal paths or a control token. Follow [SECURITY.md](SECURITY.md) and use GitHub's private vulnerability reporting.

# Troubleshooting

## Doctor

First stop always:

```bash
limitless doctor
```

It verifies each provider's binary, version, state database health, and shows tier-1/tier-2 honesty status.

## Common symptoms

**`daemon: NOT RUNNING — unverified live pid N`**
The pid file is from a different process (or cannot be proven to be this daemon). Nothing was killed. Inspect it (`Get-Process -Id N` / `ps -p N`), then either stop it yourself and delete `daemon.pid`, or remove the stale file if it is unrelated. `limitless daemon start` intentionally refuses to race it so two supervisors cannot be created.

**`daemon: ... pid N was recycled` / stale pid file warnings**
The OS reused a PID from a previous daemon. The stale record is removed automatically; the unrelated process is left untouched. Start the daemon normally.

**`daemon start` says “did NOT become ready”**
The process was spawned but did not claim its identity/readiness in time. Read the tail it prints (or `<logDir>/daemon.log`). Common causes: the state DB is locked by a crashed writer, or the configured Node binary cannot start. The daemon is not reported as running until the record is verified.

**UI shows `State database degraded`**
A real probe failed (typically another process holds the SQLite write lock past the busy window). Supervision keeps its persisted plan and does not launch continuations while state cannot be written; it recovers automatically. If it persists, run `limitless doctor` and check for a stuck process holding the DB file.

**Windows installer / SmartScreen warning**
The desktop installer is unsigned. SmartScreen or endpoint protection may warn or quarantine it. Build/sign release artifacts in CI; do not disable Defender or other endpoint protection.

**`limitless ui` fails with `ENOENT ... .limitless-ui-boot`**
A first-run directory-creation bug; fixed in this build (the control/log directory is created before the boot marker). If you see it on an older build, run `limitless daemon start` once first.

**`codex/claude/gemini: NOT FOUND`**
The CLI is not on PATH. Install it, or set the binary path in config:

```json
{ "providers": { "codex": { "bin": "C:\\path\\to\\codex.exe" } } }
```

**Session stuck in `WAITING_FOR_USER` with reason "auto-resume not enabled"**
Automatic resumption needs explicit opt-in: `limitless config init` → set `"autoResume": true`, or rerun with `--auto-resume`. Then `limitless resume <id>`.

**`error: unknown option '--yolo'` (Windows PowerShell)**
Windows PowerShell 5.1 consumes a bare `--` before it reaches the npm shim. Quote the separator: `limitless codex --auto-resume '--' --yolo`, use `cmd /c "limitless codex --auto-resume -- --yolo"`, or move the flag into config (`providers.codex.adapterArgs: ["--yolo"]`).

**Interactive Codex session parked while the TUI is open**
This is the two-agents guard: the supervisor will not spawn a second agent on a conversation that a live TUI still owns. Exit the TUI (`Ctrl+C` twice or `/quit`); the pending wake then resumes the exact thread (headlessly, or by reopening the TUI when `--reopen-tui` is set), or run `limitless resume <id>`.

**`--reopen-tui` did not reopen the TUI**
Reattach degrades to the headless resume instead of starting a second hidden/visible agent when any prerequisite is missing: the provider cannot resume by conversation id (Gemini), the session id was not captured, `resume.reopenTui` is not enabled, no PTY is available, or the session was paused/stopped before delivery. The `limitless` process must still be running at wake time — if its terminal was closed, only the headless resume happens. Confirm which path ran with `limitless logs <id>`: `resume-delivered-interactive` means the TUI was reattached; `resume-delivered` means headless. While the reopened TUI is live, `Ctrl+C` goes to the agent; during the wait, `Ctrl+C` stops supervision.

**"Resume delivery unconfirmed; your confirmation required"**
The provider never showed proof the continuation reached it (code churned or stream died). The supervisor holds the send. Check the session manually (`limitless logs <id>`), get the agent into the state you want, then `limitless resume <id>`.

**"workspace changed externally while waiting"**
Someone (or another agent) edited the project while the supervisor waited. The fingerprint didn't match, so recovery parked. Inspect both changes:

```bash
limitless status <id>
limitless logs <id>
```

Then either `resume` (accept current workspace state) or `cancel`.

**"retry budget exhausted; manual resumption required"**
The configured `retry.maxRetriesPerInterruption` or `maxUsageWindows` cap was reached. Menacing loops don't happen here; extend budgets in config if that's really what you want.

**Windows: no agent output visible under the supervisor**
The PTY fallback handles this; if `node-pty` failed to build (`npm i node-pty`), the pipe fallback announces it. Rebuild the optional dependency:

```bash
npm rebuild node-pty
```

**ConPTY strips newlines between JSON objects**
Handled internally by the newline-tolerant stream drainer; if you see raw blob events, file an issue with `limitless logs <id>` output.

**`database is not open` warnings**
Late child-exit callbacks after shutdown. These are safety-guarded no-ops in current versions; any appearance in logs is informational.

**Detach didn't survive terminal close**
Windows: detached processes survive close but not logoff/shutdown. `limitless run --detach` boots a fresh supervisor; check `limitless sessions` and the log files under `~/.limitless-resume/logs/`.

**Gemini parks on a workspace trust prompt**
The adapter intentionally does not pass `--skip-trust` by default. For headless/daemon runs, add it explicitly:

```json
{ "providers": { "gemini": { "adapterArgs": ["--skip-trust"] } } }
```

Alternatively set `GEMINI_CLI_TRUST_WORKSPACE=true` in the daemon environment (live-proven on 0.53.1).

**Gemini `--list-sessions` hangs, or the session parks instead of resuming**
Gemini 0.53.1 generates a session summary while listing; with provider 503s that can exceed the adapter's 30-second listing timeout. A session that already carries `memoryScratchpad` metadata is skipped by the summary generator and lists immediately. Retry once the provider recovers; the resolver deliberately refuses to fall back to `latest`.

**Gemini session disappeared from `--list-sessions` after a resume**
0.53.1 re-creates the session JSONL under the same id with a new timestamp and removes the old file; the resumed session may not be listed afterward. The first resume is unaffected (the index is resolved before delivery). For a second continuation, start a fresh session or resume manually while the session is listable.

**Gemini quota exhausted on the free tier**
The tested account's free tier allows 20 `generate_content_free_tier_requests` per day for `gemini-3.6-flash`; `--model` overrides did not change the model named in the error. Wait for the provider's retry window or configure a paid/quota-available key. The supervisor parks rather than guessing.

**Claude reports `authentication_failed` / OAuth session expired**
Run `claude` interactively once and complete the login; the stored OAuth tokens in this environment were zero-length/expired, so `claude -p` failed before any turn (cost $0). LIMITLESS cannot refresh provider credentials for you.

## Inspecting state

```bash
limitless sessions
limitless status <id-pref>
limitless logs <id-pref>
sqlite3 ~/.limitless-resume/state.db "select id,provider,state,state_reason from sessions"
sqlite3 ~/.limitless-resume/state.db "select * from resume_ops order by committed_at_ms desc limit 5"
sqlite3 ~/.limitless-resume/state.db "select * from audit order by id desc limit 20"
```

## Clean slate

```bash
rm ~/.limitless-resume/state.db
```

Watched sessions are each independent; removing the DB forgets all of them.

## Post-hardening FAQ (2026-10-17)

**`limitless resume <id>` does nothing visible / exits immediately.**
Manual resume now keeps a supervisor process alive in the foreground until the session reaches a terminal state (Ctrl+C detaches the view; state persists). If you saw "resumed" with nothing else, update your install — old builds wrote state and exited.

**Daemon says "not running" right after `daemon start`.**
Old builds self-exited (all timers unref'd) or crashed on config load. Rebuild (`npm run build`) and check `~/.limitless-resume/logs/daemon.log`. Note: the daemon loads the config the same way as the CLI — pass `--config` / `--state-file` before the subcommand or anywhere (both work).

**Detach launched the wrong agent (e.g. real `codex` instead of a configured custom bin).**
Fixed: `--config`/`--state-file` are honored in any position now. If you still see it, verify the messages in your session log — the launch line prints the exact argv and cwd.

**My prompt contains commas/spaces and arrives mangled.**
Fixed in the current build (resolved-binary spawn + per-token quoting). Multiline prompts through third-party `.cmd` shims remain an OS-level limitation — see `docs/KNOWN_LIMITATIONS.md`.

**Rate limit telemetry in the stream pauses my session even though quota is available.**
Fixed: telemetry (`rate_limits` with remaining allowance) is no longer treated as exhaustion; only window-full indicators or explicit usage-limit messages pause a session (docs/TEST_RESULTS.md, Test G).

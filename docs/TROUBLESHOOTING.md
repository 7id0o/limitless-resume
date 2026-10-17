# Troubleshooting

## Doctor

First stop always:

```bash
limitless doctor
```

It verifies each provider's binary, version, state database health, and shows tier-1/tier-2 honesty status.

## Common symptoms

**`codex/claude/gemini: NOT FOUND`**
The CLI is not on PATH. Install it, or set the binary path in config:

```json
{ "providers": { "codex": { "bin": "C:\\path\\to\\codex.exe" } } }
```

**Session stuck in `WAITING_FOR_USER` with reason "auto-resume not enabled"**
Automatic resumption needs explicit opt-in: `limitless config init` → set `"autoResume": true`, or rerun with `--auto-resume`. Then `limitless resume <id>`.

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

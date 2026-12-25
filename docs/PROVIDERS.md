# Providers and capabilities

LIMITLESS RESUME tracks capabilities separately. An installed executable is never a blanket "supported" claim.

Status meanings:

| Status | Meaning |
|---|---|
| `SUPPORTED` | Implemented and verified against the installed CLI in the reference environment |
| `LIMITED` | Implemented with a documented restriction |
| `EXPERIMENTAL` | Implemented from documentation; live behaviour not proven |
| `UNAVAILABLE` | No supported mechanism; nothing invented |
| `NOT VERIFIED` | Adapter exists, CLI absent or live path unproven |

The source of truth is `src/providers/capabilities.ts`. Run `limitless providers` or open **Providers** in the desktop UI.

## Matrix (evidence gathered 2026-11-19 to 2026-12-24)

| Provider | Installed here | Interactive | Headless | Exact ID | Exact resume | Resume after exit | Resume while TUI open | Multi-window |
|---|---|---|---|---|---|---|---|---|
| Codex CLI 0.180.0 | Yes | Supported | Supported | Supported | Supported | Supported | Limited | Supported |
| Claude Code 2.1.263 | Yes | Supported | Supported | Supported | Supported | Not verified | Limited | Not verified |
| Gemini CLI 0.70.0 | Yes | Supported | Supported | Supported | Limited (index) | Limited | Unavailable | Supported |
| OpenCode 2.4.5 | Yes | Supported | Supported | Headless only | Limited | Limited | Unavailable | Limited |
| Cursor CLI | No | Not verified | Not verified | Not verified | Not verified | Not verified | Unavailable | Not verified |
| Copilot CLI | No | Not verified | Not verified | Not verified | Not verified | Not verified | Unavailable | Not verified |
| Freebuff 0.2.39 | Yes | Supported | Unavailable | Limited (local chat id) | Limited (interactive) | Unavailable | Limited (opt-in typing) | Not verified |
| Aider | No | Limited | Limited | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
| Goose | No | Unavailable | — | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |

"Resume after exit" means the interrupted process is gone, the wake survives a supervisor restart, and a continuation reaches the **same** conversation. It does not mean in-process continuation or keystroke injection.

## Evidence, precisely

### Freebuff

Verified read-only on 0.2.39 (2026-12-25):

- the help surface exposes only `--continue [conversation-id]`, `--cwd`, `--trust-agents` and the `login`/`doctor`/`/import` commands — there is no print or headless mode and no launch-prompt argument;
- a saved chat is a directory named by its chat id under `~/.config/manicode/projects/<workspace>/chats/`, and the CLI log records that `chatId`;
- the CLI's own message after a free session ends says to send a new message to start a new session and continue.

Automatic continuation:

- it happens **inside the open TUI**. When the free session ends, the supervisor types the continuation there after 2 seconds (only with `resume.allowPtyInjection`) and Freebuff starts the next session in the same chat;
- a closed window is parked for manual reopen (`freebuff --continue <chat-id>`); there is no headless resume to fall back to;
- `--continue <unknown id>` silently reopens the most recent chat upstream, so the adapter refuses an id whose chat directory does not exist.

Not claimed:

- no live free-session continuation was exercised in the reference environment;
- chat ids are read from Freebuff's local store, not from a structured provider stream;
- multi-window recovery is not verified.

### Codex

Verified:

- real Codex 0.170.0 TUI run against a **local fake OpenAI-compatible endpoint** (no provider quota): quota park → durable wake → reopen exact thread → continuation;
- daemon SIGKILL and restart: orphan adoption, exact conversation identity, one continuation per window;
- headless `codex exec resume <thread-id>` and structured thread identity;
- argument preservation.

Re-checked on 0.180.0 (2026-12-24): `exec --json`, `--skip-git-repo-check`, `exec resume <id> <prompt>` and `queue --thread --message` are all still in the help output. No live recovery was re-run on 0.180.0.

Not claimed:

- a natural live provider quota reset during this productization round;
- seamless continuation inside a still-open TUI. The default waits for that TUI to exit. An explicit, gated idle handoff can terminate and reopen the exact thread.

### Claude Code

Verified at zero provider cost:

- `--resume <session-id>` flag shape against 2.1.263, rejected before a billable turn;
- stream-json `session_id` capture and result/usage-limit handling in contract tests;
- argument preservation;
- help surface re-checked on 2.1.263 (2026-12-24).

Not verified:

- a live post-quota continuation and completion. The reference installation's OAuth session was expired. Treat Claude live recovery as unproven here.

### Gemini CLI

Installed version at this gate: 0.70.0. Its documented interface still exposes `--session-id <uuid>`, `--list-sessions`, and `-r <index|latest>`; direct resume by UUID is still not offered, so exact-index resolution remains the supported path.

Verified live on 0.53.1:

- real session listing and exact UUID→index resolution;
- a daemon wake delivered an exact-index continuation, exactly one confirmed resume op, and reached `COMPLETED` with exit 0 (2026-11-05).

Limitations:

- `--resume` accepts an index, not a UUID on both 0.53.1 and 0.70.0. `latest` is never used.
- Exact-index live recovery was proven on 0.53.1; it was not re-proven on 0.70.0 during this gate, so treat 0.70.0 live recovery as interface-compatible but pending evidence.
- 0.70.0 re-checked on 2026-12-24: the flags above are present and `--list-sessions` exits 0 in a clean folder.
- A completed resume can recreate the session file and remove it from `--list-sessions`, so a later automatic resume may park.
- Workspace trust is not bypassed automatically. Configure `--skip-trust` explicitly for headless use if appropriate.
- Free-tier quotas are small and model routing may not match the requested quota bucket.

### OpenCode

Verified:

- installed 1.19.6 help surfaces for `run --format json`, `--session`, and `session list --format json`;
- a real read-only session listing returned exact `ses_…` IDs;
- contract tests for launch/resume argv, session-ID capture, error classification and argument forwarding;
- 2.4.5 re-check (2026-12-24): the same flags are present, the TUI still accepts `--session`/`--prompt`, and `session list --format json` still returns exact `ses_…` IDs with `title`, `updated` and `directory`. Upstream documents the same JSONL envelope as 1.x (`type`, `timestamp`, `sessionID`).

Limitations:

- a fresh TUI does not expose the JSONL envelope, so its exact ID is unknown. The supervisor refuses to list-and-guess.
- exactly one live post-quota continuation was not run, because that would spend provider quota.
- 2.x `--session <id>` creates the session when the id is unknown, so a stale id can start a new conversation instead of failing. Check a session listing before trusting a continuation.

### Cursor CLI

The adapter implements documented `cursor-agent -p --output-format stream-json`, exact `--resume <chat-id>`, and `session_id` parsing from init events. The CLI is not installed in the reference environment, so every runtime capability is `NOT VERIFIED`.

GUI automation of the Cursor editor is out of scope.

### Copilot CLI

The adapter uses documented `-p`, `--session-id <uuid>` and `--resume=<session-id>`. The CLI is not installed here; identity and continuation are `NOT VERIFIED`. It does not depend on an undocumented JSON schema.

A `copilot` entry on PATH that does not answer `--version` (the VS Code shim is one) is reported as not installed, not as a working CLI.

### Aider and Goose

Aider has no stable provider session identity; `--restore-chat-history` is file-based and does not prove conversation identity. Goose has no verified exact-session contract. Neither is advertised for automatic recovery.

## Command surfaces

| Provider | Fresh headless | Exact resume | Identity source |
|---|---|---|---|
| Codex | `codex exec --json "<task>"` | `codex exec resume <thread-id> "<continuation>"` | `thread.started` / structured thread events |
| Claude | `claude -p --output-format=stream-json --verbose "<task>"` | `claude -p --resume <session-id> --output-format=stream-json --verbose "<continuation>"` | stream-json init `session_id` |
| Gemini | `gemini -p "<task>" --session-id <uuid>` | `gemini -r <exact-index> -p "<continuation>"` | injected UUID → unique listing index |
| OpenCode | `opencode run --format json "<task>"` | `opencode run --session <ses_…> "<continuation>"` | `sessionID` on JSONL events |
| Cursor | `cursor-agent -p --output-format stream-json "<task>"` | `cursor-agent -p --output-format stream-json --resume <chat-id> "<continuation>"` | `session_id` on init/result |
| Copilot | `copilot -p "<task>" --session-id <uuid>` | `copilot -p "<continuation>" --resume=<session-id>` | supervisor-supplied UUID |

Rules for every adapter:

- arguments are separate argv entries; no shell string is built;
- `--yolo`, `--auto`, `--force`, `--allow-all` and equivalent bypass flags are never injected by the supervisor;
- `--continue`, bare `--resume`, and "latest" are never used when an exact identity is available;
- a continuation is not sent while a live process owns the conversation.

## Native launch

`limitless <provider>` launches the provider's real terminal. On Windows the desktop launcher prefers Windows Terminal and falls back to PowerShell; the CLI runs in the current terminal. Native launch does not imply automatic recovery — policy still applies.

## How to read a provider card

A provider card in the UI separates:

- **Installed**: the binary was found and version-probed.
- **Authentication**: deliberately not checked.
- **Capabilities**: the verified matrix above.
- **Evidence**: what was actually exercised, with dates.
- **Limitations**: the restrictions that remain.

"Installed" never changes a capability row to supported.

## Adding a provider

See [DEVELOPMENT.md](DEVELOPMENT.md#adding-a-provider). A new adapter must include honest capability rows, contract tests and a real CLI probe that skips with a reason when the binary is absent. `SUPPORTED` requires real interrupt → wait → exact resume → confirmed completion evidence.

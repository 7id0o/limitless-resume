# Providers and the capability matrix

LIMITLESS RESUME never reports a provider as "supported" because its executable exists. Each capability is evaluated and displayed separately. The source of truth is `src/providers/capabilities.ts`; `limitless providers` and the UI render it verbatim.

Status meanings:

| Status | Meaning |
|---|---|
| `SUPPORTED` | Implemented and verified against the installed CLI in this environment. |
| `LIMITED` | Works with a documented restriction (for example index-only resume, or no exact id from the TUI). |
| `EXPERIMENTAL` | Implemented from current documentation; live recovery is not yet proven. |
| `UNAVAILABLE` | The provider exposes no supported mechanism; nothing is invented. |
| `NOT VERIFIED` | Implemented from documentation, but the CLI is absent here, so runtime behavior is unproven. |

## Current matrix (2026-11-19)

| Provider | Installed here | Interactive | Headless | Exact id | Exact resume | Auto-resume after exit | TUI stays open | Multi-window | Real recovery evidence |
|---|---|---|---|---|---|---|---|---|---|
| Codex CLI | 0.163.0 | SUPPORTED | SUPPORTED | SUPPORTED | SUPPORTED | SUPPORTED | LIMITED | SUPPORTED | Real TUI quota E2E (fake local endpoint), daemon SIGKILL + two-window exact-thread recovery |
| Claude Code | 2.1.263 | SUPPORTED | SUPPORTED | SUPPORTED | SUPPORTED | NOT VERIFIED | LIMITED | NOT VERIFIED | argv/stream-json probe at zero cost; live post-quota turn not run |
| Gemini CLI | 0.53.1 | SUPPORTED | SUPPORTED | SUPPORTED | LIMITED (index) | LIMITED | UNAVAILABLE | SUPPORTED | Live post-reset daemon `COMPLETED`; exact index required |
| OpenCode | 1.19.6 | SUPPORTED | SUPPORTED | SUPPORTED | LIMITED | LIMITED | UNAVAILABLE | LIMITED | Real session listing + argv contract; no paid post-quota turn |
| Cursor CLI | not installed | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | UNAVAILABLE | NOT VERIFIED | Official docs only |
| Copilot CLI | not installed | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | UNAVAILABLE | NOT VERIFIED | Official docs only |
| Aider | not installed | LIMITED | LIMITED | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | No stable provider session id |
| Goose | not installed | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE | No verified exact-session contract |

"Auto-resume after exit" means: the interrupted agent process is gone, the durable wake survives a supervisor restart, and a continuation is delivered to the **same** conversation. It does not mean injecting into a live TUI.

## Provider command surfaces

| Provider | Fresh headless | Exact resume | Identity source |
|---|---|---|---|
| Codex | `codex exec --json "<task>"` | `codex exec resume <thread-id> "<continuation>"` | `thread.started` / `session_configured` |
| Claude | `claude -p --output-format=stream-json --verbose "<task>"` | `claude -p --resume <session-id> --output-format=stream-json --verbose "<continuation>"` | `system/init.session_id` |
| Gemini | `gemini -p "<task>" --session-id <uuid>` | `gemini -r <exact-list-index> -p "<continuation>"` | Injected UUID resolved to a unique listing index |
| OpenCode | `opencode run --format json "<task>"` | `opencode run --session <ses_…> "<continuation>"` | `sessionID` on every JSONL event |
| Cursor CLI | `cursor-agent -p --output-format stream-json "<task>"` | `cursor-agent -p --output-format stream-json --resume <chat-id> "<continuation>"` | `session_id` on init/result events |
| Copilot CLI | `copilot -p "<task>" --session-id <uuid>` | `copilot -p "<continuation>" --resume=<session-id>` | Supervisor-supplied UUID |

Rules that apply to every adapter:

- Raw user arguments are appended as separate argv elements; no shell string is constructed.
- Permission-bypass flags (`--yolo`, `--auto`, `--force`, `--allow-all`, `--dangerously-skip-permissions`) are never injected. If supplied explicitly, the CLI prints a warning.
- `--continue`, bare `--resume`, and "latest" are never used when an exact id is available.
- A continuation is never sent while an already-live agent process owns the conversation.

## OpenCode specifics

Verified from the installed 1.19.6 CLI:

```
opencode run [message..] --format json --session <id>
opencode session list --format json
```

`run --format json` writes one JSON object per line. Every envelope carries `sessionID` (`ses_…`); `step_start`, `step_finish`, `text`, `tool_use` are activity, not whole-run completion. A clean process exit remains the completion signal, matching the supervisor's exit handling. Structured `error` envelopes are mapped to quota/rate-limit/auth/context classes; ambiguous errors park for the user.

Limitations:

- A fresh **TUI** does not emit that JSONL envelope, so no exact id is captured from it. The supervisor never lists sessions and guesses "latest".
- Exact resume is implemented and its argv is contract-tested, but a live post-quota continuation was not run (would consume provider quota).
- A Windows npm shim can shadow `opencode`; the adapter resolves the first working binary once (`opencode`, then `%APPDATA%\npm\opencode.cmd`) and reuses it.

## Adding another adapter

1. Add the provider id to `ProviderId` in `src/detect/rules.ts`.
2. Implement `ProviderAdapter` in `src/providers/<id>.ts`:
   - `probe()` (version only, no auth requirement),
   - `launch()` for interactive/headless,
   - `resumeExec()` using an exact id,
   - `parseStreamLine()` if the provider has a documented structured event,
   - `newSessionId()` only when the provider accepts a supplied id.
3. Register it in `src/providers/registry.ts`.
4. Add provider-specific textual rules only where structured events do not exist.
5. Add a `PROVIDER_MATRIX` entry with **honest** statuses, evidence, and limitations.
6. Add unit contract tests (argv, identity, classification) and a real-CLI contract test that skips with a reason when the binary is absent.
7. Never mark `SUPPORTED` until a real interrupt → wait → exact resume → confirmed completion has been observed.

The provider registry is deliberately small and typed; there is no plugin loading of untrusted code. Provider output is data, never a command.

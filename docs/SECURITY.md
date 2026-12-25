# Security and privacy

## What LIMITLESS RESUME does

LIMITLESS RESUME is a local supervisor around provider CLIs you already installed and authenticated. Its purpose is continuity after a legitimate quota window, not access expansion.

## Hard boundaries

1. **No quota bypass.** A waiting session makes no provider request. There is no account rotation, proxy or private endpoint.
2. **No credential handling.** The supervisor does not read, store, refresh or print API keys, OAuth tokens, cookies or keychain contents. Authentication belongs to each provider CLI.
3. **No automatic approvals.** Permission, login, billing and context-window prompts park the session. The supervisor never sends `y`, Enter, or an equivalent.
4. **No dangerous flags added.** It never adds `--yolo`, `--dangerously-skip-permissions`, `danger-full-access`, or similar. Explicit user arguments are forwarded with a warning; the decision remains the user's.
5. **No blind injection.** Same-window typing (`resume.allowPtyInjection`, on by default) needs verified quota evidence, a window this supervisor owns, and no approval prompt. It sends one continuation message and Enter. The idle-TUI handoff is a separate, explicit process handoff, not keystroke automation, and is blocked while output or an approval prompt is active.
6. **No duplicate agents.** Ownership is transactional and a live process that owns the conversation is not raced.
7. **No shell construction for provider arguments.** Arguments are passed as an argv array. Provider output is data, never a command.
8. **No telemetry.** There is no analytics endpoint, crash upload, or remote logging. The control plane binds to loopback.
9. **Workspace pinning.** A child is launched with the session's recorded working directory. A workspace fingerprint is checked before recovery.
10. **Durable, bounded action.** Runtime, retries and usage windows have caps. Pause and cancel act on persisted state.

## Threat model

| Threat | Control |
|---|---|
| Duplicate continuation after a crash | Resume-op ledger written before spawn; `sent-unconfirmed` is never silently resent |
| Two supervisors for one session | Transactional ownership row with host, pid, heartbeat and process-start token |
| Recycled daemon PID | Identity-fenced pid record; an unverified live process is never adopted or killed |
| Concurrent daemon starts | Cross-process lock and readiness verification from the child's identity record |
| Cross-origin request to the UI | Loopback binding, Host/Origin checks, bearer token or HttpOnly cookie from a 60-second single-use nonce |
| DNS rebinding | Loopback-only bind and explicit Host validation |
| Local token theft | Token file is readable only by the current user where the OS enforces file modes; a same-user process is inside the trust boundary |
| Provider output injection | Output is classified into fixed event kinds; it cannot control the supervisor |
| Malicious reset text | Reset evidence is typed and recorded with basis; low-confidence text cannot trigger automation |
| Workspace changes during wait | Fingerprint comparison before delivery; mismatch parks the session |
| Secret leakage into logs | Structured logs redact authorization/token-shaped values; event raw excerpts are bounded |
| Notification leakage | Fixed headlines and a session prefix only; no provider content |
| Unbounded automation | Retry, usage-window and runtime budgets; dry-run and manual-only modes |
| Shell injection through arguments | argv arrays; no shell evaluation of user/provider strings |
| Injected script in the desktop webview | Strict daemon-served CSP, no inline code/eval in the UI bundle, zero Tauri IPC capabilities, loopback-only navigation |
| Dashboard replaced by a documentation link | Tauri navigation handler denies non-loopback URLs and opens them in the OS browser |

## Control-plane authentication

`limitless ui` obtains a short-lived nonce over the loopback control API using the bearer token from the per-user control directory. The desktop webview exchanges the nonce at `/auth?t=…` for an HttpOnly session cookie. The exchange serves a small handoff document that polls `/api/health` until the new cookie is accepted, then replaces itself with the UI. This closes a Chromium first-load race where the app's initial API and SSE requests could arrive before the redirect's `Set-Cookie` was visible, leaving an empty dashboard until the next reconcile.

Properties:

- nonce lifetime: 60 seconds;
- nonce use: exactly once;
- cookie scope: loopback UI;
- long-lived token: never in a URL, command line, browser history or screenshot;
- the handoff document contains no token, no provider data and no user data;
- unreviewed extension pages cannot obtain the cookie through cross-origin reads.

A local process running as the same OS user can read local state and the control token. That is the same trust boundary as a local CLI credential and is not defended against by this tool.

## Content Security Policy and webview confinement

The desktop shell loads the daemon's loopback URL, so the document's effective policy comes from the **response header** the daemon sets, not from the Tauri asset config. Both layers ship the same restrictive policy:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none';
frame-ancestors 'none'; object-src 'none'
```

Properties:

- no inline script, inline style, event-handler attribute or `eval` in the shipped UI bundle;
- the only inline script is the nonce-authorized auth handoff, which has no ambient data, runs once and can only fetch `/api/health` before leaving for `/`;
- no remote origin, wildcard, `unsafe-inline`, `unsafe-eval` or worker source in the UI bundle;
- `connect-src 'self'` covers the JSON API and the SSE stream only;
- the Tauri config grants zero IPC capabilities (`app.security.capabilities: []`);
- the shell's navigation handler keeps the window on loopback and opens documentation links in the OS browser, so a link cannot replace the dashboard or inherit its control cookie.

The policy is regression-tested against both the live HTTP response and `tauri.conf.json` ([tests/unit/ui-shell.test.ts](../tests/unit/ui-shell.test.ts)).

## Idle handoff and PTY injection

Idle handoff is disabled by default and requires `resume.handoffOpenTui=true` plus `resume.reopenTui=true`. It can only act when all of these are true:

- quota/reset evidence is persisted;
- an exact conversation ID exists;
- the supervisor owns a live child;
- no output has been observed for `handoffIdleMs` (minimum 5 seconds);
- no approval or human-action block is present;
- retry and runtime budgets remain.

The supervisor tree-terminates the child, verifies death, and reopens the exact conversation after the reset. It cannot observe provider-internal tool state; the quiet period is a safety heuristic. This limitation is documented rather than hidden.

`resume.allowPtyInjection` is on by default, because an interactive Codex window stays open at a quota limit. It only types the continuation message after a verified quota block, and it never answers an approval prompt; approvals stay manual. Modern provider paths still use a documented resume command.

## Data inventory

Under `~/.limitless-resume/`:

| File | Contents | Sensitivity |
|---|---|---|
| `state.db` | Session metadata, provider, versions, exact conversation refs, workspace paths, classified event summaries, bounded raw excerpts, reset evidence, resume ops, audit, ownership, control requests | Local project metadata; may reveal project names and paths |
| `config.json` | User settings, provider paths, default workspace | Local configuration |
| `logs/` | Daemon and headless session logs with redaction | May contain task output; protect like a terminal log |
| `control-token.txt` | Loopback bearer token | Secret for the local control plane |
| `control-port.txt` | Active loopback port | Not secret alone |
| `daemon.pid` | Identity record | Not secret |

The database does not store provider credentials. Event rows can include a short excerpt of provider output; they are not a complete transcript.

## Retention and deletion

There is no automatic transcript purge. Archiving a session hides it from active views and does not delete events or provider history. Removing `state.db` forgets every session and recovery plan; back it up first.

Deleting local state does not delete anything held by the provider.

## Desktop packaging

The Windows installer is a per-user NSIS bundle and is unsigned in this repository. It is subject to SmartScreen and endpoint-protection decisions. Release builds should be signed in CI. Never ask a user to disable antivirus.

The shell has no updater, no remote content loading and no privileged service. It launches the daemon path and passes the control port, nonce and window state.

## Supported security posture

- Bind the control plane to loopback only.
- Keep the state directory under the current user's profile.
- Do not share control tokens, nonce URLs or database copies containing project metadata.
- Keep provider CLIs updated and authenticated by their own mechanisms.
- Use explicit approval modes. Avoid bypass flags outside isolated workspaces.
- Review provider terms; this tool respects quota windows.

## Reporting

Do not open a public issue with credentials, transcript content or personal paths. Use GitHub's **private vulnerability reporting** for this repository. Include:

- affected version and platform;
- a minimal reproduction without secrets;
- impact and required preconditions;
- whether a live process or persisted session could be affected.

There is no bug bounty. Reports are handled on a best-effort basis.

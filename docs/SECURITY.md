# Security & User-Control Documentation

## Non-negotiable boundaries

LIMITLESS RESUME exists to **resume legitimately after quota returns**. It therefore:

1. **Never bypasses subscription limits.** While WAITING_FOR_RESET it makes zero provider requests (a single local timer, no polling).
2. **Never rotates accounts.** One session binds to one provider identity; account switching is not implemented in any mode.
3. **Never handles credentials.** No tokens, API keys or cookies are read, stored, or logged. Auth lives entirely inside the user's provider CLIs; the supervisor only *invokes* those CLIs and reads their stdout.
4. **Never approves tool actions.** `APPROVAL_REQUIRED` events park the session in `WAITING_FOR_USER`; no `[y]`, no synthetic Enter, in any mode.
5. **Never enables dangerous permission modes.** The supervisor neither adds `--dangerously-skip-permissions`, `--yolo`, `danger-full-access`, nor similar flags. It forwards only the adapter launch surface, and user-passed `adapterArgs` are the user's own declaration.
6. **Never duplicates continuations on uncertainty.** At-most-once delivery with an explicit reconciliation step; ambiguity parks the session instead of resending (see `resume/coordinator.ts`).
7. **Never exceeds its authorized workspace.** Every launch pins `cwd` to the session's recorded workspace. Nothing executes elsewhere.
8. **Never trusts application output as commands.** Agent stdout is only *classified* (event kinds + confidences). Nothing in the stream is interpreted as supervisor control input.
9. **Never silently extends its mandate.** Unattended runtime is budget-capped (`maxUnattendedMs`, `--budget-ms`), retries are budget-capped, and a kill switch (`pause`, `cancel`, process termination) always works from persisted state.
10. **Never logs secrets.** Meta logging redacts token/secret/authorization-shaped keys; raw agent output stored in `events.raw` is bounded to 160 chars per match and is text captured from the user's own run.

## Threat model highlights

| Threat | Mitigation |
|---|---|
| Duplicate resume after crash | Resume-op ledger is written **before** spawn; `sent-unconfirmed` requires reconciliation |
| Two supervisors resuming one session | Ownership row (host/pid/liveness/heartbeat) is claimed transactionally |
| Stale/recycled daemon PID | Pid file records pid + process-start token + instance id + heartbeat; OS start-time must match before the process is treated as the daemon, and an unverified live process is never killed |
| Concurrent `daemon start` | Cross-process lock serializes starts; readiness is verified from the child's own identity record |
| Control plane cross-origin / DNS rebinding | Loopback-only bind, Host/Origin validation, bearer token or HttpOnly cookie from a one-time 60s nonce; token file is mode 0600 |
| Transient DB failure during output handling | Fingerprint/event writes are best-effort after the plan is durable; provider output has a retry boundary so SQLITE_BUSY cannot terminate the supervisor |
| External edits during the wait | Workspace fingerprint diff at wake time; change parks recovery |
| Prompt-injection via agent output | Output is data, never control input; classifier maps it only onto fixed event kinds |
| Stale reset times | Reset basis recorded; wake re-validates state; stale/past times fall back to conservative policy |
| Notified secrets leaks | Notification strings are fixed headlines + session prefix only |
| GUI automation abuse | No window injection exists in the codebase; PTY injection is opt-in and single-session |

## The injection boundary

PTY input injection is *available* (interactive workflows sometimes need it) but:

- disabled by default (`resume.allowPtyInjection: false`),
- gated per provider with ready-marker detection,
- never used to answer approval dialogs or permission prompts,
- never used while a strong alternative exists (`codex exec resume`, `claude -p --resume`, `gemini --resume`).

## Data stored locally

`~/.limitless-resume/state.db` — session metadata: provider, CLI version, session ref, workspace, FSM state, reset timestamps, retry counters, resume ops (argv, hashes, delivery state), event summaries. Delete the file to forget all history. No provider-identifying quotas, credentials, or transcript bodies are stored.

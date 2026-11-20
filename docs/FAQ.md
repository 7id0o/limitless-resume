# Frequently asked questions

## 1. Does LIMITLESS RESUME give me unlimited usage?

No. It waits for the provider's own quota window and then continues. It never bypasses a limit, rotates accounts or calls private endpoints.

## 2. What makes it different from restarting with `--continue`?

`--continue` often means "the latest conversation", which may be wrong. LIMITLESS persists the exact conversation ID captured from the provider and resumes that identity. If the identity cannot be established, it parks instead of guessing.

## 3. Is automatic resumption on by default?

No. `autoResume` defaults to `false`. Without an explicit opt-in, the session records the plan and waits for you.

## 4. Does waiting consume quota or network traffic?

No. A waiting session holds one local timer. It makes no provider request while waiting. Log and database reads are local.

## 5. How does it know when quota returns?

First choice: a structured reset event from the provider. Then an explicit timestamp, `Retry-After`, or a provider wall-clock message, each recorded with a `resetBasis`. If no timestamp exists and the conservative policy is enabled, a bounded check is scheduled and labelled **estimated**.

## 6. Could an "estimated" reset be early?

Yes. That is why it is never called a provider-confirmed reset. Delivery also re-checks policy and budgets, and repeated early limits count against retry bounds.

## 7. Will my terminal be reopened after a reset?

Only if you opt in with `--reopen-tui` or `resume.reopenTui=true`, and only when a conversation ID and a working PTY exist. Otherwise the documented headless continuation is used.

## 8. Why does it not continue while my TUI is still open?

A live process owns the conversation. Starting another agent would race it, and injecting keystrokes is unsafe. The default is to wait for the TUI to exit. A separate, explicit idle-handoff mode exists for verified quota-blocked TUIs.

## 9. Does idle handoff press keys or answer prompts?

No. It tree-terminates the verified idle process after a quiet period, confirms it is gone, then reopens the same conversation after the reset. It refuses to act while output is active or an approval prompt is visible.

## 10. Which providers are actually verified?

Codex is the strongest path. Gemini has a live post-reset daemon `COMPLETED` on the reference machine. Claude's exact-resume argv and stream parsing are verified at zero cost, but a live post-quota completion was not verified here. OpenCode identity and argv are verified; its live post-quota turn was not exercised. Cursor and Copilot are documented adapters and **not installed** in the reference environment. See [PROVIDERS.md](PROVIDERS.md).

## 11. Does an installed provider mean it is supported?

No. Support is per capability. A binary on `PATH` proves only that the binary exists.

## 12. Can I use my own model, flags or approval mode?

Yes. Arguments after `--` are forwarded as separate argv entries. Dangerous approval-bypass flags are never added by LIMITLESS. If you supply one, the UI warns you and the CLI prints a notice. Use such flags only in a workspace you trust.

## 13. Does it read my API keys or OAuth tokens?

No. It invokes the provider CLI and reads its output. Credential files are not parsed and credentials are not stored.

## 14. Does it approve permission prompts?

Never. Approval, authentication, billing and context-window blocks park the session for a human.

## 15. Where is data stored?

`~/.limitless-resume/state.db` holds session metadata, classified event summaries, resume-op records, audit rows and ownership. `config.json`, logs and control-plane token/port files sit beside it. Nothing is sent to a LIMITLESS server; there is no telemetry.

## 16. Does closing the desktop app stop my agent?

No. The daemon owns supervision. Closing the desktop window hides or closes a viewer only.

## 17. Does closing the terminal cancel a session?

No. A normal exit parks the session with its conversation intact. Only `pause` stops supervision, and only `cancel` marks it terminal.

## 18. What is the difference between Pause and Cancel?

Pause stops the supervised process and current wake, but preserves the session for later resume. Cancel explicitly terminates the process tree and marks the session `CANCELLED` permanently.

## 19. What does Archive do?

Archive removes a finished row from active views. It never deletes a provider conversation and refuses live processes or active recovery plans. It is currently a desktop UI action.

## 20. Can two supervisors resume the same session?

No. Ownership is claimed transactionally with pid, host, heartbeat and process-start identity. A second supervisor cannot own the same live session.

## 21. What happens if my computer restarts?

Sessions and wake times are durable. On the next daemon start, orphaned sessions are reconciled; a stale wake time becomes eligible immediately. No continuation is re-sent merely because the process restarted.

## 22. What if delivery was sent but not confirmed?

The resume-op ledger records `sent-unconfirmed`. LIMITLESS does not blindly resend. It either confirms from later agent activity or parks for your reconciliation.

## 23. Does it handle multiple providers simultaneously?

Yes. Each session has its own adapter, wake timer, retry budget and conversation identity. Concurrency is capped by `concurrency.maxActiveSessions`.

## 24. Does it work on Linux and macOS?

The code supports them and CI runs tests on Ubuntu and Windows. The reference environment for terminal fidelity, live provider evidence and desktop packaging is Windows 11. Provider CLI behaviour can differ by platform.

## 25. Is the Windows installer signed?

No. It is a per-user NSIS build and unsigned in this repository. SmartScreen may warn. Production releases should be signed in CI. Do not disable endpoint protection.

## 26. Can I use the UI without the desktop app?

Yes. `limitless ui --web` opens the loopback UI in your browser. Authentication still uses the one-time nonce and HttpOnly cookie.

## 27. Does the UI poll the server?

No for status. It uses Server-Sent Events. The log viewer alone tails its own file every two seconds, and only while open.

## 28. Why is my session "Needs you" if auto-resume is on?

Common reasons: authentication expired, billing/credits, an approval prompt, no exact conversation ID, a workspace change, a manual-only or dry-run policy, an exhausted retry/window/runtime budget, or a still-open TUI that owns the conversation. The exact reason is shown in the session.

## 29. Does it support Aider or Goose?

Aider is declared limited: it has no stable provider session ID or exact-resume interface here. Goose is unavailable. Neither is advertised as automatic recovery.

## 30. Can I delete the database to start over?

Yes, but not as a casual repair. Deleting `state.db` forgets every plan, session and audit row, and cannot be undone. Back it up and read [TROUBLESHOOTING.md](TROUBLESHOOTING.md) first.

## 31. Does it modify my project?

It does not edit source files. It writes provider output to logs, records workspace fingerprints, and launches the provider with the recorded working directory. The agent itself may edit files according to its permissions.

## 32. What if I change the project while it waits?

The fingerprint mismatch parks recovery. Review the change and run `limitless resume <id>` to accept it, or cancel.

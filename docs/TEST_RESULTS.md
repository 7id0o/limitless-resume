# Test Results Report

Environment: Windows 11 Pro (MINGW64/Git Bash), Node v22.19.0, vitest 5.0.5, TypeScript 5.9.3.
Run date: 2026-10-20 (final stabilization: SQLite concurrency + heartbeat crash-safety + multiline quota detection).
Update 2026-10-22 (UI + desktop shell round: control-plane hardening for the browser UI, Tauri 2 shell, real-process wake/timing fixes).
Update 2026-10-23 (exact-session repair round: Codex TUI identity precreation via `codex app-server`, dated reset times, Windows ConPTY kill crash).
Update 2026-10-27 (interactive CLI identity precreation, full-suite build/lock race fixes, first real exact-thread continuation delivery under the daemon).
Update 2026-10-28 (release hardening: zod 4.6.7 migration, UI assets verified in the npm tarball, direct exact-thread resume completed, npm beta publish completed, 0.1.1 docs/metadata patch prepared).
Update 2026-10-30 (production-hardening round: P0 quota-exit and duplicate-event fixes, true SIGKILL crash/restart recovery proven end-to-end, full suite 275 passed).
Update 2026-11-01 (production-readiness round: daemon OS-process crash/restart e2e, early-output buffering, vitest 5 migration, Codex 0.161.0/0.163.0 matrix, real daemon-driven post-reset attempt; full suite 280 passed on vitest 5.0.5).
Update 2026-11-03 (structured-envelope false-positive fix, glued JSONL hardening, live post-reset COMPLETED; full suite 285 passed).
Update 2026-11-04 (crash-recovery delivery gates: budget/retry/fingerprint/manual-only/autoResume/dryRun/manualWake enforced on the reconcile path; spaced-JSON guard and stop() unverified-retry metadata fix; full suite 294 passed).
Update 2026-11-05 (Gemini live daemon proof: real post-reset wake → exact-session resume → `COMPLETED` with one confirmed resume op; docs/verification refresh).
Update 2026-11-19 (final release hardening: daemon process-identity fencing, SQLite-contention crash fix, multi-window recovery under crash+lock, desktop installer built/installed/uninstalled, UI status accuracy, exact-arg forwarding through restart; full suite 392 passed).
Update 2026-11-19 (multi-provider round: per-capability matrix, real OpenCode adapter with exact session-id listing/resume argv, Cursor/Copilot documented adapters marked NOT VERIFIED, provider-specific bypass flags, capability UI, OpenCode supervisor lifecycle fix; full suite 413 passed / 18 skipped).
Update 2026-11-19 (real-world automation repair and Windows deployment: bounded semantic quota accumulator, late reset enrichment without duplicate windows, authorized conservative no-reset policy, durable wait-for-original-process plan, accurate dashboard counts/filters/archive, read-only reconciliation, same-wall-clock replay guard; full suite 434 passed / 18 skipped).

## Summary (current - 2026-11-19, real-world automation repair)

| Suite | Files | Tests | Result |
|---|---|---|---|
| Full repository suite (unit + mock e2e + real-process e2e + real-CLI integration + desktop smoke) | 57 | 434 active + 18 skipped | ✅ 434 passed, 18 skipped, 0 failed |
| Unit only | 32 | 286 | ✅ 286 passed |
| Integration only (installed-CLI, read-only) | 1 | 14 active + 18 skipped | ✅ 14 passed, 18 skipped |
| E2E only (mock + real-process + desktop smoke) | 24 | 134 | ✅ 134 passed |
| Clean install (`npm ci`, fresh node_modules) | — | — | ✅ 45 packages, 0 vulnerabilities |
| Clean-install copy (historical, before test-only additions) | 32 | 262 active + 6 skipped | ✅ 262 passed, 6 skipped, 0 failed |

2026-11-19 real-world repair/deployment gate: **57 files, 434 passed, 18 skipped (452 total), 0 failed, 167.30s**; typecheck/build/ui:build clean. This includes the real installed Codex 0.163.0 TUI quota-park → wake → exact-thread reopen test against a local fake endpoint, the multi-window crash+DB-lock recovery test, 20-parked/3-scheduled dashboard-accuracy tests, and read-only reconciliation tests. The final full run also caught and fixed a real reopened-TUI replay bug: after a successful resume, the old wall-clock quota line rolled to the next day and re-parked the healthy session; a same-local-wall-clock guard plus regression now prevents that. A natural provider quota reset was not available, so that one live-reset verification remains pending (the fake-endpoint path is not reported as a natural-reset pass). New regression coverage: 7 real-world interactive fragment/redraw tests, 7 interactive tail/idle/restart-plan tests, 5 dashboard-accuracy tests, 2 read-only reconciliation tests, 5 quota replay/stale-plan tests (including next-day clock roll), plus the existing multiline and mock no-reset cases.

Previous 2026-11-19 multi-provider gate: **54 files, 413 passed, 18 skipped (431 total), 0 failed, 140.93s**; typecheck/build/ui:build clean; `npm audit` 0 vulnerabilities; `ui/app.js` 33.9 kB. The earlier hardening gate on the same day was 52/392/6 (189.56s); the delta is the new provider tests and the Cursor/Copilot installed-CLI skips. The first multi-provider full run (412 passed) exposed one load-related detached-owner flake; the observation window was raised to the real 45s spawn time without weakening the assertion, and the final run passed. The 18 skips are: the intentionally gated billed real-CLI checks (`LIMITLESS_ALLOW_REAL=1`), the Cursor/Copilot installed-CLI tests (their binaries are absent here), and the desktop smoke when the built shell exe is absent/quarantined. None is reported as a pass. New tests in the hardening round: 13 daemon-identity unit + 6 daemon-identity cross-process + 1 multi-window crash/lock e2e + 8 session-status unit + 1 desktop-shell smoke. Multi-provider round adds 11 adapter/matrix unit tests and 6 real installed-CLI contract tests.

Typecheck (`tsc --noEmit`), build (`tsc -p`), and `ui:build` (esbuild 0.28.2, `ui/app.js` 34.1kb) clean; `npm audit` reports 0 vulnerabilities. The 6 skips are the intentionally gated billed-call integration tests (`LIMITLESS_ALLOW_REAL=1`). The Windows run prints benign `AttachConsole failed` lines from node-pty's console-list helper after short-lived PTYs exit; no test failed and no supervisor crashed. Final full-suite run on vitest 5.0.5 (2026-11-05, after the docs refresh): **35 files, 294 passed, 6 skipped (300 total), 0 failed, 205.08s**.

## Real-world automation repair evidence (2026-11-19)

| Check | Evidence |
|---|---|
| Dashboard is not a 23-Active blob | Isolated daemon at 1440×1050 with 2 verified live pids, 3 scheduled, 20 historical parked, 2 completed, 10 failed/cancelled: `docs/screenshots/dashboard-overview.png`. |
| Estimated vs confirmed | Waiting filter shows provider-confirmed continuations and one `conservative-policy` estimated check with the exact disclaimer: `docs/screenshots/dashboard-waiting-estimated.png`. |
| New session modes | Unattended (recommended) and Interactive are explicitly different; advanced settings are collapsed: `docs/screenshots/new-session-modes.png`. |
| Live installation reconciliation | `limitless reconcile` read 35 live sessions without writing: 12 historical, 3 scheduled, 10 exact re-armable, 7 missing identity, 3 need-human; no live agent was owned by the daemon. Rearming remains authorization-only. |
| Installed desktop UI | The installed Tauri 0.1.1 shell is connected to the migrated daemon pid 27128 and the live database: `docs/screenshots/desktop-live-overview.png`, `desktop-live-waiting.png`, `desktop-live-session-detail.png`, `desktop-live-new-session.png`. |
| Protected live process | The reconciliation report left pid 25348 and the live Codex session untouched; no live database write occurred. |

## Multi-provider round (2026-11-19)

| Area | Evidence |
|---|---|
| Capability matrix | `src/providers/capabilities.ts` defines 12 separately-tracked capabilities with `SUPPORTED / LIMITED / EXPERIMENTAL / UNAVAILABLE / NOT VERIFIED`. Rendered by `limitless providers` and the UI; no blanket badge. Unit tests assert the distinctions (Codex full, Gemini index-limited, Cursor/Copilot not verified). |
| OpenCode | Installed 1.19.6. Real read-only contract: `opencode session list --format json` returns exact `ses_…` ids; `opencode run --format json` event envelopes carry `sessionID`; resume argv is `opencode run --session <id>` (no `--continue`/latest). Adapter also resolves a shadowing Windows npm shim to a working binary. |
| Cursor CLI | Adapter built from current official `-p`, `--output-format stream-json`, `--resume <chat-id>` docs; `session_id` parsed from init/result. CLI absent → every runtime row `NOT VERIFIED`; not claimed live. |
| Copilot CLI | Adapter supplies a UUID through `--session-id` and resumes with `--resume=<id>`; plain-text output. CLI absent → `NOT VERIFIED`. |
| Safety | Provider-specific bypass flags are never injected; explicit `--auto`/`--force`/`--allow-all`/`--yolo` are warned. Exact-id paths never fall back to `--continue`/latest. |
| UI | Real rendered proof via CDP at 1440×1050: provider cards show version, installed state, each capability status and the exact limitations. Overview remains unchanged/lightweight. |
| Supervisor lifecycle | New mock e2e (`Test 2b`) drives the REAL supervisor with an OpenCode-shaped JSONL child: exact `sessionID` capture, exact `--session` resume, confirmed continuation, `COMPLETED`, one resume op. It exposed a real exit-classification bug: after a resumed run the historical `lastKind=QUOTA_EXHAUSTED` made a clean exit look like "exited after quota" for providers without a completion event. The supervisor now clears `lastKind` when a resume run starts, and treats the first OpenCode envelope as delivery confirmation. |
| Cost | No provider prompt/quota was spent; only version probes and session listing. |

## Final release hardening — defects found and fixed (2026-11-19)

| # | Defect (evidence) | Fix / proof |
|---|---|---|
| 1 | Daemon pid file was a bare PID; a recycled PID could be reported as the daemon, block starts, or be killed by `daemon stop`. | `src/daemon/processIdentity.ts`: pid + process-start token + instance id + host + phase + heartbeat; OS start-time verified (Windows PowerShell `[DateTimeOffset]`, Linux `/proc`, macOS `ps`); legacy integer files adopted only when the command line proves a LIMITLESS daemon. 13 unit + 6 cross-process e2e (`daemon-identity.test.ts`). |
| 2 | Concurrent `daemon start` was check-then-spawn (two daemons possible); success was reported before the child was ready. | Cross-process lock serializes starts; readiness waits for the child's own verified record; `daemon status` reports `identity verified by start-time`; unverified live processes are never killed. Concurrent-start e2e elects exactly one pid. |
| 3 | **Daemon-killing crash**: a SQLITE_BUSY from `setSessionFingerprint` inside `prepareWait` threw out of the child-stream callback and terminated the whole daemon during a held write lock (wake stranded). | Post-plan fingerprint/INFO writes are best-effort (state + wake were already durable); provider output has a retry boundary (`handleLineSafe` / `output-retry`) and interactive handling is guarded. New e2e SIGKILLs the daemon mid-wait, restarts it, holds the DB write lock across the second wake, and still reaches `COMPLETED` with exactly 2 confirmed ops and one conversation id. |
| 4 | `limitless ui` searched `desktop/tauri/target/...`, but cargo outputs to `desktop/tauri/src-tauri/target/...`; the built shell was never found. | Discovery now checks the real cargo paths, installed per-user locations, and `LIMITLESS_UI_EXE`. Desktop smoke launches the REAL exe. |
| 5 | First-run `limitless ui` crashed with `ENOENT ... .limitless-ui-boot` when the control/log directory did not exist yet. | Directory creation moved before the boot marker; regression covered by the desktop smoke on a fresh temp config. |
| 6 | Desktop versions disagreed (Tauri 0.1.0 vs npm 0.1.1) and `bundle.active` was false. | Synchronized 0.1.1 in `tauri.conf.json` + `Cargo.toml`; NSIS per-user bundle enabled; installer built (1.81 MiB), silently installed to a temp dir, version-verified (ProductVersion 0.1.1), and uninstalled with no registry residue. The INSTALLED exe (not just the cargo build) was launched through `limitless ui` via `LIMITLESS_UI_EXE` and passed the same handoff/single-instance/GUI-kill smoke test. |
| 7 | UI did not distinguish “process running” from “automatic recovery armed”; a waiting session without a conversation id looked resumable. | Server-derived `status` per session (`src/ui/sessionStatus.ts`) + health DB probe; UI shows process/armed/needs-you badges and the exact NOT-armed reason, plus a degraded-DB warning. 8 unit tests. |
| 8 | Provider args were not explicitly proven to survive a daemon restart before the second window. | The multi-window e2e now seeds `--yolo --model kept-model`, crashes/restarts the daemon, and asserts the final resumed argv still carries both flags. |

Baseline note: the first full-suite run before these changes was 362 passed / 1 failed / 6 skipped; the single failure (`stop from an INDEPENDENT CLI process`) passed in isolation and in the final full run, and is treated as load-related. No assertions were weakened.

## Gemini live daemon proof (2026-11-05)

The daemon-level Gemini `COMPLETED` leg — previously blocked by free-tier quota — was re-run against a real Gemini CLI 0.53.1 session and passed end-to-end on Windows 11.

| Step | Observation |
|---|---|
| Real session creation | `gemini --skip-trust --session-id 66d0bbb6-f409-4834-a392-8327b7604eb1 --model gemini-2.5-flash -p <story prompt>` exited 0 (508 stdout chars); JSONL `C:\Users\kanto\.gemini\tmp\ws-20261104\chats\session-2026-11-05T11-39-66d0bbb6.jsonl`; `--list-sessions` resolved the exact UUID |
| Seeded supervision row | session `05f4f8c1-4699-4e1a-977b-b9037c0f9435`, provider `gemini`, `sessionRef=66d0bbb6-…`, state `WAITING_FOR_RESET`, `wakeAt=1793878787854`, isolated workspace/state DB under `C:\Temp\opencode\live-gemini-daemon5` |
| Daemon start | real daemon started (pid 6920) and adopted the pre-seeded row through the restart-orphan recovery path (`reclaimed restart-orphaned session=05f4f8c1… (state=WAITING_FOR_RESET)`) |
| Wake + resume | `WAITING_FOR_RESET → CHECKING_AVAILABILITY` (wake fired) → `RESUMING` (availability verified) → exactly one `resume-op-committed` (`op=fd2785bd-f507-42b6-951b-2f591f1269b8`, mode `exec-resume`, `sent-unconfirmed`) |
| Confirmation + completion | `RESUMING → RUNNING` (resumed agent output observed; continuation confirmed), `agent-exit code=0 signal=null`, `RUNNING → COMPLETED` (`resumeOpState=confirmed`, `resumeOps=1`, `retryCount=1`, `usageWindow=0`) |
| Result artifact | `C:\Temp\opencode\live-gemini-daemon5\proof-result.json` → `"ok": true`, `finishedAtUtc=2026-11-05T11:41:10Z`; daemon stopped cleanly afterward |

Residual (documented, not a failure): Gemini 0.53.1 can drop a session from `--list-sessions` after a completed resume, so a *second* automatic resume may park `WAITING_FOR_USER`; free-tier daily request caps still apply. Claude's live daemon leg remains unproven until the user authenticates `claude` (the stored OAuth session is expired/zero-length in this environment).

## Crash-recovery delivery-gate round (2026-11-04)

| # | Gap | Result | Evidence |
|---|---|---|---|
| 1 | `reconcileInterrupted()` could resume a crashed session without honoring delivery policy (budget, retry exhaustion, `manualOnly`, `autoResume`, `dryRun`, `manualWake`) | ✅ Closed | the reconcile path now applies the same gates as `wakeCheck`: budget expiry → `PAUSED` + audit, retry exhaustion → `WAITING_FOR_USER`, manual-only/autoResume-off → park, dry run → `PAUSED` with no delivery, manualWake → exactly one authorized attempt (flag consumed before delivery) |
| 2 | Restart recovery skipped the persisted workspace-continuity check | ✅ Closed | `fpAtQuota` is restored from session metadata and compared before delivery; an external workspace change parks `WAITING_FOR_USER` instead of resuming into a changed tree |
| 3 | Spaced JSON events (`{ "type": ... }`) could fall through to text rules | ✅ Closed | `handleLine` JSON candidate regex accepts optional whitespace; `tests/e2e/regressions.test.ts` Test B10 covers spaced `thread.started` + `turn.completed` |
| 4 | A retried `stop()` after an unverified kill could report "no child process" and release ownership | ✅ Closed | process metadata is cleared only after a verified termination; `tests/e2e/termination-failure.test.ts` retries `stop()` and asserts the original pid is still targeted |

Gate regressions: 7 new tests in `tests/e2e/orphan-recovery.test.ts` (autoResume off, manualOnly, dryRun, manualWake exactly-once, budget expired, retry exhausted, fingerprint mismatch). `tests/unit/stateMachine.test.ts` also asserts the recovery-only `RUNNING → PAUSED` budget edge. Residual: a `RUNNING` crash with no persisted fingerprint cannot be continuity-checked, and a `RESUMING` crash where the agent itself wrote to the workspace may conservatively park — both fail safe with no delivery.

## Production-readiness round (2026-10-31 → 2026-11-01)

| # | Gap | Result | Evidence |
|---|---|---|---|
| 1 | Real daemon crash/restart e2e | ✅ Closed | `tests/e2e/cross-process-cli.test.ts`: a real `daemon start` is SIGKILLed while the session waits; a restarted daemon adopts the orphan through `findOrphanable()`, wakes it, resumes the exact session exactly once, `resumeOpState === "confirmed"`, `COMPLETED` (1 passed / 9 skipped, 20.2s standalone) |
| 2 | Real daemon-driven post-reset turn | ✅ Closed | 2026-11-03 authorized run: reset credit redeemed, daemon reclaimed seeded session `9a316acb-d3b7-492c-9eca-28123604a448` for real thread `01a19ee0-0c2b-7993-bc23-f77f8aa63909`, woke at `wakeAt=1793666863272`, delivered exactly one `exec-resume` op (`resumeOpState=confirmed`), and reached `COMPLETED` at `2026-11-03T00:49:33.002Z`; daemon pid `34852` stopped cleanly. |
| 3 | Interactive-exit semantics documented | ✅ Closed | `docs/KNOWN_LIMITATIONS.md` now records interactive TUI exit 0 → `WAITING_FOR_USER` as formally accepted, and `README.md` records Codex 0.161.0/0.163.0 verification |
| 4 | Codex version matrix | ✅ Closed | 0.163.0 + isolated 0.161.0: resume argv ordering accepted on both (fabricated id → `no rollout found`; TUI resume → `stdin is not a terminal`), zero billing; `thread/start` + `thread/name/set` live-probed on both app-server versions. Documented, no min-version guard added |
| 5 | Vitest 5 migration | ✅ Closed | `vitest ^5.0.5` + `esbuild ^0.28.2` (ERESOLVE workaround), removed deprecated `poolOptions`; full suite `35 files, 285 passed, 6 skipped (291)`, `npm audit` 0 |
| 6 | Early-output race | ✅ Closed | `src/supervisor/process.ts` buffers early stdout/stderr lines (1 MB cap) and PTY chunks until consumers attach; `tests/unit/process-early-output.test.ts` 2/2 |
| 7 | `item.completed` error misclassified as `COMPLETED` | ✅ Closed | Found in the 2026-10-31 live probe: the literal `item.completed` satisfied the textual completion rule. `src/detect/rules.ts` now excludes structured JSON envelopes from completion rules; `tests/unit/quota-stream.test.ts` covers the error item and keeps `turn.completed` authoritative |

Residual: none on the real-provider `COMPLETED` leg - it was live-proven on 2026-11-03. The live probe did prove the previously unproven production legs — wake, continuation delivery, exactly-one resume-op confirmation, and the agent exit path — under the real daemon. The account quota was subsequently reset, and the authorized 2026-11-03 run reached `COMPLETED`.

## Structured-event false-positive round (2026-11-03)

| # | Defect | Root cause -> fix | Regression tests |
|---|---|---|---|
| 1 | Real `codex exec --json` command output containing the literal `backoff / backing off` produced spurious `RATE_LIMIT_TRANSIENT` events (`source:"text"`, confidence 0.6) | `handleLine` classified the full JSON envelope with text rules even after parsing structured candidates; `STRUCTURED_ENVELOPE` now suppresses text rules for clean JSON so `item.completed` command output cannot self-match. Structured events carry `raw`/`requiresReset` for reset-time parsing | `tests/unit/quota-stream.test.ts`: command output never text-scanned, glued output stripped, `item.completed` quota/context mapping |
| 2 | Newline-stripped (glued) JSONL starting directly with `{` lost every event because the whole blob was treated as one clean JSON line | `handleLine` now treats a line as clean only when `adapter.parseStreamLine(trimmed).candidates.length > 0`; otherwise it splits with `splitStructuredSegments` | `tests/e2e/regressions.test.ts` Test B9: glued `thread.started`+`turn.completed` reaches `COMPLETED`; live probe replayed in clean, glued-prose and glued-json modes produced exactly one `COMPLETED`, zero `RATE_LIMIT_TRANSIENT` |

Live proof: `C:\Temp\opencode\false-positive-probe.jsonl` (real Codex thread `01a1a125-ed80-7880-bb8d-e4fdf42f67f0`) replayed through the harness in all three modes produced exactly one structured `COMPLETED` (0.99) and zero `RATE_LIMIT_TRANSIENT` events. The real post-reset daemon run reached `COMPLETED` as recorded above.

## Production-hardening round (2026-10-30)

Two supervisor P0 defects were closed with regressions on the originally-broken execution paths, and the previously unproven crash/restart path is now proven end-to-end.

| # | Defect | Root cause → fix | Regression tests |
|---|---|---|---|
| 1 | A session could be stranded in `RUNNING` when the agent exited immediately after reporting quota exhaustion | `onAgentExit` now checks `lastKind === "QUOTA_EXHAUSTED"`: if a wake is already planned (`nextWakeAtMs` or a pending `quota-reset` timer) the session state is preserved for the scheduled resume; otherwise it parks `WAITING_FOR_USER` and notifies `recovery-failed` instead of pretending the session is still running | `tests/e2e/audit-fixes.test.ts`: the `weak-quota-exit` mock (weak quota, clean exit 0) parks with `WAITING_FOR_USER`, no wake, zero resume ops, exactly one QUOTA event; the planned-retain case stays `RUNNING` and does not notify |
| 2 | Non-INFO events were appended twice (once in `handleLine`, once in `applyEvent`) | `applyEvent` is the single persistence sink for text, structured, interactive-accumulator and confirmation paths; the INFO throttle keeps its one append | `tests/e2e/audit-fixes.test.ts` event-count assertions |
| 3 | True crash/restart recovery was unproven | no production defect found — test 4 now proves the full path: a real CLI process is SIGKILLed while `WAITING_FOR_RESET`; a NEW `SessionManager.recoverAndSupervise()` discovers the dead-owner session through the same `findOrphanable()` path the daemon uses, claims it, wakes it, resumes the EXACT conversation, and completes | `tests/e2e/cli-lifecycle.test.ts` test 4 (11.7s in the full suite): exactly one resume op, exact `sessionRef`, `COMPLETED` |

The wake path was independently proven: the new manager logged `"Resume successful — task continuing — continuation delivered via ...mock-codex.cmd (awaiting confirmation)"` followed by `"Session completed — codex session …"`, with no production patch needed for wake scheduling.

## Exact-session CLI + live delivery round (2026-10-27)

| # | Defect | Root cause → fix | Regression tests |
|---|---|---|---|
| 1 | A real interactive `limitless run --provider codex` launched the TUI without persisting a provider conversation id first, so a later automatic continuation had no exact thread to resume | the CLI now calls `precreateSessionRef()` (`src/supervisor/identity.ts`) before `adapter.launch`, passes the returned `sessionRef` into the launch spec, and persists `masterArgv`; the supervisor uses the same helper for fresh interactive launches. Failure warns + audits and still launches without inventing an id | `tests/unit/supervisor-identity.test.ts` (supervisor path), `tests/e2e/cli-interactive-identity.test.ts` (real CLI + node-pty + `tui-quiet`: persisted UUID, `codex resume <uuid>` in argv, exactly one matching rollout) |
| 2 | The real interactive CLI did not exit after the agent ended; native ConPTY handles kept the Node event loop alive | explicit `process.exit(0)` after `store.close()` in the interactive branch (listener cleanup alone cannot release native handles) | `cli-interactive-identity` asserts the probe exits `0`; real probe previously hung until killed |
| 3 | Full-suite regression Test B intermittently logged `Error: database is locked` in the detached child | the test opened a read-only `Store` immediately after detach; its constructor still runs schema-init writes while the child may be switching `journal_mode = WAL` (that pragma ignores `busy_timeout`) | Test B waits for the mock child's `.limitless-received-args.json` readiness marker before opening `childStore`; failure-only diagnostics dump the child log |
| 4 | E2E suites could race a concurrent `tsc` build of `dist` | `ensureDistBuilt()` builds once per process and serializes across vitest workers with a lock file + stale-lock recovery | full suite green under parallel forks |

### Live evidence (real Codex, isolated scratch)

- Created real Codex thread `01a17067-6ed1-7b61-9ccc-f7befa8e4e37` through `codex app-server`; a real interactive CLI probe persisted genuine `sessionRef` `01a1715c-f4a5-7c20-858c-b577be0c794d` and its rollout file exists at `C:\Users\kanto\.codex\sessions\2026\10\25\rollout-2026-10-25T07-41-20-01a1715c-f4a5-7c20-858c-b577be0c794d.jsonl`.
- Seeded a `WAITING_FOR_RESET` session (`ca49faf7…`) on an isolated state DB with a near-future wake and the real thread id. The daemon restored it, woke, transitioned `WAITING_FOR_RESET → CHECKING_AVAILABILITY → RESUMING`, committed exactly ONE resume op, and delivered:
  `codex exec resume 01a17067-6ed1-7b61-9ccc-f7befa8e4e37 <continuation> --json --skip-git-repo-check`.
- Real provider returned the quota limit; the supervisor re-parked until the parsed reset time (`08:57:02Z`) and later transitioned to `PAUSED` when the seeded unattended budget expired before that wake. This proves exact-thread delivery and re-park under the daemon, not a successful post-reset turn.
- Direct `codex exec resume` on the same thread at `2026-10-27T19:07Z` initially returned `You’ve hit your usage limit … try again at Oct 28th, 2026 12:36 AM`. After the reset window, a direct exact-thread retry succeeded: `thread.started` returned the same thread id, `item.completed` contained `OK`, and `turn.completed` reported usage. stderr contained an MCP auth error from the `rmcp` transport worker, but the turn completed. The command exit code was not captured because PowerShell surfaced the stderr as `NativeCommandError`; triage/documentation remains. This proves the core exact-thread resume path end-to-end, while a daemon-driven post-reset turn remains to be re-observed. Live `Q.U.E.S.T.E.R` session/processes were not touched.

## Release hardening round (2026-10-28)

- Upgraded `zod` from `^3.25.76` to `^4.6.7`; `npm run typecheck` clean, full suite green, and `npm audit --omit=dev` reports `0` production vulnerabilities. Full `npm audit` still reports 3 dev-only advisories (`vitest`/`@vitest/mocker`/`tinypool`) whose fix requires the breaking vitest 5 migration.
- `npm pack --dry-run` after the `files` edit: 93 entries, `191,955` bytes packed / `760,072` bytes unpacked, including `ui/index.html`, `ui/app.js`, and `ui/app.css`.
- `package.json` `repository.url` corrected to `git+https://github.com/7id0o/limitless-resume.git`; README clone command now uses the real URL.
- Published `limitless-resume@0.1.0` to npm. `npm view limitless-resume dist-tags --json` reports `latest: 0.1.0` and `beta: 0.1.0`. The registry also retains the `0.0.0-stage` staged-publishing placeholder (`stub: true`); it is not the release. Auth verified as `7id0o` with 2FA enabled.
- Registry tarball verified: 93 files, `192.0 kB` packed / `760.1 kB` unpacked, shasum `43646a8d966592368360fd9fcba9d102de0cb754`, integrity `sha512-t+ObwaFgBwpWrZgzDr1+5kc8e5UPah6DE4+6C55LL3n1N0YHzBwlu9aZVjrcKGdu200n5By+hXlMUYllVlyq6Q==`; includes `dist/`, `ui/`, docs, and bin.
- Clean install from the registry tarball in a fresh directory succeeded; `limitless --version` reported `0.1.0` and `limitless --help` rendered. Remaining release caveats are the daemon-driven post-reset turn, true crash/restart e2e, interactive-exit semantics, and `rmcp` stderr triage.
- `0.1.1` is a docs/metadata-only patch that republishes this corrected release status and removes accidental post-publish `package.json` normalization fields; no runtime changes. Its intended dist-tag is `beta`.

### Release recommendation (2026-10-28)

Treat `0.1.0` and `0.1.1` as beta/early-access. Do not promote either to GA yet. GA blockers:

- A daemon-driven post-reset turn has not been re-observed; the daemon path is proven through exact-thread delivery and re-park, not a successful post-reset completion.
- ~~True crash/restart end-to-end recovery remains unproven.~~ Closed 2026-10-30: test 4 SIGKILLs a real CLI during `WAITING_FOR_RESET` and a new manager recovers the exact conversation through the daemon's discovery path. Residual: the daemon OS process itself and a real post-reset turn under it remain unobserved.
- Interactive-exit semantics are unresolved: a mock TUI exit `0` currently yields `WAITING_FOR_USER`, not `COMPLETED`.
- The exact-thread `codex exec resume` command exit code was not captured, and the `rmcp` stderr auth error is untriaged.
- Older Codex `thread/name/set` behavior and `codex --yolo resume` flag ordering remain unproven.
- Three dev-only audit advisories remain (`@vitest/mocker`, `tinypool`); production dependencies are clean.

## Exact-session repair round (2026-10-23)

| # | Defect | Root cause → fix | Regression tests |
|---|---|---|---|
| 1 | A real interactive Codex task could not be resumed: the supervisor held only the LIMITLESS session UUID, which `codex resume` rejects, and a restart had no provider conversation id to restore | interactive TUI launches now precreate a durable named Codex thread over `codex app-server --listen stdio://` (`thread/start` → UUIDv7 `thread.id`, `thread/name/set` to force rollout persistence) via `CodexAdapter.prepareSessionRef()`, persist the UUID as `sessionRef`, then launch `codex resume <uuid>`; failure warns + audits and still launches, but never invents an id | `tests/unit/supervisor-identity.test.ts`: supervisor-level precreation through the mock launcher (`version-drift`) asserts the persisted UUID, `resume <uuid>` in `masterArgv`, exactly ONE rollout whose id matches `sessionRef` and whose name is `limitless-<session.id>`; `tests/unit/codexThread.test.ts` covers app-server protocol + flag mapping |
| 2 | `Try again at Oct 27th, 2026 2:15 PM.` produced no reset time (only time-only wall-clock formats were parsed) | `parseDatedLocalTime()` runs before wall-clock rules and handles month-name + day + year + time with optional ordinal/meridiem; rejects DST-invalid wall times, implausible years, and stale/too-far deadlines; reports honest `provider-local-clock` basis | `tests/unit/resetTime.test.ts` asserts exact local fields for `Oct 27th, 2026` and `October 27, 2026`; `tests/unit/multiline-quota.test.ts` keeps the verbatim real message end-to-end |
| 3 | `supervisor-identity` teardown produced an uncaught `Error: Signals not supported on windows.` after the test had passed | node-pty `WindowsTerminal.kill(signal)` throws asynchronously from a socket callback when a signal is passed; supervisor stop used `SIGKILL`/`SIGTERM`. The PTY wrapper now calls `p.kill()` without a signal on Windows (POSIX keeps signal escalation), which also covers Ctrl-C/SIGTERM forwarding | `tests/unit/supervisor-identity.test.ts` teardown plus the PTY e2e suites run clean (`pty-fidelity`, `pty-quota`) |

SQLite lock-safety, heartbeat crash-safety, multiline quota association and the automatic-resume timing below remain as documented in the 2026-10-20 round.

## Historical summary (after the 2026-10-20 final stabilization pass)

| Suite | Files | Tests | Result |
|---|---|---|---|
| Unit (parser, classifier, FSM, store, scheduler, coordinator, quota/stream, tree-kill, control-plane, audit-fixes, sqlite-concurrency NEW, multiline-quota NEW, heartbeat-safety NEW) | 14 | 109 | ✅ 109/109 passed |
| Mock e2e matrix + Phase-7 regressions + audit-fixes e2e + termination-failure + orphan-recovery (11) | 5 | 58 | ✅ 58/58 passed |
| Cross-process CLI (defects 3/4/5/13, real independent processes) | 1 | 9 | ✅ 9/9 passed |
| Multi-process DB writers (TEST B/C/D, NEW — 4 real node processes + real cross-process write-lock holder) | 1 | 3 | ✅ 3/3 passed |
| Real-CLI integration | 1 | 17 (11 active) | ✅ 11 passed, ⏸️ 6 SKIPPED (billed-call opt-in `LIMITLESS_ALLOW_REAL=1`) |
| **Total** | **22** | **196** | ✅ **190 passed**, ⏸️ **6 intentionally skipped** |

Typecheck: `tsc --noEmit` clean. Build: `tsc -p` clean. `npm pack --dry-run` exit 0 (79 files); the packed tarball installed into a fresh directory launches (`npx limitless --version` → `0.1.0`) and `limitless doctor` runs with exit 0.

## Final stabilization round — SQLite lock crash, heartbeat crash-safety, multiline Codex message (2026-10-20)

The user-observed production crash — `Error: database is locked` at `Store.heartbeat` killing the whole supervised session right after Codex hit its limit — was independently reproduced and its mechanism eliminated:

**Reproduction (exact, executable):** two `node:sqlite` connections to one file; connection A's failed statement left `A.isTransaction === true` (no rollback on the exception path); connection B's `heartbeat` then failed with `ERR_SQLITE_ERROR / errcode 5 / "database is locked"` until A was closed.

| # | Defect | Root cause → fix | Regression tests |
|---|---|---|---|
| §1 | Unprotected `BEGIN`/`COMMIT` pairs across every Store write method — any constraint/busy error left a HALF-OPEN transaction that locked other processes out of the database | every multi-statement write now runs through a single `withTransaction` wrapper: `BEGIN IMMEDIATE` → work → `COMMIT`, with a **guaranteed `ROLLBACK` on any failure path**; failures rethrow with the operation name + SQLite status (actionable, never silent) | TEST A (`tests/unit/sqlite-concurrency.test.ts`): duplicate resume-op insert through connection A → constraint error; connection B heartbeat/write succeed IMMEDIATELY; connection A itself keeps working (rollback proven); repeated failures don't accumulate state |
| §1.1 | No busy handling at all — a contended write failed instantly instead of waiting | bounded `PRAGMA busy_timeout = 5000` on every connection + WAL journal + `synchronous = NORMAL`; busy errors are classified (`isSqliteBusy`, SQLITE_BUSY=5/SQLITE_LOCKED=6) so callers handle contention as contention | TEST C (`tests/e2e/multi-process-writers.test.ts`): a REAL process holds `BEGIN IMMEDIATE` for 7s; a heartbeat fired during the hold waits the bounded busy window, fails with a CLASSIFIED busy error (never hangs, never crashes), and recovery succeeds as soon as the lock releases; TEST D: repeated heartbeats under persistent contention stay alive with classified errors and recover |
| §1.4 | Store constructor ran schema DDL + migrations on every connection with blanket `catch { /* concurrent */ }` suppression | schema init/migration is serialized in one `BEGIN IMMEDIATE` transaction with bounded retries and explicit, actionable errors; readers on an up-to-date DB execute zero DDL (read-only stores verify structural presence instead); `readOnly` now has defined semantics: refuses writes with a clear error, bootstraps schema only on a missing/empty file (first-run display commands), never on an existing non-empty db; control-plane commands (`pause`/`stop`/`cancel`) open writable stores by design | read-only semantics matrix (reads OK, writes refused with actionable error); concurrent startup serialization covered by multi-process suite (4 workers open the same db simultaneously) |
| §1.5 | `claimSession()` checked ownership BEFORE starting its write transaction and then did an unconditional UPSERT — two competing supervisors could both pass the probe in the check-then-write window and BOTH "win" | the entire claim decision now runs INSIDE `BEGIN IMMEDIATE` (cross-process serialization is SQLite's write lock itself, not a probe window); final write is a CONDITIONAL replace of the exact row that was inspected; fenced by `owner_pid_start_ms` process-start tokens (PID-reuse cannot masquerade; same-process reclaims verify the start token); `releaseSession` deletes only rows owned by THIS host+pid+start-token; `heartbeat` refreshes only OUR row | claim matrix: unowned→claim, live fresh owner→refuse (real spawned process), dead owner→steal, release is scoped (cannot wipe a foreign/fresh row), heartbeat cannot refresh another process's row, PID-start-token fencing; race coverage in multi-process suite (4 workers × claim loops → exactly one live owner per session, zero claim path failures) |
| §2 | Heartbeats were fire-and-forget async callbacks: a rejected DB op became an UNHANDLED REJECTION that terminated Node (the crash in the stack trace) | `heartbeatTick` is fully exception-guarded: serialized (never overlapping), every failure classified + logged without sensitive data, retried on a bounded jittered band (1–2s), NEVER cancels the independent quota-reset timer, always reschedules unless terminal; after 5 consecutive failures a documented DEGRADED state is entered (notify once, no continuation launches, no false ownership, existing plan preserved, probes continue; auto-recovery when SQLite returns); scheduler timer callbacks catch sync throws AND rejected promises centrally | `tests/unit/heartbeat-safety.test.ts`: transient failures → tick never throws, heartbeat keeps rescheduling, quota timer untouched; persistent failures → degraded mode, session record not corrupted into a false state, recovery clean; a simulated throwing async tick → no escape, quota timer intact |
| §3 | The real Codex multiline message (`You've hit your usage limit…\n… try again at 10:28 PM.`) detected the quota on line 1 but NEVER associated line 2's reset time; multi-plan risk on terminal redraws | new `InteractiveEventAccumulator` (`src/detect/interactiveAccumulator.ts`): holds ONE pending interruption across a bounded horizon (≤4 lines / 2000 chars), strips ANSI/OSC + `\r` redraws, handles CRLF + random chunk splits, dedupes redraws (one logical interruption → one recovery plan), associates a later line's reset time with the SAME event, provider-rules stay separate (no codex/claude/gemini conflation); supervisor edge: an already-WAITING session treats duplicate quota messages as no-ops and safely UPDATES the existing plan when a later, different authoritative reset time arrives | TEST E (`tests/unit/multiline-quota.test.ts`): the verbatim real message through one-string / two-lines / random chunk splits / ANSI codes / CRLF / redraw repetitions → exactly ONE `QUOTA_EXHAUSTED` event with `reset_at_ms` resolved from "10:28 PM"; horizon flush without reset info emits one event (no unbounded buffering); unrelated conversation text never classified as quota; 200 redraw pushes never grow dedupe memory |
| §4 | A still-open interactive agent + a scheduled headless resume could produce TWO live coding agents on the same conversation/workspace | `deliverResume` two-agents guard: before ANY continuation delivery, if the original child process (active child pid or recorded `detachPid`) is STILL ALIVE, the supervisor refuses to spawn, parks `WAITING_FOR_USER` with the exact pid + the exact manual command, notifies the user, and commits no resume op; once the original process exits naturally, the pending wake delivers the exact-session continuation normally (documented, no silent process killing) | `tests/unit/heartbeat-safety.test.ts` TEST I: wake with a STILL-ALIVE original child (real spawned process) → `WAITING_FOR_USER` reason contains the pid, ZERO resume ops committed, no mock agent spawned, child untouched |

**Doctor hardening (§11):** `limitless doctor` now checks node ≥22, provider executables + exact-resume capability, state-db readability with non-blocking read probes, stale ownership records + unfinished sessions with a SPECIFIC repair action each (`daemon start` adopts them; never deletes), daemon status, package-vs-built version marker (`src/core/version.ts`), and config/state/log paths. Verified live: reports the real stale record and exit 1 where repair is needed; version check `✓ 0.1.0 matches built bundle`.

**Windows hardening (§7):** all process work in this round is Windows-first by construction (real child-process spawns, real independent node processes for the DB-concurrency suite, tree-kill verification unchanged); the CI matrix now runs Windows + Linux on every push, `npm ci`-based (was `npm install`), including the database-concurrency reproduction and `npm pack --dry-run`.

Clean-install verification this round: `npm pack` → tarball → fresh dir → `npm install <tarball>` → `npx limitless --version` (0.1.0) → `npx limitless doctor` — all exit 0.

Real-provider integration status is UNCHANGED by this round (no new billable calls): codex/claude/gemini probes + zero-billing argv verification remain as documented below; real billed quota-reset recovery was mock-verified at the time of this round; it was later live-proven on 2026-11-03 (see the structured-event round), with `LIMITLESS_ALLOW_REAL=1` still the opt-in.

## UI + desktop-shell round — 2026-10-22

| Suite | Files | Tests | Result |
|---|---|---|---|
| Unit: 18 files incl. ui-shell (NEW: 13 — bundle/asset correctness, nonce→cookie handoff incl. replay + expiry, unauth 401, SSE push, shell↔CLI contract) | 18 | 159 | ✅ 159/159 |
| E2E: 11 files incl. acceptance lifecycle | 11 | 85 | ✅ 85/85 |
| Typecheck | — | — | ✅ `tsc --noEmit` clean |

Fixes this round (real bugs, with regressions):

| # | Defect | Fix | Test |
|---|---|---|---|
| 1 | SPA fallback served `index.html` for MISSING assets (`.js`/`.css`) with HTTP 200 — a broken or mistyped UI silently rendered nothing while tests "passed" | fallback now only applies to extension-less navigation paths; missing assets 404 | `tests/unit/ui-shell.test.ts` (asset naming/fallback cases) |
| 2 | `tests/e2e` auto-continue acceptance tests failed: fixtures inherited the production default `postResetExtraDelayMs = 60_000`, so automatic wakes landed ~62s after the quota while the tests' accountability windows were 10–45s | corrected 2026-10-23: fixtures do NOT zero the extra delay; they keep the 60s production default and shorten only the safety margin (`resumeSafetyMarginMs: 100`), and the accountability windows wait for the real deadline. The production default and its exact-once math (reset + 120_000 + 60_000) are pinned in `tests/unit/quota-timing.test.ts` | all e2e green, including cli-lifecycle test 2, blockers B2/B3, cross-process defect-5 pair |
| 3 | `probe` findings unchanged into the suite: unauthenticated `/api/*` returned 401 (never leaked), nonce replay → 403, `sessions-changed` SSE push demonstrably fired after a write burst — pinned as permanent regressions | — | `tests/unit/ui-shell.test.ts` |

Artifacts verified live this round: `ui/app.js` 32 KB minified bundle served by the daemon's control plane (`staticDir: ui/`); Tauri 2 shell `limitless-resume-ui.exe` 8.2 MB release build, launched with `--ctl-port/--handoff-nonce/--minimized` per the CLI contract; handoff nonce → HttpOnly cookie exchange traced end-to-end (307 → cookie → authenticated API).

Performance capture (Phase 11, `docs/PERF_CAPTURE.md`): CLI cold start ~158 ms median; store writes ~8,493 ops/s (500 sessions × create+event+update, WAL); control-plane `/api/health` 3.8 ms median / 6.5 ms p95; UI bundle 32 KB; shell binary 8.2 MB.

`npm audit`: 3 advisories, ALL dev-only (vitest ≤4.1.10 toolchain: @vitest/mocker moderate, tinypool critical — path traversal / prototype-pollution gadgets in test-worker options). Zero advisories in production dependencies (`commander`, `zod` 4.6.7); `npm audit --omit=dev` reports 0. Fixing requires the breaking vitest 5 migration — tracked as follow-up, not a release blocker because the hardened code never runs under vitest in production.

## Previous summary (recovery-fix round, 2026-10-19)

| Suite | Files | Tests | Result |
|---|---|---|---|
| **Total (before this round)** | **18** | **167** | ✅ **161 passed**, ⏸️ **6 intentionally skipped** |

## Recovery-fix round — orphan discovery + promptless restoration (2026-10-19)

Two independently reproduced recovery defects, fixed and regression-tested **through the full daemon discovery path** (`store.findOrphanable()` → `manager.recoverAndSupervise()` → `supervisor.reconcileInterrupted()` — never the reconciliation method alone):

| # | Defect | Root cause → fix | Regression tests (all in `tests/e2e/orphan-recovery.test.ts` unless noted) |
|---|---|---|---|
| A | Orphan discovery ignored RUNNING/RESUMING/CHECKING_AVAILABILITY/RATE_LIMITED — a crashed supervisor left unfinished sessions stranded forever | `findOrphanable()` SQL was restricted to `WAITING_FOR_RESET`+`INITIALIZING`; it now admits **every recoverable nonterminal state**, excludes PAUSED/WAITING_FOR_USER (manual intent) and terminal states, and still refuses rows with a live+heartbeat-fresh owner (no steal/duplicate race) | state-include matrix (all 6 states), state-exclude matrix (PAUSED/WAITING_FOR_USER/COMPLETED/FAILED/CANCELLED untouched by a scan), live-owner-no-steal (real spawned process), dead-owner-discovery; PLUS the full daemon path: a simulated restart (`recoverAndSupervise` on a brand-new manager) claims an abandoned RUNNING orphan and reaches real reconciliation |
| B | Exact-session restoration blocked without a saved prompt — `reconcileInterrupted()` parked any `!taskPrompt` orphan as "no persisted task prompt to re-deliver safely" even when a valid provider conversation id existed | case ordering fixed: (D) uncertain prior delivery consults the at-most-once coordinator FIRST, never a blind resend; (A) a `sessionRef` enables provider-supported exact resume — the continuation text is the adapter's, not the user's prompt, so a deliberately unpersisted prompt no longer blocks restoration; (B) fresh delivery when the task IS persisted; (C) neither → explicit park; (E) live agent child → parked, never touched | RUNNING orphan with sessionRef + NO prompt resumes the EXACT conversation (op carries the exact ref, completes); RESUMING orphan with sent-unconfirmed op parks, ledger never grows; RUNNING orphan with a LIVE child (real spawned pid) → parked, child untouched, zero agents spawned; no-ref-with-prompt → fresh one-shot delivery of the original task; no-ref-no-prompt → park for manual resume, nothing delivered |

**Detached task-input validation (audit §4):** `limitless <provider> --detach` / `run --detach` with NO prompt now refuses before any detached daemon is spawned: nonzero exit, explicit guidance (`Detached launch requires a task: pass a prompt, e.g. …`), no session row persisted — a detached child never sees a terminal, so it cannot ask later. A matching backstop guard lives in `SessionManager.run()` for any headless fresh launch without prompt or conversation ref. Tested through the real CLI both without a prompt (refuses loudly) and with one (detached supervisor takes over).

**Interactive session identity (audit §3):** verified by source inspection + existing e2e coverage — codex/claude/gemini session ids are captured from structured events in BOTH attach (interactive TUI) and pipe paths and persisted to the session row (codex `thread.started`, claude `session_id`, gemini's launch `--session-id`); gemini wake-time verification refuses without an exact `--list-sessions` match and NEVER falls back to `latest` (e2e Test F). Restored exact-resume now works without the original prompt (case A above). Residual honest gap: a codex/claude interactive TUI that emits no structured id (older versions) still cannot be exactly identified — such sessions park with an explicit reason rather than resume blind.

Suite after this round: **161 passed / 6 skipped (18 files)**, typecheck + build clean, clean-install chain verified.

### Historical: release-gate round — independent audit defects 1–16 (2026-10-19)

Every defect was closed with a regression test that exercises the originally-broken execution path (real child processes, real independent CLI processes, the SQLite control channel — not internal helpers):

| # | Defect | Fix (root cause → change) | Regression test |
|---|---|---|---|
| 1 | Manual resume reported `WAITING_FOR_USER (auto-resume not enabled)` even when the user explicitly asked | resume authorization was gated on the global `autoResume` flag at `wakeCheck()`; a **one-shot manual-wake intent** now authorizes exactly one supervised continuation without turning auto-resume on | e2e audit-fixes: manual resume works with `autoResume: false` (exactly 1 op, real supervision); without the manual attempt the wait never self-continues |
| 2 | Headless fresh launch dropped per-session `adapterArgs` (child got only provider defaults) | the effective argument vector was rebuilt from provider config at `launch()`; `adapterArgs` now persists through CLI → RunSpec → manager → supervisor → adapter, merged with provider defaults (session override wins; conflicting default flags elided; boundaries/Unicode intact) | e2e audit-fixes: `--model <m>` asserted in the **spawned child's received argv** for codex, claude and gemini; precedence test; continuation deliveries keep the args |
| 3 | `stop` left the supervised child alive while reporting success | `stop` called `manager.cancel()` directly instead of the cross-process channel; `stop` is now a true alias of the same authoritative control path: request → owning supervisor → verified tree-kill → truthful DB state; nonzero exit when termination cannot be verified | e2e cross-process: `limitless stop <id>` from an INDEPENDENT CLI process → child dead (`isPidAlive=false`), state consistent, no resurrection; identical test for `cancel`; nonexistent session fails loudly |
| 4 | Dashboard pause/resume/cancel wrote sessions directly | all UI actions now go through `buildDashboardActions`, which uses the same control service / channel and a **verified** outcome — never SQLite-updated-as-success | e2e cross-process: dashboard pause reaches the owning process and verifies the child died; dashboard resume rides the channel, ONE continuation delivered, autoResume stays off |
| 5 | Detached internal flag silently force-enabled auto-resume | `detachedInternal` no longer grants permission; effective preference comes only from saved settings or the explicit `--auto-resume` CLI override, preserved across the detached re-exec | unit preference matrix (normal/detached/explicit-override) + e2e detached re-exec: FALSE stays parked, TRUE actually completes |
| 6 | `findOrphanable()` missed abandoned RUNNING/transitional sessions | recovery reconciliation now covers all nonterminal states conservatively: verify owner liveness, child liveness, workspace continuity and saved session identity; resume only when provably safe, otherwise park for the user; a losing ownership claim no longer corrupts the live owner's session into `FAILED` | e2e audit-fixes: RUNNING orphan with a LIVE child never duplicated (parked, pid untouched); orphan without prompt parks; orphan with provider thread resumes the EXACT conversation; ownership conflict leaves the live owner's state untouched |
| 7 | `forceStop()` reported unverified termination while still persisting and releasing ownership | termination and DB state are now coherent: unverified kill → no "verified cancelled", ownership preserved for intervention, explicit failure recorded, auto-continuation prevented, safe retry path | e2e termination-failure (mocked surviving child): no false success anywhere, diagnostic state kept |
| 8/9 | Distribution: platform-specific `node_modules` in archives; regression tests must hit real paths | release archives exclude `node_modules`; `npm ci`/`build`/`test`/`pack` verified from clean state; packaged CLI launches (`--version` from a fresh install) | clean-install chain above; all new tests run real processes (see rows above) |
| 11–16 | no-duplicate-resume-after-restart, paused-no-auto-restart, `--once` handoff real, multi-provider isolation, completion stops scheduling, repeated quota windows resume the same conversation | each closed in supervisor/store logic | e2e audit-fixes: defect 11 (restarts add NO second op), defect 12 (PAUSED skipped even with past wakes), defect 14 (codex+claude isolated binaries/args/workspaces), defect 15 (COMPLETED → no wakes), defect 16 (identical session ref on both deliveries), plus `--once` real-handoff e2e (daemon adopts and resumes exactly once; without a daemon it refuses honestly) |

### Test-harness hardening (Windows) in this round

- Fixture cleanup: real-sleep retry loop in `rmRfRetry`; straggler descendant reaping via `killFixtureProcs` before delete; CLI child processes now spawn with the repo as cwd so a freshly-killed child's lagging cwd handle no longer locks the fixture dir (EBUSY root cause).
- Unit test "live external owner" now seeds ownership from a REAL spawned process instead of a guessed pid (`process.pid + 50_000` may not exist → nondeterministic).

## LIVE real-quota probe round (2026-10-18, explicitly user-authorized)

First REAL quota-exhaustion → wake → auto-resume chain attempt against production codex 0.163.0. Three genuine defects were found on real provider streams and fixed the same hour:

| # | Defect (real-stream finding) | Root cause | Fix + test |
|---|---|---|---|
| R1 | Headless run hung forever: real `codex exec` printed `Reading additional input from stdin...` and never started | pipe spawn used `stdio:["pipe","pipe","pipe"]` — stdin stayed open; codex/claude headless read stdin to EOF before anything | stdin → `"ignore"` (nothing ever writes a headless pipe child); `tests/unit/stdinEof.test.ts` (real child signals on EOF, hung-variant times out at code 7) |
| R2 | Real limit message detected, but reset time NOT extracted → parked `WAITING_FOR_USER` instead of scheduling the wake | the glued blob (Windows strips newlines) hit the classifier's head-only 600-char bound; "…or try again at 7:27 PM." is at the TAIL — truncated before `parseResetTime` saw it | `headTail()` bounds (head 300 + tail 300) in text+interactive classification; `classifier.test.ts` C-tail test on the verbatim real message |
| R3 | Newline-stripped `exec --json` stream: `thread.started` never parsed → resume would have had NO session id | first glued char isn't `{`, so the whole structured path was skipped | `splitStructuredSegments()`: string-aware brace-matching walk + JSON.parse gate; recovered thread id, turn objects, errors; `quota-stream.test.ts` on the verbatim real blob |

**Live outcome after fixes (session `8c3ec70a…`, workspace `C:\Temp\lr-real-probe`):**

- Real codex child launched under supervision, real task delivered, real quota exhaustion captured from real provider output
- **Real provider reset time parsed**: "try again at 7:27 PM" → wake armed 07:29PM local (safety margin), `session_ref` = real codex thread id, `resume_count = 0`, state `WAITING_FOR_RESET` — supervision held for 3h 29m without touching quota
- The armed wake fires at 19:29 JST and executes `codex exec resume <real-thread-id> <continuation> --json --skip-git-repo-check` against the real conversation — the final real-resume verification runs at that time
- Cross-process `limitless cancel` verified THREE times live on real children (incl. one genuinely deadlocked process): "process tree terminated", `isPidAlive=false`, no zombie left

Suite after R1–R3: **105 passed / 6 skipped (13 files)**, typecheck + build clean.

## Bug-audit verification round (2026-10-18)

Fresh defect audit against the 8 shipped bugs; one regression was still live and is now fixed with regression tests:

| Bug | Verified state | New regression tests |
|---|---|---|
| 1 — detach overrides auto-resume | ✅ already fixed: `detachRun` forwards `--auto-resume` only from user config | existing Test A/B coverage |
| 2 — manual resume with auto-resume off | ✅ already fixed | existing Test E |
| 3 — cancel does not kill the child | ✅ NOW FIXED (residual): CLI cancel/pause only updated DB rows; owning supervisor's child survived. New: SQLite `control_requests` channel + `treeKill.ts` (Windows `taskkill /T /F`, POSIX process-group `SIGTERM→SIGKILL` escalation, PID-start-time reuse guard) + verified stop before "done" status → `tests/unit/treeKill.test.ts`, `tests/unit/control-plane.test.ts`, e2e **Test C1** (real child killed by an independent store process, verified `isPidAlive=false`, no resurrection after 24h) |
| 4 — pause semantics | ✅ NOW FIXED (residual): same channel; documented semantics — pausing a running child stops it and rearming never duplicates; PAUSED never auto-reactivates by wake timers → e2e **Test P1** |
| 5 — provider args lost | ✅ already fixed (resolved-binary spawn, no shell tokenization) | argv snapshots with commas already asserted in Test A row 2 |
| 6 — restart recovery misses orphaned RUNNING | ✅ already fixed (owner liveliness claim logic) | existing Test D2 |
| 7 — fingerprints not persisted | ✅ NOW FIXED (residual): `fpAtQuota` was captured to DB but never restored — a restarted supervisor skipped external-change detection entirely; now restored from the persisted JSON on the recovery path → e2e **Test FP2** (restart → external edit → wake parks with continuity diagnostics, zero resume ops) |
| 8 — resume counter ×3 | ✅ NOW FIXED (residual): `handleLine` + `markConfirmed` triple-bumped on duplicate `turn.completed` events; markConfirmed reshaped into the single authoritative confirmation point with op-state-guarded dedup → e2e **Test B8** (3 duplicate confirmations → `resumeCount === 1`) |

Typecheck + build clean after the fixes; full suite re-run on final content:

| Check | Status |
|---|---|
| Full suite after bug-audit fixes | ✅ 102 passed / 6 skipped (12 files), typecheck + build clean |
| Live tree-kill (real grandchild process, cross-platform paths) | ✅ unit: killTreePid terminates a spawned 30s sleeper and reports it dead |

## Earlier final-hardening round (2026-10-17, session 2)

| Check | Status |
|---|---|
| Full suite after that hardening | ✅ 89 passed / 6 skipped (10 files), typecheck + build clean |
| Windows autostart, non-elevated | ✅ `daemon install` → schtasks ONLOGON correctly attempted first (denied non-elevated) → Startup-folder `.vbs` fallback; `limitless daemon uninstall` removes it; leftover `LimitlessResumeDaemon` task absent |
| Windows autostart actually launches the daemon | ✅ ran the installed `.vbs` (cscript): `daemon: RUNNING (pid …)`; `daemon stop` clean |
| scheduled-task `daemon install/uninstall` CLI | ✅ new subcommands wired to the autostart module |
| Gemini `latest` fallback | ✅ eliminated — `resumeExec` throws without an exact resolved index; supervisor was already parking on ambiguity (e2e Test F) |
| Gemini `--skip-trust` | ✅ removed from resume delivery (silent workspace-trust bypass); trust prompts classified `APPROVAL_REQUIRED` and parked |
| Windows shell-arg handling in autostart | ✅ schtasks called without `shell:true` (nested `/TR` quoting broke it before) |
| stray db row from smoke test | ✅ `4de53c68` cancelled (real user rows untouched) |

## Clean-install verification (Test J)

`npm pack` → `npm install -g <tarball> --prefix <clean-dir>` → from that prefix:

- `limitless --help` / `--version` ✅
- `limitless doctor` ✅ (codex 0.163.0 / claude 2.1.263 / gemini 0.53.1; tier-2 honestly labeled)
- `limitless sessions` ✅ (clean db)
- `limitless setup < /dev/null` ✅ — EOF-safe (non-interactive defaults applied, existing dbs preserved)
- `limitless daemon start/status/stop` ✅ — running pid reported, then stopped, sessions restored from a seeded waiting row before stop
- `limitless test --mock` ✅ — from a dev checkout; from a package install it exits with clear guidance (dev suite, not shippable mocks)

## Mock e2e matrix (spec §16)

| # | Scenario | Status | Asserted outcome |
|---|---|---|---|
| 1 | Normal completion | ✅ | COMPLETED, zero resume ops, no stray continuation |
| 2 | Explicit reset timestamp | ✅ | Waits with safety margin, resumes exact session **once**, completes |
| 3 | Unknown reset time | ✅ | `conservative-policy` basis, no fabricated provider time |
| 4 | Persistent quota after resume | ✅ | Next wake pushed out, ≤2 ops, no rapid loop |
| 5 | Child killed after quota | ✅ | Session ref + reset metadata retained |
| 6 | Supervisor restart while waiting | ✅ | Same session recovered, exactly 1 continuation |
| 7 | Three providers concurrent | ✅ | Isolated ids/workspaces/ops; per-provider reset basis |
| 8 | Authentication failure | ✅ | WAITING_FOR_USER, zero sends |
| 9 | Manual approval | ✅ | Never auto-approved |
| 10 | Completed task | ✅ | No "continue" sent (gemini) |
| 11 | Lost acknowledgement | ✅ | No blind resend; parked for user; exactly 1 op |
| 12 | Reset parsing incl. tz/DST | ✅ | Unit-covered; stored basis honest (`absolute-unix-seconds`) |
| 13 | External workspace change | ✅ | Recovery paused for user review |
| 14 | Windows terminal integration | ✅ | Pipe + PTY spawn path exercised (ConPTY optional) |
| 15 | Mocked accelerated time | ✅ | 3-hour wait passes in <1s via injectable clock |
| 16 | CLI version drift | ✅ | Clear failure, no invented commands |
| 20 | Completion vs interruption (mixed providers) | ✅ | Distinguished across codex/claude/gemini |

## Real-CLI integration (no auth, no billable requests)

| Check | Codex | Claude | Gemini |
|---|---|---|---|
| Executable discovery | ✅ | ✅ | ✅ |
| Version probe | ✅ 0.163.0 (live) | ✅ 2.1.263 (live) | ✅ 0.53.1 (live) |
| Resume syntax in `--help` | ✅ (`exec resume`, `--last`, `queue`) | ✅ (`--resume`, `--continue`, `stream-json`) | ✅ (`--resume`, `--session-id`, `--list-sessions`) |
| Supervised child round-trip | ✅ | ✅ | ✅ |
| Real billable continuation | ⏸️ SKIPPED | ⏸️ SKIPPED | ⏸️ SKIPPED |

SKIPPED ≠ FAILED: per spec §17, flows that need real auth or spend are not claimed as passing without explicit user authorization (`LIMITLESS_ALLOW_REAL=1` is the documented opt-in hook).

## Live probe round — real CLIs, zero billing (2026-10-18, user-authorized)

Probe design: every resume argv shape was executed against the **real installed CLI** with a **fabricated UUID** (valid format, guaranteed nonexistent). The CLI therefore fails at session resolution — before any API turn — proving argv/flag validity and failure ordering without billing.

| Provider | Live verdict |
|---|---|
| Codex `codex exec resume <id> <prompt> --json --skip-git-repo-check` | ✅ argv accepted; flags confirmed in live `--help` (0.163.0); fabricated id → `no rollout found for thread id …` (exit path, no turn) |
| Claude `claude -p --resume <id> --output-format=stream-json --verbose <prompt>` | ✅ argv accepted (2.1.263); CLI emitted the exact `stream-json` `result` event schema our parser consumes: `total_cost_usd: 0`, `num_turns: 0`, errors present |
| Gemini `--list-sessions` → `exactIndexFromListing` | ✅ real listing from a machine with real gemini history fed through the production parser: exact/exact-dup/absent/fabricated all resolve to the documented behavior (index or `undefined` — never `latest`) |

Residual after this round: gemini's numbered listing format was later captured live on 2026-11-04 (see below). The real-provider chain was subsequently exercised on 2026-10-31 (see the production-readiness section): quota exhaustion → wake → continuation delivery → exactly-one resume-op confirmation → agent exit was observed under the real daemon; the final `COMPLETED` leg was live-proven on 2026-11-03 after the account quota was reset.

## Live provider verification round — Gemini manual resume (2026-11-04, user-authorized)

| Check | Result | Evidence |
|---|---|---|
| Gemini headless launch | ✅ | `gemini --skip-trust -p "Reply with exactly: LIMITLESS_GEMINI_OK" --session-id 32ca45fb-3add-4d7d-8aad-f7882c09ca16` → `LIMITLESS_GEMINI_OK`, exit 0 |
| Gemini manual exact-session resume | ✅ | `gemini --skip-trust -r 1 -p "Reply with exactly: LIMITLESS_GEMINI_RESUME_OK"` in the same project → `LIMITLESS_GEMINI_RESUME_OK`, exit 0 |
| Gemini live `--list-sessions` format | ✅ | Captured `N. <title> (<relative time>) [<uuid>]`; production `exactIndexFromListing` matches after trim |
| Gemini second model probe | ✅ | `MODEL_PROBE_OK` (session `bf1ee340-1fba-48da-9749-2698fa0abd3b`), exit 0, ~73s with transient 503 retries |
| Gemini daemon-level post-reset `COMPLETED` | ⏸ BLOCKED | Free-tier quota exhausted: default routing hit `gemini-3.1-pro` (limit 0); explicit `--model` probes hit `gemini-3.6-flash` (20/day). Daemon sessions `37cef4e1-3c4c-4fc4-a4f9-94ecbac1e237`, `36d2440b-dcd2-4542-94ea-3433a5072e3d` hit 503/timeout before a model response |
| Gemini model override behavior | ⚠️ | `--model gemini-2.0-flash`, `gemini-2.5-flash`, `gemini-3.5-flash` all still reported `model: gemini-3.6-flash` in the quota error on 0.53.1 |
| Claude live post-reset `COMPLETED` | ⏸ BLOCKED | Installed 2.1.263 OAuth session expired; stored access/refresh tokens zero-length; `claude -p` → `authentication_failed`, cost $0 |

**Post-resume listing behavior (Gemini 0.53.1):** resume re-creates the session JSONL under the same `sessionId` with a new timestamp and removes the previous file. After the manual resume, `gemini --list-sessions` returned `No previous sessions found for this project.` while the resumed JSONL remained on disk. The first resume succeeds because the index is resolved before delivery; a second automatic resume or daemon restart after a completed resume may park `WAITING_FOR_USER` instead of guessing `latest`. This is documented in `KNOWN_LIMITATIONS.md`.

**Quota blocker:** both the environment `GEMINI_API_KEY` and a user-supplied key returned free-tier quota errors; default routing hit `gemini-3.1-pro` (limit 0), while explicit `--model` probes hit `gemini-3.6-flash` (20/day). The last retry window observed was ~2h50m at 2026-11-04T05:10Z. No further billable Gemini calls were possible during this round. The daemon-level Gemini proof remains the only open live-proof item; re-run it after the quota resets or with a paid/quota-available key.

## Notable defects found & fixed during validation

**Phase-1→8 hardening round (2026-10-17):**
- Fresh headless launches dropped the original prompt (`prompt: undefined`) → prompt now flows CLI→RunSpec→supervisor→adapter; persisted for headless runs so restart recovery can re-deliver it (Test A/D2).
- **Detached children loaded the user default config** (ignoring `--config`/`--state-file` given after the subcommand) and could launch a *real* agent — `--config/--state-file/--auto-resume` are now hoisted to the program level in any argv position (Test B caught this).
- `--detach` force-enabled `--auto-resume` → now passes only the user's own configured preference.
- Scheduler keyed one-timer-per-session: a heartbeat **cancelled pending quota-reset wakes** → timers now keyed `<session>:<reason>` (§1.8).
- Interactive TUI clean exit was recorded as COMPLETED → interactive exit 0 now parks as WAITING_FOR_USER (never inferred completion from a user closing a terminal); non-interactive exit 0 still completes.
- Codex `rate_limits` telemetry classified as quota exhaustion → now INFO unless a window-full indicator (used ≥100% / is_window_full / limited) is present; HTTP-429 wording maps to transient limits, not subscription exhaustion (Test G).
- Gemini resume fell back to `latest` → exact-UUID→index matching via `--list-screens`-style parsing; unverifiable identity parks the session (Test F); no silent resumption of the newest conversation.
- Vague “try again in …” wording scheduled automatic recovery on conservative guess → such rules require a resolvable reset time (§1.7); otherwise they park for the user.
- `resolveExecutable`-based spawn with argument fidelity: pipe spawn used `shell:true`, destroying prompts with spaces/commas through cmd’s tokenizer → resolved-binary spawn + cmd `/d /c` with separate-tokens array (Test A); ConPTY .cmd wrapper likewise.
- Multi-byte UTF-8 split across pipe chunks → `Utf8ChunkDecoder` with final-flush (Test I).
- Manual `limitless resume <id>` closed the store and exited without supervising → now a real supervised process owns the session until terminal state (Test E).
- Daemon self-exited (all timers unref’d) → rescan timer holds the loop; restart recovery claims only sessions whose owner is provably gone; PAUSED rows never auto-reactivate.
- Limitless store: `findWaitingNeedingWake` included PAUSED rows; recovery schema migration (task_prompt, resume_count) added idempotently.
**Earlier round (kept for history):**
- Windows `.cmd` shims & ConPTY strip newlines between JSON objects → newline-tolerant stream drainer (`streamBuffer.ts`).
- Stdout tail loss: `exit` beats the last chunks on Windows → switched to `close` + flush-on-exit + delayed re-flush.
- Stale-children race: old child’s late `close` corrupted `RESUMING`/resume-op state → monotonic child tokens.
- Mock used `process.exit()` before stdout flush → natural exit + `process.exitCode`.
- `updateSession`/apply dropped `usageWindow` in state transitions; `events` rows returned snake_case → strict mapping.
- Zod conservative-delay floor too high for accelerated tests → configurable floor with safe default.

## Native interactive correction round (2026-11-20)

Full automated suite after the cancellation, handoff, diagnostics, and native-launcher changes:

```
Test Files  58 passed (58)
Tests       443 passed | 18 skipped (461)
Duration    193.44s
```

One preceding full run hit two load-sensitive E2E timeouts (`daemon-identity`, `multi-window-recovery`). Both files passed 7/7 in isolation immediately afterward, with no assertion changes, and the full rerun above passed. The added HTTP test asserts that folder-open resolves the path from the stored session, not from caller-supplied input.

Key evidence in this round:

- `tests/e2e/cancellation-semantics.test.ts` (5 tests): an interactive TUI exit after a quota banner keeps its durable reset plan and is never `CANCELLED`; the opt-in idle handoff replaces exactly one quota-blocked TUI with the same conversation and no duplicate process.
- `tests/e2e/real-codex-quota-e2e.test.ts`: installed Codex runs against a local fake OpenAI-compatible endpoint; parks on 429, survives the wake plan, reopens the **real** interactive TUI on the exact thread, delivers one continuation, and shuts down cleanly. No provider quota is spent.
- `tests/e2e/blockers.test.ts` and `tests/e2e/cross-process-cli.test.ts`: real detached owners, cross-process pause/cancel, two quota windows, and daemon SIGKILL adoption all pass. The three files that failed once under full-suite load passed 20/20 when rerun together, and the subsequent full run passed; no assertions were weakened.
- Typecheck, `npm run build`, and `npm run ui:build` pass. The Tauri/NSIS installer was rebuilt and the installed shell was inspected against the live daemon.
- **Native launcher, live end-to-end:** `POST /api/launch-terminal` with `{provider:"codex", workspace:"C:/Temp/lr-native-check/project"}` returned `ok:true`, opened Windows Terminal, registered session `f2d90995-70c1-4f13-b414-64fa79bd48e6`, and started `codex.exe resume 01a1f78d-c403-7122-a019-9cbbfced1279` under supervisor PID 37468 (child PID 33980). No prompt was sent.
- **Terminal close is not cancellation:** stopping that test Codex child made the session `WAITING_FOR_USER — interactive session ended (exit code -1); not cancelled` with the exact conversation retained. The test row was archived; the live session (Codex PID 14180 / owner PID 27572) was never touched. Current health: daemon PID 34688, 40 persisted rows (5 unarchived, 35 archived), counts running 1 / scheduled 2 / needsUser 2 / failed 2 / history 37.

Live database audit for the two smoke rows: both sessions were created 2026-10-16 in `C:\Temp\limitless-smoke*`, and their audit contains an explicit `cancel` action with reason `cancelled by user`. There is no quota event on either row. A separate bulk explicit cancel/archive occurred on 2026-11-19 18:40–18:41. The screenshot showing only two rows therefore reflects an older/isolated view (only those two unarchived smoke rows existed in that view), not a second live database. The current default DB contains 40 persisted rows (5 active/unarchived, 35 archived, including the archived launcher check above); the UI health card reports all 40 and the active profile path.

Known test limitations: no live provider quota was consumed. The open-TUI handoff is verified with controlled/adapter processes and a real Codex TUI against a fake endpoint, not with a real provider quota window. Claude/Gemini real authenticated continuation remains environment-dependent. The installed shell checks the live daemon; the installer is unsigned and was installed silently per-user.

Final artifact locations on this machine:

- Installer: `desktop/tauri/src-tauri/target/release/bundle/nsis/Limitless Resume UI_0.1.1_x64-setup.exe` (1.82 MiB).
- Installed shell: `C:\Users\kanto\AppData\Local\Limitless Resume UI\limitless-resume-ui.exe`.
- Target shell: `desktop/tauri/src-tauri/target/release/limitless-resume-ui.exe`.
- Final visual check: `C:\Temp\lr-ui-window.png` (1096×759, no horizontal clipping; table counts and readiness badge render cleanly).
- Final full-suite log: `C:\Temp\lr-native-full-final2.log`.

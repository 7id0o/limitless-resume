# Test Results Report

Environment: Windows 11 Pro (MINGW64/Git Bash), Node v22.19.0, vitest 3.2.7, TypeScript 5.9.3.
Run date: 2026-10-18 (bug-audit verification round).

## Summary

| Suite | Files | Tests | Result |
|---|---|---|---|
| Unit (parser, classifier, FSM, store, scheduler, coordinator, quota/stream, tree-kill, control-plane) | 9 | 66 | ✅ 66/66 passed |
| Mock e2e recovery matrix + Phase-7 regressions (Test A/B/C1/D2/E/F/M2/P1/FP2/B8) | 2 | 26 | ✅ 26/26 passed |
| Real-CLI integration | 1 | 17 (11 active) | ✅ 11 passed, ⏸️ 6 SKIPPED (billed-call opt-ins) |
| **Total** | **12** | **108** | ✅ **102 passed**, ⏸️ **6 skipped** |

Typecheck: `tsc --noEmit` clean. Build: `tsc -p` clean.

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

Residual after this round: gemini's numbered listing format (`1. <ts> (<uuid>)`) is validated from CLI documentation + unit fixtures, but has **not** been captured from a new live billable session (creating one requires a real prompt — still an authorized `LIMITLESS_ALLOW_REAL=1` action). The end-to-end "quota exhaustion → wake → deliver continuation → completion" chain on real provider quota likewise remains mock-verified only by design.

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

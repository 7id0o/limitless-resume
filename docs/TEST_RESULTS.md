# Test Results Report

Environment: Windows 11 Pro (MINGW64/Git Bash), Node v22.19.0, vitest 3.2.7, TypeScript 5.9.3.
Run date: 2026-10-16.

## Summary

| Suite | Files | Tests | Result |
|---|---|---|---|
| Unit (parser, classifier, FSM, store, scheduler, coordinator) | 6 | 44 | ✅ 44/44 passed |
| Mock e2e recovery matrix | 1 | 15 | ✅ 15/15 passed |
| Real-CLI integration | 1 | 17 (11 active) | ✅ 11 passed, ⏸️ 6 SKIPPED (billed-call opt-ins) |
| **Total** | **8** | **76** | ✅ **70 passed**, ⏸️ **6 skipped** |

Typecheck: `tsc --noEmit` clean. Build: `tsc -p` clean.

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
| Version probe | ✅ 0.161.0 | ✅ 2.1.263 | ✅ 0.53.1 |
| Resume syntax in `--help` | ✅ (`exec resume`, `--last`, `queue`) | ✅ (`--resume`, `--continue`, `stream-json`) | ✅ (`--resume`, `--session-id`, `--list-sessions`) |
| Supervised child round-trip | ✅ | ✅ | ✅ |
| Real billable continuation | ⏸️ SKIPPED | ⏸️ SKIPPED | ⏸️ SKIPPED |

SKIPPED ≠ FAILED: per spec §17, flows that need real auth or spend are not claimed as passing without explicit user authorization (`LIMITLESS_ALLOW_REAL=1` is the documented opt-in hook).

## Notable defects found & fixed during validation

- Windows `.cmd` shims & ConPTY strip newlines between JSON objects → newline-tolerant stream drainer (`streamBuffer.ts`).
- Stdout tail loss: `exit` beats the last chunks on Windows → switched to `close` + flush-on-exit + delayed re-flush.
- Stale-children race: old child's late `close` corrupted `RESUMING`/resume-op state → monotonic child tokens.
- Mock used `process.exit()` before stdout flush → natural exit + `process.exitCode`.
- `updateSession`/apply dropped `usageWindow` in state transitions; `events` rows returned snake_case → strict mapping.
- Zod conservative-delay floor too high for accelerated tests → configurable floor with safe default.

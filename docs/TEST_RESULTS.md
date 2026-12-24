# Test results

## Release candidate 1.0.0-rc.3 — 2026-12-24

Environment: Windows 11 Pro, Git Bash, Node.js v22.19.0, Vitest 5.0.5, TypeScript 5.9.x. The live daemon and its active session were not changed. Isolated demo profiles ran on their own ports and state files.

| Gate | Result |
|---|---|
| Backend typecheck | Pass |
| UI typecheck | Pass |
| Backend build | Pass |
| UI bundle | Pass — `ui/app.js` 100.1 kb minified |
| Focused tests | Pass — quota timing, TUI continuation (6), control-plane HTTP, CLI arg hoist (4), PTY interactive prefix (2), blockers (10), regressions (12), version consistency (2) |
| Full suite | **68 files passed; 515 passed, 18 skipped, 0 failed; exit 0; 314.27 s** |
| Production dependency audit | **0 vulnerabilities** (`npm audit --omit=dev --audit-level=moderate`) |
| Package dry-run | Pass — 146 files, `limitless-resume-1.0.0-rc.3.tgz` |
| Tarball install check | Pass — clean-room `--prefix` install; `limitless --version` printed `1.0.0-rc.3` |
| NSIS installer | Pass — 1,962,582 bytes; product/file version `1.0.0-rc.3`; **not signed** (`NotSigned`) |
| Built desktop executable | 8,310,784 bytes; SHA-256 `897ac8b2ecc6f7a8ac8a6c8509309a310b309379aadee5c16b1d3ed600e0476e` |
| Installer SHA-256 | `79f062d86efeb6945b7a605d83b9a83554e4e8753d2ee6a13cc0b7d37bf7cfbe` |
| Tarball SHA-256 | `d16283127d124171a288306c0791e6c28f2aa496c456821e08c9a8bd2f4ec2c5` |
| Windows release zip | 3,381,564 bytes; SHA-256 `e105466e742b6cfa413a62a9eda16370edb6b15bdb8b3781f97bb828ec7b532e`; `testzip` clean; every member matched its source SHA-256 |
| Prefix launch (real PTY, mock provider) | Pass — `limitless codex --yolo --no-daemon resume <id>` forwarded `--yolo --no-daemon` and kept the explicit conversation id; exit 0 |
| CLI global hoist | Pass — path globals only before the command; provider `--config` / `--state-file` forwarded; daemon `run-internal` globals still hoisted |
| Per-window message storage | Pass — HTTP route saves, trims, clears and rejects non-text; SQLite column persists; audit rows contain length only |
| Per-window message precedence | Pass — mock PTY supervisor typed the per-window message instead of the global message |
| Per-window message UI flow | Pass — isolated demo daemon via headless Chrome: save, clear, save; Session detail shows “Custom for this window”; Overview shows the per-window message |
| Reset timing default | Pass — config default `resumeSafetyMarginMs: 0`; mock wake armed at `reset + 60_000` |
| UI captures | Pass — 10 documentation screenshots recaptured at 1440 px plus 820 px compact captures and light/dark views |
| UI overflow checks | Pass — 820 px and 360 px: Overview, Sessions, New session, Settings and Session detail; 360 px scrollWidth 343 ≤ 360, 820 px 803/820 or 820/820 |

The full suite prints the known Node `ExperimentalWarning: SQLite`. The 18 skips are unchanged integration checks that need an unavailable or authenticated provider.

What this pass did **not** check: the real scheduled reset, live paid-provider delivery of a per-window message, the installer install/uninstall cycle, Cursor CLI or Copilot CLI recovery, or the old live supervisor process. A supervisor started by an older build keeps its old delivery behavior until it restarts.

## Release candidate 1.0.0-rc.2 — 2026-12-22

Environment: Windows 11 Pro, Git Bash, Node.js v22.19.0, Vitest 5.0.5, TypeScript 5.9.x. Installed providers: Codex 0.170.0, Claude Code 2.1.263, Gemini CLI 0.70.0, OpenCode 1.2.4.5. Cursor CLI and Copilot CLI are not installed.

The tree under test is the rc.2 release commit. The live profile was not changed: `loginAutostart` stayed `false`, no Startup script was created for it, and its daemon was not running before this test.

| Gate | Result |
|---|---|
| Backend typecheck | Pass |
| UI typecheck | Pass |
| Backend build | Pass |
| UI bundle | Pass — `ui/app.js` 115.6 kb minified |
| Focused lifecycle, guardian and version tests | Pass — 3 files, 7 tests, exit 0 |
| Full suite, run 1 (product code) | **66 files: 66 passed; 498 passed, 18 skipped, 0 failed; exit 0; 683.68 s** |
| Full suite, run 2 (product code) | **66 files: 66 passed; 498 passed, 18 skipped, 0 failed; exit 0; 618.44 s** |
| Full suite, run 3 (product code) | **66 files: 66 passed; 498 passed, 18 skipped, 0 failed; exit 0; 924.42 s** |
| Full suite after test-timeout change | **66 files: 66 passed; 498 passed, 18 skipped, 0 failed; exit 0; 601.12 s** |
| Loaded suite reproduction | A run beside a live daemon and repeated logon starts produced 6 failed tests and 32 skips. The named failures were `Test 20`, PowerShell cleanup timeouts, hook build timeouts and 30-second test timeouts. No assertion changed. `Test 20` passed in 5.65 s alone. Cleanup and hook timeouts were raised, and the four affected files passed again (12 tests). |
| Provider probe timing | Cold 5.23 s, cached 0.0024 s, forced refresh 6.01 s (same daemon, same profile) |
| Production dependency audit | **0 vulnerabilities** (`npm audit --omit=dev --audit-level=moderate`) |
| Package dry-run | Pass — 141 files, `limitless-resume-1.0.0-rc.2.tgz` |
| NSIS installer (final build) | Pass — 1,971,722 bytes; product/file version `1.0.0-rc.2`; **not signed** (`NotSigned`) |
| Installer SHA-256 | `a9b96fff6b8fd959268963a4f23de4c4d4088c38d82540fc6e11af587a08a34c` |
| Built desktop executable | 8,320,512 bytes; version `1.0.0-rc.2`; SHA-256 `17a7036eaffe9e2ebb13d5b2852c4acd0538d2a06908b6d78d1ec7f5402fc06a` |
| Installed desktop executable | 8,320,512 bytes; version `1.0.0-rc.2`; SHA-256 `fb64f58e2f8460b00129b89f41cc022f215b21f2a8d6b9dd38b1ac3f37e4df2b` |
| Installer replacement | **Pass** — silent install over rc.1 returned exit 0; installed binary reports rc.2 |
| Uninstall lifecycle | **Pass** — silent uninstall exit 0; install directory and executable removed; `state.db` and `config.json` SHA-256 unchanged; silent reinstall exit 0 and rc.2 restored |
| Installed desktop UI | Pass — 1096×759 physical window (864 CSS px); `scrollWidth 849 < 864`, no horizontal overflow; real live daemon data; `Auto recovery` and `Guard off` pills visible; Providers shows 4 installed of 6 adapters |
| User state after install | Integrity `ok`; 54 sessions before and after; 0 missing session IDs; one `WAITING_FOR_USER` plan became `PAUSED` when the supervisor reconciled a host-rebooted owner, and no session was resumed or deleted. Pre-install copy SHA-256 `0d33934445fb184dce7c1f7f5d040d2b5115394f09f4e9906667a939cadac175` |
| Logon autostart path | **Pass** — with a temporary `APPDATA`, `daemon install` wrote `LimitlessResumeDaemon.cmd` and `.vbs` with absolute node, script and config paths. Running the VBS from `C:\Windows\System32` started one guardian (pid 35276) and one daemon with no manual stop. A second launch kept the same pids. Killing the daemon produced a replacement and an `unexpected-exit` record. A manual stop ended the guardian.
| Guardian logon logging | Pass — the launcher appends guardian output to `guardian.log`; the simulated logon wrote its start and recovery lines |
| Browser UI capture set | Pass — 13 captures at 1440, 1920 and 1280 px; no horizontal overflow at any width; 0 unlabeled buttons and one `h1` on the audited Overview; skip link present |

The full suite prints the known Node `ExperimentalWarning: SQLite`. It covers the new guardian crash test: a real daemon is killed, a replacement daemon is verified, a manual stop is honoured, and an unverified live pid blocks a competitor. No test was skipped or weakened for these results. The 18 skips are unchanged integration checks that need an unavailable or authenticated provider, or explicit live-billing approval.

### Real Windows restart test — 2026-12-23

Two full restarts were made on the development machine with login protection installed. The session state was snapshotted before each restart and compared after logon.

| Check | Restart 1 (Startup folder) | Restart 2 (`HKCU\...\Run`) |
|---|---|---|
| Guardian started at logon with no manual step | **No** | **Yes** — pid 22272, 2 min 52 s after boot time |
| Daemon started by the guardian | No | **Yes** — pid 22492, child of the guardian |
| `daemon status` | guardian record from a previous boot | `RUNNING`, protected: daemon verified and ready |
| Session rows | 54 rows: 45 CANCELLED, 4 COMPLETED, 3 WAITING_FOR_USER, 2 PAUSED; 0 changed, 0 missing | Same 54 rows; 0 changed, 0 missing |

Restart 1 failed because this Windows build did not run the `.vbs` file in the user Startup folder, even though the same file worked when started by hand. The no-admin fallback was changed to a per-user `Run` entry that starts `wscript.exe //B` on `%LOCALAPPDATA%\LimitlessResume\guardian.vbs`, and restart 2 confirmed the chain: `Run` entry, `guardian.cmd`, guardian, daemon.

After restart 2 the guardian also reported the daemon from the earlier session as an unexpected exit and started a replacement, which is the intended recovery path for a daemon that was killed by a restart.

### Desktop UI pass — 2026-12-23

| Check | Result |
|---|---|
| UI typecheck | Pass |
| UI bundle | Pass — `ui/app.js` 116.2 kb minified |
| Focused backend tests | Pass — `control-plane-http`, `provider-adapters`, `ui-argv`, `control-plane`: 53 tests, exit 0 |
| Control plane stays responsive during a provider check | **Pass** — while a cold `/api/providers?refresh=1` took 4.815 s, `/api/health` answered in 0.042 s, 0.006 s and 0.005 s, and `/api/sessions` in 0.003 s. Before the worker change the same probe blocked every request |
| Providers page on a warm cache | 0.007 s after `daemon start` (the snapshot is warmed at boot) |
| Providers and Activity load | Both render real rows on first open. Before the fix each could stay on its skeleton for the whole freeze |
| Screenshot set | 7 pages at 1440×900, light theme overview, 1100×760 compact overview. `scrollWidth` equals `innerWidth` at 1440 and 1280, so no horizontal overflow |
| Screenshot data | Isolated demo profile: its own `state.db`, port 49161 and log directory; 12 invented sessions and 16 invented audit rows, no real workspace path, prompt or provider call |

What this pass did **not** check: motion timing was judged from single frames, not recorded video, and the UI was driven by script, not by hand. Keyboard paths, the confirm dialog, and every interactive control were not re-tested in this pass.

### Release artifacts check — 2026-12-23

| Check | Result |
|---|---|
| Full suite on the current tree | **Pass** — 66 files, 498 passed, 18 skipped, 0 failed; exit 0; 309.58 s |
| Backend typecheck, UI typecheck, backend build, UI bundle | Pass — `ui/app.js` 116.4 kb minified |
| Clean-room install of the tarball | Pass — `npm install -g --prefix <temp dir> limitless-resume-1.0.0-rc.2.tgz` added 5 packages; `limitless --version` printed `1.0.0-rc.2` |
| `limitless doctor` from that install | Pass — Node, four provider CLIs, a fresh state database and read probes all reported; `doctor: no problems found` |
| Installed files against the repo build | Identical `ui/app.js`, `ui/app.css` and `dist/`; the tarball holds no `tests/`, `mocks/`, database or log files |
| Windows release zip | **Failed, then fixed.** The uploaded zip had no central directory: both Python `zipfile` and Info-ZIP refused to open it. It was rebuilt with the standard library and verified three ways — `testzip` returned no bad member, every member round-tripped to the same SHA-256, and Windows `Expand-Archive` extracted all four files |
| Two-window recovery e2e (`multi-window-recovery`) | Stabilised. Before: 1 pass and 4 failures in 7 runs. After: 5 passes in 5 runs |
| Provider argument e2e (`provider-args`) | Stabilised. Before: 3 failures in 3 runs. After: 3 passes in 3 runs |

The two e2e failures had one cause. The daemon now reads provider CLI versions when it starts. `mocks/mock-agent.mjs` answered `--version` by running a normal turn in most scenarios, so that probe spent a quota turn and shifted every later turn: the two-window fixture collapsed to one window, and the argument fixture reported two resumes in a one-window run. The mock now answers `--version` without spending a turn, like a real CLI. `provider-args` then asserted against the documented two-window contract (window 2 reached, two resume operations) instead of the one-window arithmetic that only held while the probe consumed a turn. No assertion was dropped.

What this pass did **not** check: the installer was not re-installed or uninstalled again, no live provider continuation was re-run, and nothing was clicked by hand. The zip hash changed, so the release asset must be uploaded again.

### Known limitations at this candidate

- The installer and executable are **not Authenticode-signed**. SmartScreen may warn until a certificate is available.
- Automatic recovery was verified with two real Windows restarts on the development host (see below). The restart proves the logon launcher, the guardian start, the daemon start and the state file. It does not prove a queued wake firing, because the newest wake rows in that profile were two months old.
- Cursor CLI and Copilot CLI are absent. Claude, Gemini and OpenCode live continuation gates remain limited to checks that need no fresh paid quota.

## Release candidate 1.0.0-rc.1 — 2026-11-23

Environment: Windows 11 Pro, Git Bash, Node.js v22.19.0, Vitest 5.0.5, TypeScript 5.9.x. Installed providers: Codex 0.170.0, Claude Code 2.1.263, Gemini CLI 0.53.1, OpenCode 1.19.6. Cursor CLI and Copilot CLI are not installed.

Final code commit under test: `3abc739` (`Build the CLI once before parallel E2E workers`). The documentation commit that follows changes only release evidence, not code.

| Gate | Result |
|---|---|
| Backend typecheck | Pass |
| UI typecheck | Pass |
| Backend build | Pass |
| UI bundle | Pass — 115,254 bytes (112.6 KiB) |
| Full suite, run 1 | **64 files: 64 passed; 493 passed, 18 skipped, 0 failed; exit 0; 294.55 s** |
| Full suite, run 2 | **64 files: 64 passed; 493 passed, 18 skipped, 0 failed; exit 0; 291.63 s** |
| Full suite, run 3 | **64 files: 64 passed; 493 passed, 18 skipped, 0 failed; exit 0; 297.03 s** |
| Focused prompt/security/version tests | Pass — 58/58 |
| Production dependency audit | **0 vulnerabilities** (`npm audit --omit=dev --audit-level=moderate`) |
| Package dry-run | Pass — 137 files, 2,929,314 bytes unpacked |
| npm tarball | Pass — 137 files; no `.tmp`, `.git`, `node_modules` or Tauri `target` content. The final tarball is rebuilt and hashed after this documentation commit. |
| NSIS installer | Pass — 1,971,048 bytes, product/file version 1.0.0-rc.1, unsigned |
| Installer SHA-256 | `989275f0354366ca5dbc6714fc7c90ca30d3208cf3d2100cfa1c653a19a007ce` |
| Installed desktop executable | 8,318,464 bytes; embedded version string `1.0.0-rc.1`; SHA-256 `5eae98c9dde51ac7a90c97bc853552e18f759695c7eda942ebbe72a2f4d1404c` |
| Windows Sandbox lifecycle | **Pass** — Defender not enabled by the sandbox profile (not disabled by this test); install, launch, single instance, close-to-tray, reopen, uninstall and state preservation all verified |
| Sandbox state preservation | Seed SHA-256 equals the pre-deploy backup SHA-256; integrity `ok` with 51 sessions and 3 waiting before and after uninstall; uninstall removed the executable and registry entry but not user state |
| Live-install replacement | **Pass** — 1.0.0-rc.1 NSIS installed over 0.1.3; live daemon `pid 12344` was not restarted and still verifies its original start time |
| Live state after UI replacement | Integrity `ok`; 51 sessions; three `WAITING_FOR_RESET` plans unchanged with reset `2026-11-23T16:45:00Z` and wake `2026-11-23T16:48:00Z`; live Codex TUI `pid 29848` preserved |
| Pre-deployment backup | `%USERPROFILE%\.limitless-resume\backups\state-pre-1.0.0-rc.1-20261123.db`; 512,000 bytes; integrity `ok`; 51 sessions/3 waiting; SHA-256 `b2b8eff178975629b513d4c83bb7f9978c7523a756f4eebefe6161f8d6037880` |
| Doctor (installed tree) | Pass — exit 0; daemon running as `pid 12344`; version matches; `autoResume=true` |
| Natural scheduled recovery | **Pass** — timer fired at `2026-11-23T16:48:00Z` with `manual_wake=0` on all three plans; availability verified; two continuations delivered. `e85a64af` was confirmed by observed agent activity and completed at `16:48:31Z`; `33ab454a` is running as live `codex.exe` `pid 30312`; `7167b5ce` correctly remained `WAITING_FOR_USER` with its original TUI `pid 29848`, so the live terminal was not overwritten |
| Desktop UI, installed build | Pass — compact capture at 1096×759 physical (864 CSS px), no horizontal viewport overflow, real control-plane data |
| Route layout checks | Pass — all 8 routes at 1920, 1440, 1280 and 864 px; at 864 px every route measured `scrollWidth === 864` |
| UI accessibility/console checks | Pass — 0 unlabeled buttons, 0 uncaught exceptions and 0 console errors across the captured light/dark set |
| Auth first-load handoff | Pass — fresh cookie jar reaches `/api/health`, `/api/sessions` and `/api/stream` with HTTP 200 in about 75 ms; no blank authenticated shell |

The full run prints the known Node `ExperimentalWarning: SQLite` and the node-pty `AttachConsole failed` cleanup message from its own ConPTY helper in this headless host. No child process survives and the installed daemon/UI path does not emit it. Vitest exited 0; nothing was skipped or weakened to obtain that result. The 18 skips are unchanged integration checks that require an unavailable/authenticated provider or explicit live-billing opt-in.

### Known limitations at this candidate

- The installer is **not Authenticode-signed**. SmartScreen may warn until a Windows signing certificate is available.
- Cursor CLI and Copilot CLI are not installed, so their live-provider gates are unverified. Claude, Gemini and OpenCode live-provider coverage remains limited to the tests that do not require fresh paid quota.
- The natural recovery evidence covers three Codex quota-paused sessions. Claude, Gemini, OpenCode, Cursor and Copilot quota-recovery paths were not all exercisable in this installation.

## Patch release 0.1.3 — 2026-11-23

Environment: Windows 11 Pro, Git Bash, Node.js v22.19.0, Vitest 5.0.5, TypeScript 5.9.x.

| Gate | Result |
|---|---|
| Backend typecheck | Pass |
| UI typecheck | Pass |
| Backend build | Pass |
| UI bundle | Pass — 95.5 kB |
| Full suite (final tree) | **63 files: 63 passed; 486 passed, 18 skipped, 0 failed; exit 0; 315.25 s** |
| Focused prompt/security/version tests | Pass — 35/35 |
| Production dependency audit | **0 vulnerabilities** (`npm audit --omit=dev --audit-level=moderate`) |
| Package dry-run | Pass — 134 files, 2.4 MB unpacked |
| NSIS installer | Pass — 1,951,814 bytes, product/file version 0.1.3, unsigned; rebuilt after the final UI bundle |
| Installer SHA-256 | `a93d11f943b298d651562792b770f1616703b7b73e0d5687ab1f456034dfdc3a` |
| npm tarball | Pass — 134 files, 1.4 MB packed |
| Sandbox installer lifecycle | Pass — install, launch against copied state, single instance, close-to-tray, reopen, uninstall; state DB preserved |
| Live-install replacement | **Pass** — 0.1.3 NSIS installed over 0.1.2; daemon `pid 12344` and the installed desktop UI both report 0.1.3 |
| Live state after deployment | Integrity `ok`, 51 sessions; three `WAITING_FOR_RESET` plans unchanged at wake `2026-11-23T16:48:00Z`; one live Codex TUI preserved (`pid 29848`) |
| Pre-deployment backup | `%USERPROFILE%\.limitless-resume\backups\state-pre-0.1.3-deploy-20261123.db`; integrity `ok`; SHA-256 `713b6c41cbe83b9eca5f011afb0f812f0bc27e2fcd00d5cfe2697d62e9c2d3cf` |
| Doctor (final tree) | Pass — exit 0; 13 dead-owner rows belong to cancelled sessions and are reported as terminal-session history, with no rows deleted |

New regressions:

- `cli-prompt.test.ts` proves a pending confirmation resolves as EOF when stdin closes and that only an explicit `y`/`yes` authorizes the action.
- `control-plane-http.test.ts` proves the static path resolver rejects a sibling directory sharing the UI root prefix.
- `version-consistency.test.ts` fails if npm, lockfile, runtime, Tauri, Cargo and Cargo.lock markers disagree.
- `ownership-diagnostics.test.ts` proves dead-owner rows on completed/failed/cancelled sessions are historical and harmless, while rows on unfinished or missing sessions remain actionable.

The full run still prints the known Node `ExperimentalWarning: SQLite` and two `node-pty` `AttachConsole failed` cleanup messages. The two PTY messages reproduce only in `pty-fidelity.test.ts`, from node-pty's own `conpty_console_list_agent` cleanup helper in this headless test host; no child process survives and the installed daemon/UI path does not emit them. They are not suppressed. Vitest exited 0; no test failed or was skipped to obtain that result. The 18 skips are unchanged integration checks that require an unavailable/authenticated provider or explicit live-billing opt-in.

## Release-candidate run — 2026-11-21

Environment:

- Windows 11 Pro, Git Bash
- Node.js v22.19.0
- Vitest 5.0.5
- TypeScript 5.9.x
- Installed providers: Codex 0.170.0, Claude Code 2.1.263, Gemini CLI 0.53.1, OpenCode 1.19.6
- Cursor CLI and Copilot CLI: not installed

| Gate | Result |
|---|---|
| Backend typecheck (`npm run typecheck`) | Pass |
| UI typecheck (`npm run ui:typecheck`) | Pass |
| Backend build (`npm run build`) | Pass |
| UI bundle (`npm run ui:build`) | Pass — 87,356 bytes minified |
| Full suite (`npm test`, 2 workers) | **59 files: 58 passed, 1 failed; 455 passed, 18 skipped, 1 failed** |
| Full-suite duration | 402.89 s |
| Isolated rerun of the failing real-TUI test | Pass — 125.21 s |
| Production dependency audit (`npm audit --omit=dev`) | **0 vulnerabilities** |
| Package dry-run (`npm pack --dry-run`) | Pass — 128 files, 2.3 MB unpacked |
| Database multi-writer repro | Pass (included in full suite, 3 tests) |
| Desktop shell build | Pass — Rust release |
| NSIS installer | Pass — 1,946,456 bytes (1.86 MiB), product version 0.1.1, rebuilt with the final UI bundle |
| Installer silent install | Pass — exit 0, installed per-user |
| Installed shell launch | Pass — process observed from `%LOCALAPPDATA%\Limitless Resume UI`, same daemon |
| Silent uninstall | Pass — exit 0, process stopped and install directory removed |
| State after uninstall | Preserved — 50 session rows, 2 scheduled recoveries still present |
| Reinstall | Pass — exit 0, product version 0.1.1, shell launches |
| Installer SHA-256 | `F5D5BAC423A87DD873E735D978CF0D9EC168FDCCA2A0A32B34760833CF0EF5CA` |
| Installed UI security | Pass — exact CSP header, 0 violations, 0 console errors, HttpOnly cookie not readable |
| Installed UI navigation | Pass — Overview, Settings, Providers and session detail render; SSE 200 |
| Provider diagnostics UI | Pass — progress state, then 4 installed / 6 adapters after probing |
| Focused UI tests | Pass — 17/17 in `tests/unit/ui-shell.test.ts` |

### Test-run concurrency and the one remaining flake

Vitest is capped at **2** workers (`vitest.config.ts`); it was previously 4. On this 12-core Windows host, a full run at 4 workers produced four `AttachConsole failed` / hook-timeout failures in four different PTY-heavy files (`audit-fixes`, `cli-lifecycle`, `interactive-quota-tail-flush`, `regressions`). All four passed when rerun without parallel PTY pressure. At 2 workers the full run reached 58/59 files with a single failure: `real-codex-quota-e2e` did not see the reopened Codex TUI render within its marker window at 255 s. It passes isolated in 125 s.

The concurrency cap is a resource guard, not a relaxed assertion. The real-TUI test is still a genuine timing-sensitive test, and this round did **not** produce a zero-failure full-suite run; that is recorded here rather than presented as green.

### Skips

The 18 skipped checks are integration probes that require an absent/authenticated CLI or explicit live/billed opt-in (`LIMITLESS_ALLOW_REAL=1`). Each reports a reason. They are not counted as passes.

No natural provider quota reset was available during this run. The real Codex TUI quota test uses a **local fake OpenAI-compatible endpoint**; it is controlled evidence, not live-provider proof.

## What the full suite exercised

- quota classification: structured, header and text precedence; multiline and newline-stripped streams;
- exact-session identity, durable wake, retry and usage-window budgets;
- no-reset conservative scheduling without an invented provider timestamp;
- supervisor crash, daemon SIGKILL, restart, orphan adoption and at-most-once delivery;
- two-window recovery under database contention;
- workspace fingerprint change parking;
- replay and stale-plan guards;
- explicit cancellation versus pause, and live-child duplicate prevention;
- idle handoff replacing one verified quota-blocked TUI with the same conversation;
- native PTY fidelity, resize, raw UTF-8 and title filtering;
- daemon identity fencing, recycled-pid refusal, concurrent-start election;
- control-plane handoff nonce, single-use enforcement, cookie auth, SSE and log redaction;
- static UI serving and Tauri launch contract;
- provider argv passing through the OS boundary and through automatic resume;
- OpenCode read-only real session listing and exact resume argv construction;
- real Codex 0.170.0 TUI: quota park → wake → interactive reopen → continuation against a local fake endpoint;
- UI argument parser, launch defaults and settings HTTP merge.

## Real-provider evidence, by provider

| Provider | Evidence | Status |
|---|---|---|
| Codex | Controlled real-TUI quota E2E (passes isolated); exact-thread daemon continuations; process/restart tests | Strongest verified path; natural live quota not available this round |
| Gemini | Live launch with injected UUID; printed provider ID matched the stored `session_ref`; exact listing-index resolution | Live identity verified, resume still index-limited |
| Claude | Argv/stream-json at zero cost; live OAuth expired, no post-quota turn; fresh folder stops at the trust menu | Live post-quota **not verified** |
| OpenCode | Real listing and exact `ses_…`; argv contract | Live post-quota **not run** |
| Cursor / Copilot | Documentation adapters; binaries absent | **NOT VERIFIED** |
| Aider / Goose | No exact-session contract | Not advertised |

## Known benign output

- `node:sqlite` prints an `ExperimentalWarning` on Node 22.19. This is expected and does not indicate a test failure.
- `node-pty` may print `AttachConsole failed` from its console-list helper during PTY cleanup. In this round it appeared alongside the parallel-PTY hook timeouts; the affected tests passed when rerun without that contention. It is not, by itself, evidence of a product failure.
- Native notifications printed during mock tests are test fixtures, not provider traffic.

## Earlier gates

The project previously recorded 434 passed / 18 skipped (2026-11-19) before the productization changes, and 413 / 18 in the multi-provider round. Those numbers are superseded by this run. Historical provider evidence remains described in [PROVIDERS.md](PROVIDERS.md) and [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).

## How to reproduce

```bash
npm ci
npm run typecheck
npm run ui:typecheck
npm run ui:build
npm run build
npm test
npm audit --omit=dev --audit-level=high
```

Do not run destructive tests against the default state database. The suite uses isolated temporary directories; the visual evidence used a separate demo profile.

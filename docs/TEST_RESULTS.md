# Test results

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
| Pre-deployment backup | `C:\Users\kanto\.limitless-resume\backups\state-pre-0.1.3-deploy-20261123.db`; integrity `ok`; SHA-256 `713b6c41cbe83b9eca5f011afb0f812f0bc27e2fcd00d5cfe2697d62e9c2d3cf` |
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

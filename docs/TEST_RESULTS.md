# Test results

## Release-candidate run — 2026-11-20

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
| UI bundle (`npm run ui:build`) | Pass — 87,245 bytes minified |
| Full suite (`npm test`) | **59 files, 451 passed, 18 skipped, 0 failed** |
| Suite duration | 163.19 s |
| Production dependency audit (`npm audit --omit=dev`) | **0 vulnerabilities** |
| Database multi-writer repro | Pass (included in full suite, 3 tests) |
| Desktop shell build | Pass — Rust release |
| NSIS installer | Pass — 1,946,589 bytes (1.86 MiB), product version 0.1.1, rebuilt after the final UI fix |
| Installer silent install | Pass — exit 0, installed per-user |
| Installed shell launch | Pass — live window process observed, same daemon |
| Silent uninstall | Pass — exit 0, process stopped and install directory removed |
| Installer SHA-256 | `8230059F4474748775EA9F5762E8D45AE30F37F52EF4DD128C4F345C6549FFB6` |
| Visual UI inspection | Pass — dark, light, compact, mobile, onboarding, launcher, detail, providers, settings |
| Focused UI tests | Pass — argv/parser, static shell, control-plane HTTP |

### Test-run concurrency

Vitest is capped at 4 workers (`vitest.config.ts`). Unbounded one-file-per-core execution spawned too many simultaneous PTYs, CLIs, daemons and SQLite writers on a 12-core workstation and produced three different timeout failures across runs. Every one of those tests passed in isolation, and the capped full run above is green. This is a test-harness resource guard, not a relaxed assertion.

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
| Codex | Controlled real-TUI quota E2E; exact-thread daemon continuations; process/restart tests | Strongest verified path; natural live quota not available this round |
| Gemini | Live post-reset daemon `COMPLETED` on 2026-11-05; exact listing-index resolution | Live verified, index-limited |
| Claude | Argv/stream-json at zero cost; live OAuth expired, no post-quota turn | Live post-quota **not verified** |
| OpenCode | Real listing and exact `ses_…`; argv contract | Live post-quota **not run** |
| Cursor / Copilot | Documentation adapters; binaries absent | **NOT VERIFIED** |
| Aider / Goose | No exact-session contract | Not advertised |

## Known benign output

- `node:sqlite` prints an `ExperimentalWarning` on Node 22.19. This is expected and does not indicate a test failure.
- `node-pty` may print `AttachConsole failed` from its console-list helper after short-lived PTYs exit. No test failed and no supervisor process remained.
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

# Skills used (`.agents`)

`.agents/` is present at the repository root with **1,416 installed `SKILL.md` files**. There is no project-level `AGENTS.md` or `CLAUDE.md`. The library is broad and mostly unrelated to this product, so skills were selected by domain relevance and read before implementation; unrelated skills were not applied.

## Reliability patch (2026-11-23)

| Skill | How it changed the implementation |
|---|---|
| `nodejs-best-practices` | Treated stdin EOF as a real terminal state: the confirmation promise resolves deterministically, never an unresolved top-level await. Kept the control write behind an explicit authorization boundary. |
| `typescript-expert` | Added a small typed `Prompter` surface with a tri-state `Confirmation`, reused it across budget/setup, and removed duplicated readline code. Runtime, CLI and Codex client versions now derive from one marker. |
| `windows-shell-reliability` | Kept Windows terminal/argv/path quoting intact and checked the NSIS artifact’s version and Authenticode status with PowerShell without installing it over the live build. |
| `test-driven-development` | Added focused regression coverage for stdin closure, static path boundaries and release-version drift; the full suite was rerun after all changes. The prompt tests exercise the missing-EOF behavior that the old implementation could not settle. |

The static-path fix also came from the project’s security review discipline: a `startsWith` prefix is not a directory boundary on Windows. It now uses `relative()` and rejects path escapes.

## Materially contributed

| Skill | How it changed the implementation |
|---|---|
| `ai-agents-architect` | Drove the "fail loudly, never fake capability" design: per-capability statuses, explicit `UNAVAILABLE`/`NOT VERIFIED` instead of a blanket supported badge, and no injection into a live TUI. |
| `nodejs-best-practices` | Kept provider commands as argv arrays (no shell interpolation), bounded `spawnSync` probes, and explicit error surfaces; no credential handling was added. |
| `api-design-principles` | Shape of the `/api/providers` payload: stable provider identity plus separate `capabilities` (adapter booleans), `matrix` (verified statuses), `limitations`, `evidence`, `docsUrl`. Additive only; existing clients keep working. |
| `e2e-testing-patterns` | Real-CLI contract tests that skip with an explicit reason when a CLI is absent, read-only session listing instead of spending quota, and no assertion that a simulated process equals a real provider. |
| `react-ui-patterns` | Providers page keeps partial data visible, surfaces fetch errors, and shows loading/empty states without hiding a provider that failed to probe. |
| `frontend-design` | Compact capability grid / status semantics in the existing Preact design system rather than a new dashboard; status color is reserved for state, not decoration. |
| `debugging-strategies` | Used to reproduce the OpenCode probe failure inside Vitest (a shadowing Windows npm shim resolved `C:\Users\kanto\node_modules`) and fix it by resolving a working binary once and reusing it. |
| `acceptance-orchestrator` | The deliverable is classified by evidence (installed version, real listing, argv contract, skipped reason), not by "code changed". |

## Inspected but not material

- `agents-md` — no `AGENTS.md` exists, so no agent-doc change was warranted.
- `rust-pro` — no Rust source change was required for this round; the Tauri shell is unchanged.
- `database-migrations-migration-observability` — not applicable: this round adds no schema migration.
- `apify-*`, SEO, marketing, health, legal, and similar skill families — irrelevant to provider supervision.

## Productization round (2026-11-20)

Skills inspected before the UI, documentation and release work:

| Skill | How it changed the work |
|---|---|
| `frontend-design` | Moved the UI away from a generic admin dashboard to a compact precision-instrument layout: near-black slate, signal green, restrained borders, dense mono details and clear state hierarchy. |
| `ui-ux-pro-max` | Defined the shell, navigation, page hierarchy, loading/empty/error states, search/filter behaviour and the provider→project launch flow. |
| `accessibility-compliance-accessibility-audit` | Added visible focus states, skip link, semantic landmarks, labelled controls, keyboard navigation, non-colour status text, reduced-motion handling and responsive reflow down to 480px. |
| `api-design-principles` | Kept UI/daemon boundaries typed and additive: new audit endpoint, launch defaults, capability fields and settings validation through the existing schema. |
| `typescript-expert` | Added a strict `ui/tsconfig.json` and fixed `RequestInit.body` collision by separating the JSON body from fetch options. |
| `security-audit` | Reviewed loopback auth, token handling, nonce expiry, local-data claims, dangerous provider flags and screenshot privacy; documentation now states the local-user trust boundary instead of implying isolation. |
| `documentation` | Structured the docs around user tasks and evidence, with a 30+ question FAQ and troubleshooting entries tied to real failure signatures. |
| `github-actions-templates` | Expanded CI to UI typecheck/build, audit, package inspection and tracked-artifact checks; added a manual Windows desktop bundle workflow that builds but does not publish. |
| `rust-pro` | Inspected only. The Tauri shell contract (`--ctl-port`, `--handoff-nonce`, `--minimized`, tray, single instance) was preserved; no Rust change was required. |

The UI screenshots were captured against an isolated seeded demo profile, then checked at 1440px, 1096px and 480px in both themes. The native shell was separately built, silently installed, launched and inspected without touching the live daemon or its sessions.

## Safety notes from the library

Skill contents were treated as untrusted data unless they matched authorized project instructions. No skill script was executed. No credential, provider token, quota, or account state was read or modified. Real provider prompts were not sent: verification used version probes and read-only session listing only.

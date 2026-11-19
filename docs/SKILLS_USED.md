# Skills used (`.agents`)

`.agents/` is present at the repository root with **1,416 installed `SKILL.md` files**. There is no project-level `AGENTS.md` or `CLAUDE.md`. The library is broad and mostly unrelated to this product, so skills were selected by domain relevance and read before implementation; unrelated skills were not applied.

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

## Safety notes from the library

Skill contents were treated as untrusted data unless they matched authorized project instructions. No skill script was executed. No credential, provider token, quota, or account state was read or modified. Real provider prompts were not sent: verification used version probes and read-only session listing only.

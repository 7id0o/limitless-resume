# Development

## Prerequisites

- Node.js 22.13+ (built-in `node:sqlite`)
- npm
- Optional: a C/Rust toolchain for `node-pty` and the Tauri desktop shell
- Optional: provider CLIs for live contract probes

Windows is the primary reference environment. Ubuntu is covered by CI.

## First checkout

```bash
git clone https://github.com/7id0o/limitless-resume.git
cd limitless-resume
npm ci
npm run build
npm run ui:build
node bin/limitless.mjs doctor
```

`npm ci` attempts an optional `node-pty` rebuild. A failure is non-fatal; the pipe fallback is intentional.

## Scripts

| Command | Purpose |
|---|---|
| `npm run build` | TypeScript build of the CLI/daemon |
| `npm run typecheck` | Backend typecheck, no emit |
| `npm run ui:typecheck` | Preact/TypeScript typecheck |
| `npm run ui:build` | Bundle `ui/src/app.tsx` to `ui/app.js` |
| `npm test` | Full Vitest suite |
| `npm run test:unit` | Unit tests |
| `npm run test:e2e` | Mock recovery matrix |
| `npm run test:integration` | Real-CLI contract tests; skip when absent |
| `npm start` | `node bin/limitless.mjs` |
| `limitless test --mock` | Mock suite through the CLI |

There is intentionally no lint/format script. Match the existing style: two spaces, explicit types at module boundaries, no dead abstractions.

## Repository map

```
bin/limitless.mjs          launcher shim
src/cli/                   commander CLI
src/config/                Zod schema, load/save, template
src/core/                  types, FSM, clock
src/daemon/                lifecycle, identity, autostart, terminal launch
src/dashboard/             terminal dashboard
src/detect/                versioned rules and classifier
src/logging/               structured logging and redaction
src/notify/                terminal/native notifications
src/persist/               SQLite store and schema
src/providers/             provider adapters, matrix, tier-2 declarations
src/recovery/              gateway and reconciliation helpers
src/resume/                at-most-once coordinator
src/scheduler/             one wake per session
src/supervisor/            process, PTY, stream buffer, fingerprints, manager
src/time/                  reset-time parsing
src/ui/                    loopback HTTP control plane and static serving
ui/                        built assets and Preact source
desktop/tauri/             Tauri 2 shell
tests/                     unit, e2e, integration
docs/                      product and engineering documentation
```

## Backend conventions

- Durable state before side effects. If a resume is spawned, its ledger row already exists.
- Every state transition goes through the FSM guard table.
- Provider output is parsed into typed events. Never `eval`, execute, or feed it back as control input.
- Never construct shell strings for provider arguments. Use `spawn`/`execFile` argv arrays.
- Never special-case a provider inside the supervisor when an adapter capability belongs in `src/providers`.
- Treat SQLite writes as failable. After a plan is durable, best-effort diagnostic writes must not crash the supervisor.
- A stale child callback must not mutate a newer child's state. Preserve monotonic tokens.
- No telemetry, no remote calls except through a provider CLI.
- No credentials read or stored.

## UI conventions

- Preact + TypeScript, no component framework beyond hooks and context.
- One global `UIContext` provides `notify` and `confirm`; do not use raw `alert`/`confirm`.
- Use icons from `ui/src/shared.tsx`; no icon dependency.
- Use token variables from `ui/app.css`; light/dark are both first-class.
- Every control needs a keyboard-reachable focus state, an accessible name, and a non-colour status.
- Never claim a status the backend cannot prove. "Installed", "verified", "estimated" and "armed" are distinct.
- Live invalidation uses SSE. Do not add status polling. The log viewer may tail its own file while open.
- Destructive actions use the shared confirm modal and explain whether state is preserved.
- Keep page modules focused. `app.tsx` should remain a shell, not a 800-line page.

Build the bundle after every UI edit:

```bash
npm run ui:typecheck && npm run ui:build
```

## Adding a provider

1. Add the ID to `ProviderId` in `src/detect/rules.ts`.
2. Implement `ProviderAdapter` in `src/providers/<id>.ts`:
   - `probe()` — binary and version only;
   - `launch()` — interactive and headless argv;
   - `resumeExec()` — exact identity only;
   - `parseStreamLine()` — documented structured events;
   - `newSessionId()` — only when the CLI accepts a supplied ID.
3. Register it in `src/providers/registry.ts`.
4. Add a `PROVIDER_MATRIX` entry with honest statuses, evidence and limitations.
5. Add textual rules only where structured events do not exist.
6. Add unit contract tests for argv, identity, classification and argument preservation.
7. Add a real-CLI test that skips with a reason when the binary is absent.
8. Do not mark `SUPPORTED` until a real interrupt → wait → exact resume → confirmed completion is observed.

## Adding a setting

1. Add the field to `ConfigSchema` in `src/config/config.ts` with validation and a default.
2. If it is nested, add it to the merge list in `applySettings` (`src/ui/controlPlane.ts`).
3. Expose it in `ui/src/pages/Settings.tsx` only if the backend honours it.
4. Add a test for merge/validation; add an HTTP test when the API surface changes.
5. Update the README/config table and relevant docs.

Do not add a UI switch for a future setting that has no backend behaviour.

## Database changes

- Update the schema block in `src/persist/store.ts`.
- Include a safe, idempotent migration for existing databases.
- Preserve existing sessions.
- Test both a fresh database and an upgrade path.
- Never delete or rewrite historical rows as part of a migration.

Use a copied database or an isolated profile for destructive testing. Back up the default state first.

## Manual testing

```bash
npm run build
npm run ui:build
node bin/limitless.mjs doctor
node bin/limitless.mjs daemon status
node bin/limitless.mjs sessions
node bin/limitless.mjs ui --web
```

Do not kill a live supervisor or daemon merely to test. Use an isolated `--state-file` and `--config`, or a temporary profile.

## Tauri

```bash
cd desktop/tauri
npx --yes @tauri-apps/cli@2 dev
npx --yes @tauri-apps/cli@2 build
```

Quit the installed shell before linking a new build; Windows holds the exe open and the linker reports `Access is denied`.

The shell contract today:

- binary: `limitless-resume-ui`
- args: `--ctl-port`, `--handoff-nonce`, `--minimized`
- one instance; second launch focuses the existing window
- tray with show/quit; close-to-tray
- closing the shell never stops the daemon

## Documentation

Docs are part of the product. Every command and config key must exist. Provider evidence must distinguish:

- controlled tests;
- live authenticated tests;
- tests that were skipped;
- tests that were not attempted.

No placeholder sections. Update the README, FAQ, provider matrix and known limitations when behaviour changes.

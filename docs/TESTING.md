# Testing and evidence

## Principles

- A controlled test with a fake provider is useful, but it is **not** live-provider proof.
- A skipped test is reported as skipped, never as passed.
- Billed or authenticated live checks require explicit opt-in.
- Tests must not be weakened to produce a green run.
- Load-sensitive failures are rerun and investigated; assertions are not relaxed.

## Commands

```bash
npm run typecheck
npm run ui:typecheck
npm run ui:build
npm run build
npm test
npm run test:unit
npm run test:e2e
npm run test:integration
```

Focused:

```bash
npx vitest run tests/unit/ui-argv.test.ts
npx vitest run tests/unit/control-plane-http.test.ts tests/unit/ui-shell.test.ts
```

Through the CLI:

```bash
limitless test --mock
```

## Suites

### Unit

`tests/unit` covers:

- reset-time parsing and timezone assumptions;
- classification precedence and confidence thresholds;
- the FSM and immutable terminal states;
- SQLite store semantics and concurrency;
- scheduler single-wake behaviour;
- the resume-op coordinator and replay guard;
- process identity and tree termination;
- stream newline repair and interactive tail flushing;
- provider argv and structured-event contracts;
- daemon identity fencing;
- control-plane auth, static serving, settings validation, SSE and log redaction;
- session status aggregation and dashboard counts;
- provider-argument parsing and launcher defaults;
- UI shell/Tauri wiring.

### Mock end-to-end

`tests/e2e` uses simulated provider processes and real subprocess boundaries:

- quota exhaustion → park → wake → exact-session continuation → completion;
- no-reset conservative scheduling;
- persistent quota and retry exhaustion;
- supervisor restart and orphan adoption;
- two-window recovery;
- daemon SIGKILL during a wait followed by restart;
- workspace changes during a wait;
- duplicate-delivery uncertainty;
- multi-provider isolation;
- accelerated waits;
- CLI version drift;
- authentication, billing, approval and context-window parking;
- PTY fidelity;
- native terminal launch contracts;
- real Codex TUI against a **local fake endpoint** (no billing).

### Integration

`tests/integration` probes installed CLIs and documented command surfaces. These skip with a reason when:

- the binary is absent;
- the platform cannot run the probe;
- a test explicitly requires a live authenticated session;
- a test would spend provider quota and no opt-in was given.

`LIMITLESS_SKIP_REAL_CODEX_E2E=1` forces the controlled real-binary E2E to skip.

`LIMITLESS_ALLOW_REAL=1` is the manual opt-in for billed real-provider checks. It is never required for CI and is not used in the default verification run.

## What is proven vs. not proven

### Controlled, repeatable

- exact-session identity propagation through the supervisor;
- durable wake, restart, adoption and at-most-once ledger;
- all classification categories and parking reasons;
- native terminal launch with the expected argv and workspace;
- daemon/UI sharing one database, one control plane and one ownership model;
- native shell static serving and authentication;
- provider argument parsing without shell evaluation.

### Live, limited evidence

- **Codex**: live daemon wake and exact-thread continuation on earlier runs; controlled real-TUI quota E2E against a local fake endpoint. A natural live quota reset was not available in this productization round.
- **Gemini**: live post-reset daemon `COMPLETED` on 2026-11-05 with one confirmed resume operation.
- **Claude**: exact-resume argv and stream-json parsing at zero cost. Live post-quota completion **not verified** because the local OAuth session was expired.
- **OpenCode**: real session listing and exact `ses_…` identity plus argv contract. No live post-quota continuation.
- **Cursor / Copilot**: documentation-only adapters. CLIs not installed. **NOT VERIFIED**.
- **Aider / Goose**: no exact-session contract. Not advertised for recovery.

### Not proven

- universal natural quota recovery for every provider;
- seamless in-process continuation of a live TUI;
- exactly-once delivery;
- recovery while the computer is powered off;
- signature/trust of the unsigned NSIS installer.

## Test environment discipline

- Do not point tests at the default production database.
- Use `mkdtemp` directories, isolated state files and temporary configs.
- Do not kill a live user supervisor or daemon.
- Back up `state.db` before any manual daemon-level experiment.
- Real provider probes must not print credentials or transcript content.

## UI verification

```bash
npm run ui:typecheck
npm run ui:build
```

Then, with a built shell or `limitless ui --web`:

1. Overview loads with real counts and runtime paths.
2. Search and every filter return consistent rows.
3. Session detail loads events, audit, process identity and a bounded log tail.
4. Pause, resume, cancel and archive confirmations explain their effects.
5. Launcher requires a provider and project for native mode; prompt is optional.
6. Settings persist, survive reload, and apply the theme in both directions.
7. Provider cards show installed state separately from capability status.
8. Keyboard focus is visible; Alt+1..4 navigates.
9. A narrow window has no horizontal overflow.

Screenshots used for release evidence live in `docs/screenshots/`.

## Current verification record

The release-candidate run is recorded in [TEST_RESULTS.md](TEST_RESULTS.md), including exact pass/skip counts, duration, commands and known environment limitations. That file is evidence, not a promise about other machines.

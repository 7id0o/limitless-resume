## What changed

<!-- One or two sentences on the user-visible outcome. -->

## Why

<!-- The problem, failure mode, or requested behaviour. -->

## Verification

- [ ] `npm run typecheck`
- [ ] `npm run ui:typecheck`
- [ ] `npm run ui:build`
- [ ] `npm run build`
- [ ] `npm test`
- [ ] Desktop build/install smoke test, if the shell changed

Commands and results:

```text

```

## Risk and recovery

<!-- Does this touch persisted sessions, the resume ledger, daemon ownership, a live process, or provider credentials? If yes, explain the migration and rollback. -->

## Evidence labels

- [ ] Controlled/mock tests only
- [ ] Real CLI probe at zero cost
- [ ] Live authenticated provider test (describe authorization and cost)
- [ ] Provider capability claim added or changed (link evidence)

## Safety

- [ ] No credentials, tokens, transcripts, personal paths, databases, logs or build artifacts
- [ ] No quota bypass, account rotation, automatic approval, or dangerous flag injection
- [ ] Documentation updated for commands, settings or capabilities
- [ ] New tests are meaningful and no assertions were weakened

Closes #

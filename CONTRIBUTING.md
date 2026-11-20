# Contributing

Thanks for improving LIMITLESS RESUME. The project values truthful behaviour over broad claims.

## Before you start

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SECURITY.md](docs/SECURITY.md).
- For a provider change, read [docs/PROVIDERS.md](docs/PROVIDERS.md).
- Search existing issues and pull requests.
- For large changes, open an issue describing the user problem, not only the implementation.

## Development

```bash
npm ci
npm run build
npm run typecheck
npm run ui:typecheck
npm run ui:build
npm test
```

Node.js 22.13+ is required. The primary platform is Windows 11; CI also covers Ubuntu.

## Pull requests

A good PR:

- solves one problem;
- includes tests for changed logic;
- preserves existing sessions and database compatibility;
- does not weaken assertions or skip tests to go green;
- distinguishes controlled tests from live provider evidence;
- updates documentation when commands, settings or capabilities change;
- contains no credentials, personal paths, database files or build artifacts.

Use the pull request template.

## Coding standards

- Match the existing TypeScript style.
- Prefer explicit types at module boundaries.
- Do not build shell strings for provider arguments; pass argv arrays.
- Persist durable state before side effects.
- Never approve permission prompts, inject keystrokes by default, or add dangerous flags automatically.
- Never claim a provider capability without evidence. `SUPPORTED` means implemented **and** verified.
- Keep provider-specific behaviour in adapters, not in the supervisor.

## Tests

- Use temporary directories and isolated state.
- Do not touch a developer's live daemon or default database.
- Real-provider checks that spend quota require explicit opt-in.
- A skip must state why.
- A fake-endpoint test is not live-provider proof.

## Commit messages

Use an imperative summary, optionally conventional prefixes:

```
fix: preserve exact session id after daemon restart
docs: separate controlled and live provider evidence
ui: add keyboard navigation to the session list
```

Do not add AI attribution unless the repository owner has requested it.

## Security

Do not report vulnerabilities in a public issue. Follow [SECURITY.md](SECURITY.md).

## Code of conduct

Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

Contributions are accepted under the MIT license.

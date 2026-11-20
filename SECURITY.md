# Security policy

## Reporting a vulnerability

Please use GitHub's **private vulnerability reporting** for this repository. Do not open a public issue containing:

- API keys, OAuth tokens, cookies or control tokens;
- provider transcript content;
- personal filesystem paths;
- a reproduction that could affect another user's machine.

Include the affected version, platform, minimal reproduction, impact and preconditions. There is no bug bounty; reports are handled on a best-effort basis.

## Supported versions

Security fixes target the current release line. Older builds are not separately maintained.

## Scope reminders

LIMITLESS RESUME is local-first. It does not operate a remote service and does not read provider credentials. The daemon binds its control plane to loopback and authenticates the desktop shell with a one-time nonce and an HttpOnly cookie.

A process running as the same OS user can read local state and the control token. That is the local-user trust boundary, not a multi-tenant boundary.

Provider CLIs and provider services are third-party systems. Report vulnerabilities in those products to their vendors.

Full security model and data inventory: [docs/SECURITY.md](docs/SECURITY.md).

## Safe research

- Use an isolated state directory and test provider account.
- Do not test against another person's session or machine.
- Do not attempt quota bypass, account rotation or credential extraction; those are out of scope and violate the product's boundaries.
- Do not publish exploit details before a fix has been coordinated.

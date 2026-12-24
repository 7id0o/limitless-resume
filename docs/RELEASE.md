# Release guide

## Release gates

Do not publish if any of these is false:

- `npm run typecheck` passes.
- `npm run ui:typecheck` passes.
- `npm run ui:build` produces a non-empty bundle.
- `npm run build` passes.
- `npm test` passes, with skips explained.
- `npm audit --omit=dev` has no unresolved production vulnerability.
- A clean `npm pack --dry-run` contains only intended files.
- The desktop build succeeds and the installer launches the correct version.
- The installer is installed, exercised and uninstalled in an isolated environment.
- No credential, token, personal path, database, log or build artifact is committed.
- Documentation matches shipped behaviour.

## Version synchronization

The release version must match in:

- `package.json` and the root entries in `package-lock.json`;
- `src/core/version.ts` (the CLI, daemon and UI runtime marker);
- `desktop/tauri/src-tauri/tauri.conf.json`;
- `desktop/tauri/src-tauri/Cargo.toml` and the `limitless-resume-ui` entry in `Cargo.lock`;
- the installer filename and release notes.

For `1.0.0-rc.3`:

```bash
npm version 1.0.0-rc.3 --no-git-tag-version
```

Then update the runtime and Tauri/Cargo versions manually. The release-hygiene test fails if any marker disagrees. Check:

```bash
grep -R "1\\.0\\.0-rc\\.3" package.json package-lock.json src/core/version.ts \
  desktop/tauri/src-tauri/tauri.conf.json desktop/tauri/src-tauri/Cargo.toml
npx vitest run tests/unit/version-consistency.test.ts
```

## Build locally

```bash
npm ci
npm run typecheck
npm run ui:typecheck
npm run build
npm run ui:build
npm test
npm pack --dry-run
```

Pack the npm artifact:

```bash
npm pack
```

This writes `limitless-resume-1.0.0-rc.3.tgz`. Inspect its file list before publishing.

## Desktop build

```bash
cd desktop/tauri
npx --yes @tauri-apps/cli@2 build
```

Outputs:

```
src-tauri/target/release/limitless-resume-ui.exe
src-tauri/target/release/bundle/nsis/Limitless Resume UI_1.0.0-rc.3_x64-setup.exe
```

Before rebuilding on Windows, quit the installed shell. Windows holds the executable open and the linker reports `Access is denied`. Do not stop the supervising daemon for this.

The bundle is per-user and unsigned in this repository. Release builds should be code-signed. Keep the certificate and password in CI secrets; never commit them.

## Installer smoke test

Use PowerShell so the installer is waited on:

```powershell
$installer = ".\desktop\tauri\src-tauri\target\release\bundle\nsis\Limitless Resume UI_1.0.0-rc.3_x64-setup.exe"
$p = Start-Process -FilePath $installer -ArgumentList "/S" -Wait -PassThru
$p.ExitCode

$exe = "$env:LOCALAPPDATA\Limitless Resume UI\limitless-resume-ui.exe"
(Get-Item $exe).VersionInfo.ProductVersion
```

Launch it while a test daemon is running, confirm the expected window and health metadata, then close it.

Uninstall:

```powershell
$entry = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*" |
  Where-Object DisplayName -like "*Limitless Resume*"
& $entry.UninstallString
```

Confirm the install directory is gone and no uninstall entry remains. Do not remove user state during an installer test.

## Manual update procedure

There is no auto-updater. Updating is an explicit per-user reinstall:

1. Quit the desktop shell (tray → Quit). Supervision stays in the daemon; do not stop it to replace a viewer.
2. Verify the new installer's SHA-256 against the published value.
3. Run the installer silently or interactively. It replaces the binaries in `%LOCALAPPDATA%\Limitless Resume UI`; the state database in `%USERPROFILE%\.limitless-resume` is untouched.
4. If the daemon build changed, run `limitless daemon restart`. Active wake plans, conversation IDs and history are reloaded from SQLite.
5. Start `limitless ui`. Confirm the Runtime identity panel shows the same `state.db`, the expected session count, and no recovery plan disappeared.

Rollback: uninstall the current build, then install the previous installer. Uninstalling does not delete `%USERPROFILE%\.limitless-resume`.

## Code signing (not configured)

No certificate is available in this repository and none is invented. The shipped installer is **unsigned**. To sign a future build:

1. Obtain an Authenticode code-signing certificate for the publisher.
2. Keep the certificate and password in CI secrets; never commit a `.pfx` or its password.
3. Sign after the bundle is produced:

```powershell
signtool sign /sha1 <CERT_THUMBPRINT> /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 `
  ".\desktop\tauri\src-tauri\target\release\bundle\nsis\Limitless Resume UI_1.0.0-rc.3_x64-setup.exe"
Get-AuthenticodeSignature ".\Limitless Resume UI_1.0.0-rc.3_x64-setup.exe" | Format-List Status,SignerCertificate
```

Alternatively configure `bundle.windows.certificateThumbprint` / `bundle.windows.digestAlgorithm` / `bundle.windows.timestampUrl` in `tauri.conf.json` for CI machines that already have the certificate installed. Do not disable SmartScreen, Defender or any endpoint protection to work around an unsigned binary.

## Checksums

```powershell
Get-FileHash ".\Limitless Resume UI_1.0.0-rc.3_x64-setup.exe" -Algorithm SHA256
```

Publish the SHA-256 beside the artifact. Do not claim a signature that was not produced.

## CI

`.github/workflows/ci.yml` covers:

- Windows and Ubuntu;
- clean install;
- backend and UI typecheck/build;
- full tests;
- database multi-writer repro;
- package dry-run;
- dependency audit;
- doctor (advisory).

`.github/workflows/desktop.yml` builds the Windows Tauri bundle on manual dispatch and version tags, then uploads the exe and installer. It does not sign or publish a GitHub release.

A tag-triggered build is an artifact, not a publication. Publishing requires explicit authorization.

## Release notes

Include:

- user-facing changes;
- security-relevant changes;
- provider verification changes, clearly labelled controlled vs. live;
- known limitations;
- installer checksum;
- signing status.

Never describe a controlled fake-endpoint test as live-provider proof. Never describe a skipped provider check as passed.

## Repository hygiene

Check before commit:

```bash
git status --short
git diff --stat
git diff --check
```

Must not be committed:

- `node_modules/`, `dist/`, `target/`, `.tgz`;
- `state.db`, WAL/SHM files, logs;
- `control-token.txt`, `control-port.txt`;
- `.env` or provider credentials;
- screenshots containing personal paths, tokens or provider content.

`.gitignore` covers the common artifacts. Review staged paths explicitly; do not use an indiscriminate `git add -A` on a machine with live state.

## Post-release

- Verify the published npm file list.
- Verify the installer checksum.
- Check the daemon version and UI version agree.
- Monitor issues for provider CLI version drift.
- Never silently widen a capability claim; update [PROVIDERS.md](PROVIDERS.md) and [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) with evidence.

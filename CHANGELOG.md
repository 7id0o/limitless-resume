# Changelog

All notable changes are recorded here. The project follows semantic versioning for its public CLI and desktop UI.

## 1.2.1 — 2027-01-02

### Fixed

- The section links in Settings no longer change the page address, so they stay on Settings instead of jumping back to Overview. The Desktop section also stopped using the same element id as the app root.
- The **Skip to content** link no longer changes the page address. It moves focus to the page content and stays on the current page.
- A request with a malformed cookie now gets a 401 refusal instead of a 500 server error.

### Changed

- The session log endpoint no longer reads and splits the whole log file on every poll. It keeps a line index and reads only new lines and the requested slice. A truncated or replaced log rebuilds the index. This keeps the two-second log viewer light on long session logs.
- The README screenshots now show the redesigned dashboard.

## 1.2.0 — 2027-01-02

### Changed

- The dashboard has a new look: a deep petrol-slate base with a brass accent in dark mode, a cool mineral base with deep brass in light mode. Headings use Space Grotesk, body text uses IBM Plex Sans, and numbers and commands use IBM Plex Mono.
- Buttons, input fields, switches, badges, cards, session rows, the command palette, dialogs and toasts were redrawn to match the new style.
- The top bar is slimmer and keeps the page name beside the window state.
- On phones and narrow windows the sidebar becomes a short bar across the top of the page, and the page links scroll sideways in it.

### Added

- The Overview focus card has a fine-ticked dial in the corner. It moves a little as the page scrolls.
- Blocks below the fold fade and rise into view as you scroll. Blocks already on screen show at once. The motion turns off when the system asks for reduced motion.
- The page scrolls back to the top when you move to another page.

## 1.1.2 — 2027-01-01

### Removed

- The Freebuff provider is removed from the tool, tests, docs and package keywords.

## 1.1.0 — 2026-12-29

### Fixed

- A working session is no longer parked by its own stale quota banner. After Limitless types the continuation into an open agent window, the agent's screen can redraw the old "usage limit" banner without its reset-time line. That redraw was read as a new limit, so the session went to **waiting for you**, used up its retry budget and never continued again (seen on a live codex run 13 seconds after "Continue" was sent). Such a text-only notice with no reset time is now ignored once a known reset was already satisfied. A real new limit still gives its own reset time and is scheduled as before.

### Changed

- `limitless init` now offers to start the background supervisor at login with **Yes** as the default answer, so automatic resume keeps working after a reboot and with no dashboard open. Automatic resume itself was already on by default. `limitless daemon uninstall` removes the login entry.

### Added

- **Command palette.** Ctrl+K, Cmd+K or `/` opens a search over pages, recent sessions (name, folder or id) and a few actions. Arrow keys move, Enter opens, Esc closes, and focus returns to the previous element. A **Jump to…** button in the sidebar makes it discoverable.
- **Keyboard map.** Press `?` to see every shortcut. A **Show keyboard shortcuts** action is also in the palette.
- Moving between pages now places keyboard focus on the page content, so arrow keys and Tab continue from the new page.
- **Prompt enhancer.** **New session → Run a task** has an **Improve prompt** button, and the per-window **Message** editor has **Improve message**. On an explicit press, the daemon reads the chosen folder (stack, package manager, real scripts, main folders, file count, entry files, `AGENTS.md`-style instructions, git branch, uncommitted files, last commits) and returns a work brief: your words verbatim as **Goal**, a start rule for the recognised kind of work, a **Done means** check with the real commands, and the limits this project follows. The folder's own rule files (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `copilot-instructions.md`) are read, a few lines each; no other file contents are read. `node_modules`/`dist`/`target` are skipped.
- **Rules you already wrote.** The panel lists the first lines of your project's rule files, so the brief follows them. Fenced code and secret-shaped lines are skipped, and each file is capped at 6 lines.
- **Files that match your words.** Words in your draft are matched against the real paths in the folder, and the brief points at the files it finds. It never prints a path that is not there.
- **Read this chat.** A checkbox in the task panel and in the **Improve prompt** CLI reads the last lines of the current session on this machine, only when you press the button. Interactive sessions now keep a small side file for this (`<log>.chat`, capped at 64 KB), so the full log is not needed. Headless sessions keep no chat text, and the panel says so.
- **Short brief.** A **Short** toggle returns five lines instead of a full brief, for a small box.
- **Earlier briefs.** The last five briefs for the current folder are kept in this browser only, with **Use** and **Clear history**.
- **`limitless enhance [draft...]`** runs the same enhancer from the terminal: `-w/--workspace`, `-f/--file`, `-s/--session`, `--read-chat`, `--mode task|continuation|short`, `--json`. The brief goes to stdout and the notes go to stderr, so it pipes into a file.
- The brief text can be previewed, copied, inserted, or discarded. **Undo** restores your own text after insertion. A continuation message stays short because Limitless types it into the agent window; it adds the last stop, the continuation number, the original task and the real test command.
- The enhancer calls no model: no quota, no account, no network, and the same draft always gives the same brief. It never invents files, commands or requirements, and it says so when the folder cannot be read.

### Tests

- `tests/unit/prompt-context.test.ts`: real stack/commands/conventions/entry files, build-folder skips, a missing folder, git facts.
- `tests/unit/prompt-enhance.test.ts`: kind detection, vague/secret/question warnings, verbatim goal, facts and limits, structured drafts, short continuation messages, empty draft, rule lines, short mode, chat tail.
- `tests/unit/prompt-transcript.test.ts`: chat tail reading, ANSI and supervisor-line removal, redaction, file names in chat text.
- `tests/unit/chat-tail.test.ts`: append, size cap, trim, a write that fails.
- `tests/unit/control-plane-http.test.ts`: token requirement, real facts in the response, session workspace for a continuation, empty draft and missing workspace, `readChat`, no secret in the response.
- `tests/unit/tui-continue.test.ts`: a replayed no-reset quota banner after the continuation was typed keeps the session running and uses no retry.

## 1.0.0 — 2026-12-28

First stable release. The installer is unsigned (see [docs/RELEASE.md](docs/RELEASE.md)).

### Fixed

- On Windows, Backspace could erase a whole word in an agent TUI started with `limitless <provider>`. ConPTY reads byte `0x08` as Ctrl+Backspace (delete word) and `0x7f` as plain Backspace; terminals that hand a plain Backspace to Node as `0x08` (legacy console input) hit the wrong mapping. The interactive wrapper now sends `0x7f` for a standalone `0x08`. Escape sequences — including win32-input-mode key records, bracketed paste and OSC strings — pass through unchanged, also when split across reads.
- `limitless status --watch` and `limitless dashboard` cleared the screen every second on the main terminal buffer, so scrolling up was impossible and the user's scrollback was overwritten. Both views now draw on the terminal's alternate screen buffer (like `less` or `htop`) and restore the previous screen, cursor and scrollback when they exit.
- Session **Agent log** viewer: a log longer than one page opened on its oldest lines and crawled forward 300 lines per poll. It now opens on the newest 1000 lines (`GET /api/logs/:id?tail=1`).
- Session **Agent log** viewer: auto-follow scrolled before the new lines were in the DOM, so the next chunk kicked the view into the middle of the log and turned follow off. Follow now pins to the newest line after the render. Scrolling up keeps your position while new output arrives, and a **Jump to latest ↓** button re-attaches follow.
- Page navigation jumps to the top of the page instantly. The main area no longer animates a smooth scroll, which felt laggy with a touchpad and delayed the new page.

### Changed

- Providers, Activity and Diagnostics are now first-level sidebar items (they were only reachable from Settings).
- Alt+1 to Alt+7 switch pages in sidebar order; each sidebar tooltip shows its shortcut.

### Tests

- `tests/unit/windows-input-normalizer.test.ts`: Backspace normalization, win32-input-mode records, bracketed paste, OSC strings and split reads.
- `tests/unit/control-plane-http.test.ts`: `tail=1` returns the last lines and points `nextOffset` at the end of the log.

## 1.0.0-rc.8 — 2026-12-27

### Fixed

- On Linux, a quota reset that landed just after the agent process exited could be refused with "original agent process is STILL alive". An exited child that the kernel has not reaped yet still answers `kill(pid, 0)`, so the supervisor read that zombie as a live agent and parked the session until the next heartbeat. `isPidAlive` now reads the process state from `/proc/<pid>/stat` on Linux and treats a zombie as gone. macOS keeps the conservative answer because it has no `/proc`.
- `limitless run --headless` installed its SIGINT/SIGTERM handlers only after the child was launched. A Ctrl+C in that window hit Node's default action, so the process died by signal instead of stopping supervision and exiting 0. The handlers are now installed before the launch.

### Tests

- New `tests/unit/pid-liveness.test.ts` covers the zombie and dead process states and the pid sanity checks.
- The Linux end-to-end flakes (`mock-e2e`, `audit-fixes`, `regressions`, `cli-lifecycle`) are reproduced in WSL and pass in repeated runs after the two fixes above.

## 1.0.0-rc.7 — 2026-12-26

### Fixed

- The installed desktop shell no longer opens a black window when it is started from the Start Menu. A launch without a dashboard URL now shows a page that asks you to run `limitless ui`. Before this, the window loaded `about:blank` and stayed black.
- A second `limitless ui` loads the dashboard in a shell window that is already open. Before this, the single-instance handler only focused the old window, so a window without a dashboard stayed empty.

### Changed

- The npm package includes `ui/shell.html` and `ui/shell.css`, the fallback page for the desktop shell. The desktop shell may now open `tauri.localhost` assets; the dashboard origin still has to be loopback.

### Tests

- The wall-clock reset-text test (`4:30 PM today`) now uses a fixed morning time. With `Date.now()` it failed for the rest of the day after 4:30 PM local, which is when the full suite happened to run.

## 1.0.0-rc.6 — 2026-12-26

### Added

- `limitless doctor --json` prints the same checks in one machine-readable report (`ok`, `problems`, `checks[]` with `ok`/`warn`/`info` levels, version, platform). Text output is unchanged.
- `limitless sessions --json`, `limitless status --json` and `limitless providers --json` print a stable machine-readable shape for scripts and agents. The session shape is a fixed projection: stored argv, the task prompt and the continuation message stay out of the output.

### Fixed

- A misspelled command now says `error: unknown command '<name>'` and points to `limitless --help`. Before this, it reported "too many arguments" from the guided-launch action.
- The overview lead card no longer repeats the session reason in the footer, and "Next action" names the real action (Reply, Sign in, Resume) instead of a dash.
- Control-plane error replies carry `x-content-type-options: nosniff`, like every other reply.

- The supervisor's log directory expands only a leading `~`. It used to replace the first `~` anywhere in the path, so a Windows 8.3 short path such as `C:\Users\RUNNER~1\AppData\Local\Temp` became `C:\Users\RUNNERC:\Users\runneradmin1\...` and every log write failed with `ENOENT`.
- The version-consistency test compares line endings as LF, so a Windows checkout with `core.autocrlf` no longer fails on the Tauri lockfile.
- The support bundle redacts POSIX temporary and system paths (`/tmp`, `/var`, `/private`, `/root`, `/opt`, `/srv`, `/mnt`, `/media`, `/run`) as well as `/home` and `/Users`, so a Linux or macOS daemon no longer exports its workspace path. A URL's own path is left alone.

### Tests

- `killFixtureProcs` is skipped on non-Windows platforms. The Ubuntu runner has no `powershell`, so four end-to-end files failed in cleanup with `spawnSync powershell ENOENT`.
- End-to-end tests find the mock provider wherever the helper writes it. `provider-args` and one `audit-fixes` case pointed at the Windows `.cmd` name on every platform, so off Windows the mock child never started and the tests timed out.
- The live resize test is skipped where ConPTY does not exist. Its evidence is a Windows console event (`CSI 8;<rows>;<cols>t`), which a Linux pty does not emit.
- The guardian test waits for the verified phase instead of sampling it once, and the manual-resume waits have headroom for a busy runner.
- `docs/screenshots/` shows the current dashboard: light, dark and compact overview, sessions, one parked session, launcher, providers, activity, diagnostics and settings.

## 1.0.0-rc.5 — 2026-12-25

### Added

### Changed

- **Automatic resume is ON by default.** A real log showed a wake firing on time and then parking with `auto-resume not enabled`, because a first-run config file wrote `autoResume: false`. The same applies to `resume.allowPtyInjection`, which is now `true`, so an open Codex window gets the continuation typed into it instead of waiting for the window to close. `manualOnly` and `dryRun` remain available, and the destructive idle handoff stays opt-in.
- Config files with `schema: 1` are migrated on load to `schema: 2`: `autoResume` and `resume.allowPtyInjection` become `true` unless the file sets `manualOnly: true`. The old file is kept as `config.json.pre-v2.bak`.
- `limitless ui` opens the browser through `cmd /c start` on Windows and falls back to `explorer.exe`. The old single `explorer.exe <url>` call is the usual reason the dashboard never opened. If no launcher starts, the command prints the one-time 60-second link instead of reporting success.
- The overview shows a warning banner with a `Turn on automatic resume` button whenever `autoResume` is off, and the launch notice for an off setting is now a boxed block instead of one quiet line.
- `limitless setup` asks for automatic resume with `[Y/n]`, and `limitless config init` now says the setting is on.
- The dashboard has a new design: a control-room panel with graphite surfaces, hairline rules and one warm signal colour. The overview leads with the time to the next continuation and a three-station rail (now, quota reset, continues) built from real times only.
- The dashboard bundles its own fonts (Space Grotesk, IBM Plex Sans, IBM Plex Mono) in `ui/fonts.css`, so it needs no network and stops falling back to system fonts. The control plane now serves `.woff2` with the `font/woff2` type.
- An interactive launch now says `Auto-resume is OFF for this run` when `autoResume` is not enabled. Before this, a default install printed nothing and a supervised run looked automatic when nothing could continue.
- `limitless doctor` reports the effective continuation policy: auto-resume, open-window typing (`resume.allowPtyInjection`), TUI reopen (`resume.reopenTui`) and idle handoff (`resume.handoffOpenTui`). A disabled auto-resume is listed as a problem with the exact repair action.

## 1.0.0-rc.4 — 2026-12-24

### Changed

- The desktop UI uses one flat design: muted blue accent, plain text buttons, no icons, no gradients or shadows. Spacing is tighter and empty filler space is removed.
- README screenshots are recaptured with the new UI.
- Removed internal test result logs, old release draft files and generated Tauri schema files from the repository.

## 1.0.0-rc.3 — 2026-12-24

### Added

- Prefix launch for every provider: put `limitless` before an agent command and its arguments go to the agent. For example, `limitless codex --yolo --no-daemon resume <thread-id>` starts the same Codex command under supervision. Unknown flags and everything after the agent arguments are forwarded verbatim; limit flags before the agent arguments still work.
- Per-window continuation message. Open a session and select **Change for this window** under **Next step → Message**. A saved message for one window takes priority over the default message. Leave it empty to use the default again.
- `POST /api/session/:id/message` and the `continuation_message` SQLite column store the per-window message. Existing databases migrate in place.

### Changed

- The continuation is sent one minute after the reset by default. `postResetExtraDelayMs` stays `60000` and the `resumeSafetyMarginMs` default is now `0`. **Extra safety margin** moved to **Advanced settings**.
- **Settings → Recovery → Message after reset** is now **Default message after reset** and explains that a per-window message takes priority.
- The desktop UI uses a quieter graphite and mint system: removed ambient grid, glows, the orbit empty-state mark and sparkle icons; replaced them with flat marks, calmer heading weights and one accent action. The compact header uses icon-only navigation and has no horizontal overflow at 360 px.
- Launcher command preview uses the new prefix form. Settings links for FAQ and Troubleshooting now point to the correct file names.
- Documentation screenshots, README, and the User guide were updated for the prefix command, per-window message, and timing defaults.

### Verification

- Added tests for prefix argument forwarding, global flag hoisting, per-window message storage and precedence, and the new timing default.

## 1.0.0-rc.2 — 2026-12-22

### Added

- Per-user crash guardian. Login autostart now starts the guardian, which starts exactly one daemon, restarts it only after an unexpected exit (at most five times in ten minutes), and stops after an explicit manual stop for the current boot.
- Durable lifecycle records for the stop request, the last supervisor exit, and guardian health. `limitless daemon status`, `doctor`, `/api/health` and the Diagnostics page report them.
- Supervisor state in the desktop UI: a Crash guard pill, runtime details on Overview, Diagnostics checks for the guardian and the last exit, and Settings text that distinguishes login protection from a running guardian.

### Fixed

- A provider probe no longer freezes the desktop UI. The adapters read their CLI version with a blocking spawn, so one provider check stalled the control plane, the SSE stream and every other request for about five seconds. Probes now run in a worker thread, and the snapshot is warmed when the daemon starts, so the Providers page opens with data. Measured on the same daemon: `/api/health` answered in 4-42 ms while a cold provider refresh took 4.8 s.
- The Providers and Activity pages could stay on their loading skeleton because of that stall; both load on first open now.
- An empty state no longer puts its action button on the same line as its text.
- Windows login autostart falls back to a per-user `HKCU\...\Run` entry (`wscript.exe //B` starting `%LOCALAPPDATA%\LimitlessResume\guardian.vbs`) when a logon scheduled task cannot be created. A real restart showed that this Windows build does not run a `.vbs` placed in the Startup folder. The launcher uses absolute config and binary paths and appends guardian output to `guardian.log` so a logon failure can be diagnosed.
- Installing the autostart entry no longer creates a literal `~` folder next to the working directory when `background.logDir` is written as `~/...`. The log path is expanded first.
- `daemon status` now names the real guardian outcome after a manual stop instead of saying the guardian never ran.
- The guardian records the daemon identity captured before a status check can remove a stale pid file, so a crash replacement starts instead of being blocked.
- Control-plane requests time out after 20 seconds, and the launcher shows the error with a Retry action instead of an endless “Detecting…” state.
- The mock agent answers `--version` in every scenario without consuming a turn, like a real CLI. The daemon probes provider CLIs at startup, and a probe that consumed a turn made the two-window recovery test fail about half the time. The provider-argument test now asserts the documented two-window contract instead of relying on that lost turn.

### Changed

- Provider probes are cached for 60 seconds, the cache is warmed at daemon start and the Providers Refresh action forces a new probe.
- The desktop UI has a motion and depth pass: ambient light and a faint grid behind the shell, a lit top edge and hover lift on panels, a status rail on the metric tiles, per-provider glyph colours, staggered page and row entrances, an animated orbit mark in empty states, a calmer accent action in session rows, styled scrollbars and tabular numerals. All motion is disabled under `prefers-reduced-motion`.
- The documentation screenshots were recaptured from an isolated demo profile.
- Release identity is `1.0.0-rc.2`. No provider capability claim changed in this candidate.

## 1.0.0-rc.1 — 2026-11-23

### Added

- Redesigned desktop control plane with Overview, Sessions, Launch agent, Providers, Activity, Diagnostics and Settings surfaces, grouped navigation and Alt+1…7 shortcuts.
- Sanitized diagnostics bundle at `limitless diagnostics [--out <path>]` and `GET /api/diagnostics`; it excludes prompts, transcripts, argv, workspace paths, log contents and full provider conversation identifiers.
- Durable audit timeline at `GET /api/activity` with category filters and search.
- Shared session explorer with server-derived readiness, search, multi-select archive and per-row recovery controls.
- Scheduler, diagnostic-sanitizer, control-plane and auth-handoff regression tests.

### Fixed

- A wake more than ~24.8 days away no longer overflows Node's timer and fires immediately; the scheduler re-arms in bounded chunks against the wall clock.
- Structured logging now replaces the entire secret value with `***redacted***` instead of preserving its last six characters.
- The browser handoff proves the new HttpOnly cookie is accepted before loading the app, eliminating the first-load empty dashboard caused by the `Set-Cookie`/redirect race.
- Provider detection now shows a real skeleton and honest “Detecting…” copy instead of three blank cards and a misleading zero count.
- Provider argument fields and session evidence warn that arguments are persisted and that credentials belong to the provider CLI.

### Changed

- Release identity is `1.0.0-rc.1`; Windows code signing and several live-provider continuation gates remain unverified.

## 0.1.3 — 2026-11-23

### Fixed

- Interactive CLI confirmations now resolve on stdin EOF. `limitless budget` and `limitless setup` report that nothing was changed instead of terminating with an “unsettled top-level await” warning.
- The budget confirmation explains how to complete the change with `--yes` when the input stream closes, without treating EOF as authorization.
- The desktop confirmation dialog no longer steals focus back to its primary action on every one-second clock render. Tab and Shift+Tab stay inside the dialog, Escape cancels, and focus returns to the control that opened it.
- Static UI serving uses a real path-boundary check instead of a raw string prefix, rejecting sibling-directory paths that share the root’s name.

### Changed

- The CLI version string and Codex app-server client identity now come from the single `src/core/version.ts` marker; the release consistency test fails if npm, Tauri, Cargo or the built marker disagree.

## 0.1.2 — 2026-11-22

### Changed

- The default local supervision cap is now 72h, initialized reset-aware at the first quota wait: within the cap it covers the provider-safe wake plus a 6h local recovery window.
- Provider quota resets and local supervision budgets are displayed as separate deadlines in the CLI, session status and desktop UI.
- A local cap that ends before the provider-safe wake is reported as not recovery-armed with the exact shortfall; an existing/historical cap is never extended automatically.
- `limitless budget <id> --cover-reset` computes the explicit extension needed to cover the provider-safe wake and recovery window.
- Long-running supervision is an explicit opt-in (`unattendedExtendedMaxMs`, up to 30 days) in Settings and has the same bounded retry, quota, approval and usage-window controls.

### Fixed

- Multi-day provider quota windows no longer become ineligible solely because the old 24h default expired first.
- A manual resume with an expired local cap now refuses before starting an agent and points to the explicit extension command.

## 0.1.1 — 2026-11-20

### Added

- Native interactive supervision for Codex, Claude Code, Gemini, OpenCode, Cursor CLI and Copilot CLI, with documented per-provider capability status.
- Desktop control centre rebuilt as focused Preact modules with:
  - overview metrics, search, filters and session management;
  - session detail with recovery evidence, events, audit trail and bounded log tail;
  - provider→project native launcher with optional headless mode;
  - provider capability detail separated from installation state;
  - grouped live settings, onboarding checklist, keyboard navigation and persistent dark/light themes.
- Global toast and confirmation dialogs that explain pause versus cancel.
- `defaults` configuration block for launcher provider, workspace and mode.
- Provider-argument parser with quote handling and no shell evaluation.
- UI typecheck project and `ui:typecheck` script.
- Complete documentation set: user guide, provider matrix, 30+ question FAQ, troubleshooting, security/privacy, architecture, development, testing, release and limitations.
- Community files: contributing guide, code of conduct, security policy, issue and pull request templates.
- CI coverage for backend and UI typecheck/build, full tests, package dry-run and production dependency audit.
- Manual Windows desktop build workflow for the Tauri bundle.

### Changed

- Desktop UI serves a new design system with light and dark token sets, responsive layouts and accessible focus states.
- Session actions distinguish stopping supervision from terminal cancellation.
- Archive is available only where it is safe: history rows without a live process or active recovery plan.
- Settings reject values through the daemon's Zod schema and report when a restart is required.
- Log viewer is opt-in and bounded; daemon-side status updates remain SSE-driven, with a 5-second reconciliation fetch for sessions supervised outside the daemon.
- The desktop webview now runs under a restrictive Content-Security-Policy served by the daemon and mirrored in `tauri.conf.json`; Tauri IPC capabilities are explicitly empty and navigation is confined to loopback.

### Fixed

- Control-plane client `body` typing no longer collides with `RequestInit`.
- Provider argument display/parse round-trips quoted values.
- Settings nested `defaults` merge preserves unrelated fields.
- `limitless providers` probes and prints the actually installed CLI version instead of presenting the verified baseline as installed.
- Gemini sessions now receive a launch UUID (`--session-id`), so the exact provider conversation id is captured instead of staying empty.
- A wake that hits a held SQLite write lock no longer becomes an unhandled rejection that terminates the supervisor; the plan survives and the heartbeat watchdog retries.
- The desktop UI reconciles native-terminal session changes every 5 seconds, so quota parks and cancellations appear without a manual reload.
- The Providers page shows a checking state instead of a false "0 installed / 0 adapters" while the four CLI probes are still running.

### Verified

- Focused UI, control-plane, argv and static-shell tests pass.
- Backend and UI typechecks pass.

### Known limitations

See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md). In particular: natural live-provider quota recovery is not universally proven; Claude live post-quota completion and Cursor/Copilot runtime behaviour remain unverified here; the Windows installer is unsigned.

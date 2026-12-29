import { Command } from "commander";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { loadConfig, saveConfig, configTemplate, resolveHome, effectiveAutoResume, type AppConfig } from "../config/config.ts";
import { loadOrCreateStore } from "./bootstrap.ts";
import { SessionManager } from "../supervisor/manager.ts";
import { RealClock } from "../core/clock.ts";
import { StructuredLogger } from "../logging/logger.ts";
import { getAdapter, listAdapters, listTier2 } from "../providers/registry.ts";
import { splitExplicitCodexResume } from "../providers/codex.ts";
import { splitExplicitFreebuffContinue } from "../providers/freebuff.ts";
import { CAPABILITY_KEYS, CAPABILITY_LABELS, capabilityMatrixFor } from "../providers/capabilities.ts";
import { runDashboard, type DashboardAction } from "../dashboard/dashboard.ts";
import { SessionSupervisor } from "../supervisor/sessionSupervisor.ts";
import { attachInteractiveAsync, type AttachResult } from "../supervisor/terminal.ts";
import { precreateSessionRef } from "../supervisor/identity.ts";
import { isTerminal } from "../core/stateMachine.ts";
import type { SessionRecord } from "../core/types.ts";
import { daemonStatus, startDaemon, stopDaemon, runDaemonInternal } from "../daemon/daemon.ts";
import { installLoginAutostart, uninstallLoginAutostart } from "../daemon/autostart.ts";
import { guardianStatus, startGuardian, stopGuardian, runGuardian } from "../daemon/guardian.ts";
import { readLastExit } from "../daemon/lifecycleState.ts";
import { killTreePid } from "../supervisor/treeKill.ts";
import { isPidAlive, MAX_BUDGET_EXTENSION_MS, type Store } from "../persist/store.ts";
import { assessUnattendedBudget, DEFAULT_UNATTENDED_MAX_MS, effectiveUnattendedCapMs } from "../core/unattended.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { confirmWithEof, createPrompter } from "./prompt.ts";
import type { ProviderId } from "../detect/rules.ts";
import { startResetTicker, statusBlock, watchRow } from "./resetDisplay.ts";
import { runLaunchWizard, type WizardProvider } from "./wizard.ts";
import { reconcileAll } from "../recovery/reconcile.ts";
import { splitOwnershipDiagnostics } from "./ownershipDiagnostics.ts";
import { buildSupportBundle } from "../ui/diagnostics.ts";
import { deriveSessionStatus } from "../ui/sessionStatus.ts";
import { VERSION } from "../core/version.ts";
import { collectProjectContext } from "../prompt/projectContext.ts";
import { DRAFT_KIND_LABEL, enhancePrompt } from "../prompt/enhance.ts";
import { readTranscriptFacts } from "../prompt/transcript.ts";

const PROVIDER_IDS = ["codex", "claude", "gemini", "opencode", "cursor", "copilot", "freebuff"] as const;

function makeLogger(cfg: AppConfig, quiet = false): StructuredLogger {
  return new StructuredLogger({
    level: cfg.logging.level,
    file: resolveHome(cfg.logging.fileDir) + "/limitless.log",
    // While an interactive provider TUI owns the terminal, console logging
    // would overwrite its screen. Logs still go to the log file.
    quiet,
  });
}

/** Await the interactive child's exit through the AttachResult surface. */
function awaitAttachExit(attach: AttachResult): Promise<{ code: number | null; signal: string | null }> {
  return new Promise(resolve => attach.onExit(resolve));
}

interface RunOpts extends Record<string, unknown> {
  workspace?: string;
  prompt?: string;
  headless?: boolean;
  detach?: boolean;
  budgetMs?: number;
  detachedInternal?: boolean;
  /** Explicit per-invocation choice from the wizard; overrides the saved config either way. */
  autoResume?: boolean;
  /** Explicit per-invocation choice from the wizard; overrides the saved config either way. */
  reopenTui?: boolean;
  /** Explicit opt-in: verified idle quota handoff for an already-open TUI. */
  handoffOpenTui?: boolean;
}

/**
 * Provider flags that BYPASS approvals and sandboxing. They are ALWAYS exact
 * user-supplied tokens — Limitless never inserts them automatically — but the
 * launch must say what the effective permission mode is (release Part 5.4).
 */
const BYPASS_FLAGS = new Set([
  "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions",
  // Provider-specific equivalents: OpenCode auto-approval, Cursor force, Copilot allow-all.
  "--auto", "--force", "--allow-all",
]);
function warnOnShortUnattendedBudget(config: AppConfig, budgetMs?: number): void {
  if (!config.autoResume) return;
  const capMs = budgetMs ?? effectiveUnattendedCapMs(config);
  if (capMs >= DEFAULT_UNATTENDED_MAX_MS) return;
  const source = budgetMs !== undefined ? "This run's --budget-ms" : "The configured local supervision cap";
  if (capMs <= 0) {
    console.error("⚠ The local supervision cap is DISABLED (0). Provider quotas, approvals and retry/window limits still apply, but there is no local runtime ceiling. Set a positive cap unless you mean it.");
    return;
  }
  console.error(
    `⚠ ${source} is ${(capMs / 3_600_000).toFixed(1)}h, below the ${DEFAULT_UNATTENDED_MAX_MS / 3_600_000}h standard. ` +
    "A multi-day provider quota window can outlive it. Limitless will warn at the quota wait and will NOT extend it without your authorization; " +
    "use `--cover-reset` or the long-running cap in Settings for a longer policy.",
  );
}

/**
 * Report a CLI version that differs from the adapter's verified baseline.
 * A newer CLI can add, rename or drop flags, so the installed version is shown
 * beside the baseline instead of being silently presented as verified.
 */
function versionDriftNote(installed: string, verified: string): string | undefined {
  const parse = (v: string) => /(\d+)(?:\.(\d+))?/.exec(v);
  const a = parse(installed);
  const b = parse(verified);
  if (!a || !b) return undefined;
  if (a[1] === b[1] && a[2] === b[2]) return undefined;
  return `installed ${installed} differs from the verified baseline ${verified}; automatic recovery was not proven on this version`;
}

/** `providers --json`: the same probe, one bounded machine-readable row per adapter. */
async function providersJson(cfg: AppConfig): Promise<{ providers: Array<Record<string, unknown>>; tier2: Array<Record<string, unknown>> }> {
  const providers: Array<Record<string, unknown>> = [];
  for (const a of listAdapters()) {
    const m = capabilityMatrixFor(a.id);
    const p = await a.probe(cfg.providers[a.id]?.bin);
    providers.push({
      provider: a.id,
      displayName: a.displayName,
      installed: p.available,
      version: p.version,
      binPath: p.binPath,
      detail: p.detail,
      verifiedAgainst: a.verifiedAgainstVersion,
      capabilities: m?.capabilities ?? a.capabilities,
      limitations: m?.limitations ?? [],
    });
  }
  const tier2 = listTier2().map(t => ({ provider: t.id, displayName: t.displayName, status: t.status, reason: t.reason }));
  return { providers, tier2 };
}

function warnOnBypassFlags(adapterArgs: string[]): void {
  if (adapterArgs.some(a => BYPASS_FLAGS.has(a.replace(/=.*$/, "")))) {
    console.error(
      "⚠ Effective permission mode: approvals and sandboxing are BYPASSED (an explicitly supplied provider bypass flag was detected). " +
      "Use only in an isolated environment.");
  }
}

/** Shared body of `limitless run` and the `codex|claude|gemini` shortcuts. */
async function runAction(provider: ProviderId, cmdOpts: RunOpts, agentArgs: string[], program: Command): Promise<void> {
  // --config/--state-file are program-level options (hoisted to the front of
  // argv by main()); command-level instances are also accepted.
  const configPath = (cmdOpts as { config?: string }).config ?? (program.opts().config as string | undefined);
  const load = loadConfig(configPath);
  const config: AppConfig = { ...load.config };
  // The internal detached re-exec flag must never grant the
  // power to auto-resume. Only the user's saved setting (persisted in the
  // config file the detached child re-loads) or an explicit `--auto-resume`
  // override decides.
  config.autoResume = cmdOpts.autoResume === false
    ? false
    : effectiveAutoResume(
        load.config.autoResume,
        cmdOpts.autoResume === true || program.opts().autoResume === true,
        cmdOpts.detachedInternal === true,
      );
  // Opt-in (per invocation): re-open the provider's interactive TUI when an
  // automatic resume fires. Never implied by the internal detached re-exec.
  // An explicit wizard answer overrides the saved setting in both directions.
  if (typeof cmdOpts.reopenTui === "boolean") {
    config.resume = { ...config.resume, reopenTui: cmdOpts.reopenTui };
  } else if (program.opts().reopenTui === true) {
    config.resume = { ...config.resume, reopenTui: true };
  }
  if (cmdOpts.handoffOpenTui === true || program.opts().handoffOpenTui === true) {
    config.resume = { ...config.resume, handoffOpenTui: true, reopenTui: true };
  }
  const workspace = String(cmdOpts.workspace ?? process.cwd());
  const prompt = cmdOpts.prompt as string | undefined;
  const interactive = !cmdOpts.headless;
  // A provider without a non-interactive mode (Freebuff) cannot be run
  // headless or detached; fail before any child or daemon is started.
  if (cmdOpts.headless || cmdOpts.detach) {
    const nonInteractiveAdapter = getAdapter(provider);
    if (!nonInteractiveAdapter.capabilities.nonInteractive) {
      console.error(`${nonInteractiveAdapter.displayName} has no non-interactive mode: launch its terminal without --headless/--detach (example: limitless ${provider}).`);
      process.exitCode = 1;
      return;
    }
  }
  const spec = {
    provider, workspace, prompt,
    interactive,
    adapterArgs: agentArgs ?? [],
    budgetMs: ((cmdOpts.budgetMs as number) || undefined),
  };
  warnOnBypassFlags(spec.adapterArgs);
  if (!cmdOpts.detachedInternal) warnOnShortUnattendedBudget(config, spec.budgetMs);

  if (cmdOpts.detach && !cmdOpts.detachedInternal) {
    // Detached input validation: the detached supervisor runs
    // HEADLESS with stdin disconnected — without a prompt (or an attached
    // conversation ref) the agent would be launched with no assignment.
    // Fail loudly HERE (before a detached daemon is spawned) with a useful
    // message instead of a silent do-nothing background agent.
    if (!prompt) {
      console.error('Detached launch requires a task: pass a prompt, e.g. `limitless codex --detach -p "build the tool"`');
      console.error("(A detached child never sees your terminal, so it cannot ask later.)");
      process.exitCode = 1;
      return;
    }
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
    const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config), { configPath });
    const { pid, logFile } = mgr.detachRun(spec, { configPath, stateFile: program.opts().stateFile });
    store.close();
    console.error(`Detached: supervisor pid ${pid}, logs: ${logFile}`);
    console.error("Inspect: limitless sessions");
    return;
  }

  const log = makeLogger(config, interactive);
  const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
  const mgr = new SessionManager(config, store, new RealClock(), log, { configPath });

  if (interactive) {
    const adapter = getAdapter(provider);
    const probe = await adapter.probe(config.providers[provider]?.bin);
    if (!probe.available) {
      console.error(`${adapter.displayName} is not installed or not runnable: ${probe.detail ?? "(not found on PATH)"}.`);
      console.error("Install the provider CLI first, or set providers.<id>.bin in the config to its exact executable path.");
      process.exitCode = 1;
      store.close();
      return;
    }
    // Native terminal compatibility (release Part 1.5): a full-screen TUI is
    // NEVER silently started through an incompatible pipe. If there is no
    // real terminal attached, say so and offer the supported headless path.
    if (!process.stdout.isTTY) {
      console.error("No interactive terminal is attached (stdout is not a TTY), so the full-screen TUI cannot be shown without degraded rendering.");
      console.error("Use the supported headless workflow instead: limitless run --provider " + provider + " --headless -p '<task>'");
      process.exitCode = 1;
      store.close();
      return;
    }
    // The child owns this terminal live: supervisor heartbeat/quota
    // notifications must not be injected into its full-screen interface —
    // they flow to the structured logs and the desktop UI instead.
    if (config.notifications.terminal) {
      config.notifications = { ...config.notifications, terminal: false };
      console.error("(supervisor event notifications go to the log/UI while a live TUI runs here; see: limitless logs <id>)");
    }
    // `limitless codex -- --yolo resume <id>` supervises an EXISTING Codex
    // conversation. Precreating a new thread here would append a second
    // `resume <new-id>` after the user's args. Carry the explicit id as this
    // session's identity and persist only the provider flags instead.
    let launchArgs = agentArgs ?? [];
    let explicitRef: string | undefined;
    if (provider === "codex") {
      const parsed = splitExplicitCodexResume(launchArgs);
      if (parsed.receivedResume && !parsed.sessionRef) {
        console.error("A bare `codex resume` picker cannot be supervised because the exact conversation is not known yet. Pass the conversation id: limitless codex --yolo --no-daemon resume <thread-id>");
        process.exitCode = 1;
        store.close();
        return;
      }
      explicitRef = parsed.sessionRef;
      launchArgs = parsed.adapterArgs;
    }
    if (provider === "freebuff") {
      const parsed = splitExplicitFreebuffContinue(launchArgs);
      if (parsed.receivedContinue && !parsed.sessionRef) {
        console.error("A bare `freebuff --continue` picker cannot be supervised because the exact chat is not known yet. Pass the chat id: limitless freebuff --continue <chat-id>");
        process.exitCode = 1;
        store.close();
        return;
      }
      if (parsed.sessionRef && !(adapter as { hasChat?(ws: string, id: string): boolean }).hasChat?.(workspace, parsed.sessionRef)) {
        console.error(`Freebuff chat ${parsed.sessionRef} was not found in this workspace's saved chats. Refusing to launch: \`--continue\` would silently reopen a different (most recent) chat.`);
        process.exitCode = 1;
        store.close();
        return;
      }
      explicitRef = parsed.sessionRef;
      launchArgs = parsed.adapterArgs;
    }
    if (explicitRef) {
      const prior = store.findSessions({ includeArchived: true })
        .filter(s => s.sessionRef === explicitRef && !isTerminal(s.state));
      for (const old of prior) {
        if (old.detachPid && isPidAlive(old.detachPid)) {
          console.error(`Conversation ${explicitRef} is already in use by session ${old.id.slice(0, 8)} (${old.state}, pid ${old.detachPid}). Close that window first, or cancel that session.`);
          process.exitCode = 1;
          store.close();
          return;
        }
        store.updateSession(old.id, {
          state: "CANCELLED",
          stateReason: "superseded by a new supervised launch of the same conversation",
          nextWakeAtMs: undefined,
          wakeReason: undefined,
          manualWake: false,
        });
        store.audit("session-superseded", `session=${old.id} by new explicit resume of ${explicitRef}; no live child process`);
      }
    }
    const session = store.createSession({
      provider,
      providerVersion: probe.version,
      displayName: adapter.displayName,
      workspace,
      taskRef: prompt?.slice(0, 80),
      logPath: undefined,
    });
    // Argument fidelity (release Part 5.3): explicitly supplied provider args
    // must survive resumption of THIS session too — persist them at launch.
    if (launchArgs.length > 0) {
      store.updateSession(session.id, { adapterArgs: [...launchArgs] });
    }
    console.error(`Launching ${adapter.displayName}${probe.version ? ` (${probe.version})` : ""} — supervising session ${session.id.slice(0, 8)}`);
    if (config.autoResume) {
      const word = config.resume.continuationMessage.trim() || "Continue";
      if (config.resume.allowPtyInjection) {
        console.error(`Interactive TUI note: if this TUI reports a quota while it stays open, no second agent is started. After the reset and delay, LIMITLESS types ${JSON.stringify(word)} into this same window and presses Enter.`);
      } else {
        console.error("Interactive TUI note: if this TUI reports a quota while it stays open, no second agent will be started. Close the TUI when safe and the saved exact-session plan resumes automatically; for fully unattended recovery, use --headless.");
      }
    } else {
      // Loud on purpose. A real user watched a wake fire and then read
      // "auto-resume not enabled" in the log; the warning was one quiet line.
      console.error([
        "",
        "  ================================================================",
        "   AUTOMATIC RESUME IS OFF. Nothing continues by itself:",
        "   not at a quota reset, and not when this session ends.",
        "",
        "   Fix it:  limitless codex --auto-resume   (or the same flag for",
        "            any provider), or turn on Settings -> Automatic recovery",
        "            in the dashboard.",
        "  ================================================================",
        "",
      ].join("\n"));
    }
    if (config.ui.controlPlane.enabled) {
      console.error("Watch this session: run `limitless ui` in a second terminal. It opens the dashboard in your browser.");
    }
    if (provider === "freebuff") {
      // Freebuff accepts no launch prompt argument. Say so instead of dropping it.
      if (prompt) console.error("Freebuff has no launch prompt argument: type the task in the Freebuff window. The -p text is kept only as this session's task reference.");
      if (config.autoResume && config.resume.allowPtyInjection) {
        console.error("Freebuff note: when the free session ends and its window stays open, LIMITLESS types the continuation there to start the next session. The window must stay open.");
      } else {
        console.error("Freebuff note: it has no headless resume. When the free session ends, keep the window open and send a message, or enable 'Type the continuation into the open window' (resume.allowPtyInjection) for automatic continuation.");
      }
    }
    if (provider === "claude") {
      // First-run onboarding stays interactive and human-controlled: LIMITLESS
      // never accepts a workspace-trust or login prompt on the user's behalf.
      console.error("Claude Code note: if this is the first run in this folder, approve Claude's folder-trust prompt here; if it asks you to sign in, complete /login here. Supervision and exact session-id capture continue after you approve. LIMITLESS never bypasses these prompts.");
    }
    // Live title/clock from the very first moment (the TUI takes a while to
    // paint). Starts attached: while a child owns the terminal only the window
    // title is touched, never the screen.
    const ticker = startResetTicker(() => {
      try { return store.getSession(session.id); } catch { return undefined; }
    });
    let sessionRef: string | undefined;
    if (explicitRef) {
      sessionRef = explicitRef;
      store.updateSession(session.id, { sessionRef: explicitRef });
      console.error(`Resuming existing ${adapter.displayName} conversation ${explicitRef} under supervision`);
    } else {
      sessionRef = await precreateSessionRef({
        adapter,
        store,
        sessionId: session.id,
        workspace,
        adapterArgs: launchArgs,
        binOverride: config.providers[provider]?.bin,
        log,
      });
    }
    const specFull = adapter.launch({
      workspace, prompt, mode: "interactive",
      adapterArgs: launchArgs, binOverride: config.providers[provider]?.bin,
      sessionRef,
    });
    store.updateSession(session.id, { masterArgv: specFull.argv.join(" ") });
    process.stderr.write(`(command: ${specFull.argv.join(" ")} in ${workspace})\n\n`);
    const attach = await attachInteractiveAsync(specFull, log, session.logPath);
    // ONE child process serves both the user's terminal and the supervisor.
    // The same callback lets an automatic resume RE-OPEN the agent TUI on this
    // terminal instead of spawning a hidden headless child (--reopen-tui).
    const ctx = mgr.ctxFor(provider, true);
    ctx.reattachInteractive = async (s) => {
      // Runs when the previous generation is already gone and no child owns
      // the terminal: clear the parked countdown, print the hand-off once,
      // THEN spawn. Nothing may write to stderr after the new TUI is up.
      ticker.setAttached(true);
      console.error("(supervisor re-opened the agent TUI to continue the same conversation)");
      try {
        return await attachInteractiveAsync(s, log, store.getSession(session.id)?.logPath ?? session.logPath);
      } catch (e) {
        ticker.setAttached(false);
        throw e;
      }
    };
    const sup = new SessionSupervisor(ctx, session);
    sup.session = store.getSession(session.id)!;
    sup.session.workspace = workspace;
    await sup.startWithAttach(attach);

    // Terminal generations: the user's TUI, then each auto-resumed TUI. The
    // supervisor stays the sole owner between generations (quota wait/retry);
    // this loop only parks until it either hands us a new attach or ends.
    // The ticker only touches the console title while the TUI is attached and
    // draws a live countdown line on stderr while parked, so the agent's
    // full-screen interface is never written over.
    let current: AttachResult = attach;
    let attachActive = true;
    let exiting = false;
    const shutdown = async (code: number): Promise<void> => {
      if (exiting) return;
      exiting = true;
      ticker.stop();
      try { await sup.stop(); } finally { mgr.dispose(); store.close(); }
      process.exit(code);
    };
    // While a TUI is attached its terminal layer forwards SIGINT/SIGTERM to the
    // child (Ctrl+C interrupts the agent, never the supervisor). A signal while
    // parked BETWEEN generations must stop supervision.
    const onSignal = (): void => { if (!attachActive) void shutdown(0); };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGBREAK", onSignal);
    let exit = await awaitAttachExit(current);
    for (;;) {
      current.cleanup();
      attachActive = false;
      ticker.setAttached(false);
      if (exiting) return;
      const next = await sup.waitForInteractiveAttach();
      if (!next) break;
      // The reattach callback (which spawned this TUI) already switched the
      // ticker back to title-only mode.
      current = next;
      attachActive = true;
      exit = await awaitAttachExit(current);
    }
    console.error(`\nagent exited (code ${exit.code}${exit.signal ? `, signal ${exit.signal}` : ""}); state persisted in ${store.file}`);
    console.error("Resume later with: limitless sessions && limitless resume <id>");
    await shutdown(0);
    return;
  }

  // Headless run: supervisor manages the child and its wake timers.
  // The signal handlers are installed BEFORE the child is launched. Otherwise a
  // Ctrl+C or SIGTERM that lands between "the child runs" and the handler
  // registration hits Node's default action: the process dies without the
  // graceful stop, and the caller sees a signal exit instead of code 0.
  let headSid: string | undefined;
  let ticker: ReturnType<typeof startResetTicker> | undefined;
  let exiting = false;
  const shutdown = (reason: string, code = 0): void => {
    if (exiting) return;
    exiting = true;
    ticker?.stop();
    void (async () => {
      console.error(reason);
      const sup = headSid ? mgr.supervisor(headSid) : undefined;
      try { if (sup) await sup.stop(); } catch { /* best-effort; state is persisted */ }
      try { mgr.dispose(); } catch { /* best-effort */ }
      try { store.close(); } catch { /* best-effort */ }
      process.exit(code);
    })();
  };
  const onSignal = (): void => shutdown("\nheadless supervision stopped (state is persisted; sessions recover on restart).");
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGBREAK", onSignal);

  const headRec = await mgr.run(spec);
  console.error("Headless supervision running. Ctrl+C to stop (state is persisted; sessions recover on restart).");
  console.error("Tip: run `limitless daemon start` so supervision survives this terminal closing.");

  // Proper lifecycle management (was: `await new Promise(() => {}`, a never-
  // settled top-level await that made Node exit with code 13 "Detected
  // unsettled top-level await" after normal completion). Exit semantics:
  //   • session reaches a terminal state  → release resources, exit 0;
  //   • WAITING_FOR_RESET (quota wait)    → stay alive, monitor, respond;
  //   • Ctrl+C / SIGTERM / SIGBREAK       → stop supervision gracefully,
  //                                         persist state, exit 0.
  const sid = headRec.id;
  headSid = sid;
  ticker = startResetTicker(() => {
    try { return store.getSession(sid); } catch { return undefined; }
  });
  const watch = setInterval(() => {
    let rec: SessionRecord | undefined;
    try { rec = store.getSession(sid); } catch { rec = undefined; }
    if (!rec) { shutdown(`session ${sid.slice(0, 8)} record disappeared; exiting supervision.`); return; }
    if (isTerminal(rec.state)) {
      shutdown(`\nsession ${sid.slice(0, 8)} finished in state ${rec.state}; supervision complete.`);
    }
  }, 500);
}

/**
 * One-command launcher: bare `limitless` (or `limitless start`) asks a few
 * questions and then rides the exact same verified run path as `limitless run`.
 * Non-interactive invocations never hang on prompts — they get guidance.
 */
async function wizardAction(program: Command): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("The guided launcher needs an interactive terminal.");
    console.error("Use `limitless run --provider <codex|claude|gemini> -w <dir> [-p '<task>']` instead.");
    console.error("Headless: add --headless. All commands: limitless --help");
    return;
  }
  const { config } = loadConfig(program.opts().config);
  const providers: WizardProvider[] = [];
  for (const adapter of listAdapters()) {
    const probe = await adapter.probe(config.providers[adapter.id]?.bin);
    providers.push({
      id: adapter.id,
      displayName: adapter.displayName,
      available: probe.available,
      version: probe.version,
    });
  }
  console.log("\nLIMITLESS RESUME — guided launch");
  const answers = await runLaunchWizard(providers, {
    provider: "codex",
    workspace: process.cwd(),
    autoResume: program.opts().autoResume === true ? true : undefined,
    reopenTui: program.opts().reopenTui === true ? true : undefined,
  });
  if (!answers) {
    console.error("cancelled — nothing launched.");
    return;
  }
  console.error(
    `Launching ${answers.provider} in ${answers.workspace} (auto-resume ${answers.autoResume ? "on" : "off"})…\n`,
  );
  await runAction(
    answers.provider,
    {
      workspace: answers.workspace,
      prompt: answers.prompt,
      autoResume: answers.autoResume,
      reopenTui: answers.reopenTui,
    },
    answers.agentArgs,
    program,
  );
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("limitless")
    .description("Automatically resumes AI coding agents after their usage/rate limits reset — legitimately, safely, locally.")
    .version(VERSION)
    .option("--state-file <path>", "SQLite state database path (overrides config)")
    .option("--config <path>", "config file to load")
    .option("--auto-resume", "enable automatic resumption for this invocation (explicit opt-in)")
    .option("--reopen-tui", "re-open the agent's interactive TUI when an automatic resume fires (opt-in)")
    .option("--handoff-open-tui", "EXPLICIT OPT-IN: after a verified idle quota block, terminate that TUI and reopen the exact conversation (never during output)");
  // Let `limitless codex --yolo --no-daemon resume <id>` forward every token
  // after the provider name verbatim to that provider CLI.
  program.enablePositionalOptions();
  // A misspelled command must be reported as an unknown command, not as an
  // excess argument to the guided-launch action. Excess arguments are allowed
  // ONLY here so the default action can name the unknown token; every
  // subcommand keeps commander's strict argument check.
  program.allowExcessArguments(true);

  /* ---------------- guided launch (bare `limitless`) ---------------- */
  program
    .action(async (_opts: Record<string, unknown>, command: Command) => {
      const unknown = command.args[0];
      if (unknown !== undefined) {
        console.error(`error: unknown command '${unknown}'`);
        console.error("Run 'limitless --help' to list the commands, or 'limitless setup' to get started.");
        process.exitCode = 1;
        return;
      }
      await wizardAction(program);
    });

  program
    .command("start")
    .description("guided launch: pick a provider, workspace and resume options")
    .action(async () => { await wizardAction(program); });

  /* ---------------- run ---------------- */
  program
    .command("run")
    .description("launch a coding agent under supervision: limitless run --provider codex")
    .option("--provider <id>", "codex | claude | gemini (may also be given after `--`, e.g. `limitless run -- codex --yolo`)")
    .option("-w, --workspace <dir>", "working directory (default: cwd)")
    .option("-p, --prompt <text>", "initial task instructions for the agent")
    .option("--headless", "non-interactive execution (default: interactive TUI)")
    .option("--detach", "keep supervising in the background after this terminal closes")
    .option("--budget-ms <n>", "unattended runtime budget in ms", Number)
    .option("--detached-internal", "internal flag used by detach re-exec", false)
    .argument("[agentargs...]", "provider CLI arguments after `--` (verbatim, e.g. `limitless run --provider codex -- --yolo`)")
    .action(async (agentArgs: string[], cmdOpts: Record<string, unknown>) => {
      // `--` separator notation (release Part 5.1): `limitless run -- codex --yolo`
      // names the provider as the first post-`--` token when --provider is absent.
      let provider = String(cmdOpts.provider ?? "") as ProviderId;
      let forwarded = agentArgs;
      if (!provider) {
        if (agentArgs.length > 0 && (PROVIDER_IDS as readonly string[]).includes(agentArgs[0])) {
          provider = agentArgs[0] as ProviderId;
          forwarded = agentArgs.slice(1);
        } else {
          console.error(`Missing provider. Use \`limitless run --provider <${PROVIDER_IDS.join("|")}>\` or the \`--\` form: \`limitless run -- codex --yolo\``);
          process.exitCode = 1;
          return;
        }
      }
      if (!(PROVIDER_IDS as readonly string[]).includes(provider)) {
        console.error(`Unknown provider "${provider}". Supported: ${PROVIDER_IDS.join(", ")} (example: limitless run --provider codex)`);
        process.exitCode = 1;
        return;
      }
      await runAction(provider, cmdOpts as RunOpts, forwarded, program);
    });

  /* ---------------- provider shortcuts ---------------- */
  for (const id of PROVIDER_IDS) {
    program
      .command(id)
      .description(`launch ${id} under supervision; everything after \`${id}\` goes to ${id} verbatim`)
      .option("-w, --workspace <dir>", "working directory (default: cwd)")
      .option("-p, --prompt <text>", "initial task instructions for the agent")
      .option("--headless", "non-interactive execution")
      .option("--detach", "keep supervising in the background")
      .option("--budget-ms <n>", "unattended runtime budget in ms", Number)
      .argument("[agentargs...]", `provider CLI arguments, verbatim (example: limitless ${id} --yolo --no-daemon resume <id>)`)
      .allowUnknownOption(true)
      .allowExcessArguments(true)
      .passThroughOptions()
      .action(async (agentArgs: string[], cmdOpts: Record<string, unknown>) => {
        await runAction(id, cmdOpts as RunOpts, agentArgs, program);
      });
  }

  /* ---------------- control commands ---------------- */
  program.command("sessions")
    .description("list persisted sessions")
    .option("--json", "machine-readable output")
    .action((cmdOpts: { json?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
      try {
        const rows = store.findSessions();
        if (cmdOpts.json) { console.log(JSON.stringify({ sessions: rows.map(sessionJson) }, null, 2)); return; }
        if (rows.length === 0) { console.log("no sessions"); return; }
        for (const s of rows) {
          console.log(`${s.id.slice(0, 8)}  ${s.provider.padEnd(7)} ${s.state.padEnd(20)} ${s.sessionRef ? `ref=${s.sessionRef.slice(0, 12)} ` : ""}${s.workspace}`);
        }
      } finally {
        store.close();
      }
    });

  program
    .command("reconcile")
    .description("read-only reconciliation report for historical/parked sessions (never restarts work without explicit authorization)")
    .option("--json", "machine-readable output")
    .action((cmdOpts: { json?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
      try {
        const items = reconcileAll(store);
        if (cmdOpts.json) {
          console.log(JSON.stringify({ generatedAtMs: Date.now(), items }, null, 2));
          return;
        }
        const counts = new Map<string, number>();
        for (const item of items) counts.set(item.verdict, (counts.get(item.verdict) ?? 0) + 1);
        console.log(`Reconciliation report (${items.length} session(s), READ-ONLY)`);
        for (const [verdict, count] of [...counts.entries()].sort()) console.log(`  ${verdict.padEnd(24)} ${count}`);
        console.log("");
        for (const item of items) {
          const pid = item.livePid ? ` pid=${item.livePid}` : "";
          const ref = item.sessionRef ? ` ref=${item.sessionRef.slice(0, 12)}` : "";
          console.log(`${item.id.slice(0, 8)}  ${item.provider.padEnd(7)} ${item.state.padEnd(20)} ${item.verdict.padEnd(24)}${pid}${ref}`);
          console.log(`  ${item.reason}`);
          if (item.suggestedAction) console.log(`  → ${item.suggestedAction}`);
        }
        console.log("\nNothing was restarted, killed, archived, or deleted. Re-arming always requires your explicit `limitless resume <id>`.");
      } finally {
        store.close();
      }
    });

  program
    .command("status [id]")
    .description("show status of one or all sessions (--watch: live reset countdown)")
    .option("--watch", "refresh every second until Ctrl+C (requires an interactive terminal)")
    .option("--json", "machine-readable output (one-shot; not with --watch)")
    .action((id: string | undefined, cmdOpts: { watch?: boolean; json?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
      const collect = (): SessionRecord[] =>
        id ? store.findSessions().filter(s => s.id.startsWith(id)) : store.findSessions();
      if (cmdOpts.json) {
        try {
          const rows = collect();
          if (cmdOpts.watch) console.error("--json prints one snapshot; --watch was ignored.");
          console.log(JSON.stringify({ sessions: rows.map(sessionJson) }, null, 2));
        } finally {
          store.close();
        }
        return;
      }
      const rows = collect();
      if (rows.length === 0) {
        console.log("no matching sessions");
        store.close();
        return;
      }
      if (!cmdOpts.watch) {
        const now = Date.now();
        for (const s of rows) console.log(statusBlock(s, now, config.unattendedRecoveryWindowMs));
        store.close();
        return;
      }
      if (!process.stdout.isTTY) {
        console.error("--watch requires an interactive terminal (stdout is not a TTY).");
        process.exitCode = 1;
        store.close();
        return;
      }

      // Draw inside the terminal's alternate screen buffer: the periodic clear
      // never wipes the user's scrollback, and leaving the watch restores the
      // terminal exactly as it was (the same model as less/vim/htop).
      const ENTER_ALT = "\x1b[?1049h\x1b[?25l";
      const LEAVE_ALT = "\x1b[?25h\x1b[?1049l";
      let leftAlt = false;
      const leaveAlt = (): void => {
        if (leftAlt) return;
        leftAlt = true;
        try { process.stdout.write(LEAVE_ALT); } catch { /* terminal gone */ }
      };
      let stopping = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const draw = (): void => {
        if (stopping) return;
        const now = Date.now();
        let fresh: SessionRecord[] = [];
        try { fresh = collect(); } catch { fresh = []; }
        const body = fresh.length === 0
          ? "no matching sessions"
          : fresh.length === 1
            ? statusBlock(fresh[0], now, config.unattendedRecoveryWindowMs)
            : fresh.map(s => watchRow(s, now)).join("\n");
        const stamp = new Date(now).toLocaleTimeString();
        process.stdout.write(`\x1b[2J\x1b[H${body}\n\nwatching — 1s refresh · Ctrl+C to stop · ${stamp}\n`);
      };
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        if (timer) clearInterval(timer);
        leaveAlt();
        try { store.close(); } catch { /* already closed */ }
        process.exit(0);
      };
      process.on("exit", leaveAlt);
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      process.on("SIGBREAK", stop);
      process.stdout.write(ENTER_ALT);
      draw();
      timer = setInterval(draw, 1_000);
    });

  program
    .command("budget <id>")
    .description("show or explicitly extend one session's LOCAL unattended cap (never changes the provider reset/wake time or resumes work)")
    .option("--extend-hours <n>", "explicit extension in hours (1 minute to 720 hours per request)", Number)
    .option("--cover-reset", "compute the extension needed to cover the provider-safe wake + local recovery window")
    .option("--yes", "authorize the exact displayed extension without an interactive prompt (required without a TTY)")
    .action(async (id: string, cmdOpts: { extendHours?: number; coverReset?: boolean; yes?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      // Writable: an explicitly authorized extension is a real control write.
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
      try {
        const sid = findSessionId(store, id);
        const rec = store.getSession(sid);
        if (!rec) { console.error(`session not found: ${id}`); process.exitCode = 1; return; }
        if (cmdOpts.coverReset && cmdOpts.extendHours !== undefined) {
          console.error("NOT extended: use either --cover-reset or --extend-hours, not both.");
          process.exitCode = 1;
          return;
        }
        const show = (at?: number): string => at === undefined ? "none" : `${new Date(at).toLocaleString()} (${new Date(at).toISOString()})`;
        const budget = assessUnattendedBudget({
          nowMs: Date.now(),
          budgetExpiresAtMs: rec.budgetExpiresAtMs,
          resetAtMs: rec.resetAtMs,
          wakeAtMs: rec.nextWakeAtMs,
          recoveryWindowMs: config.unattendedRecoveryWindowMs,
        });
        console.log(`Session ${rec.id} (${rec.provider})`);
        console.log(`State: ${rec.state}${rec.stateReason ? ` — ${rec.stateReason}` : ""}`);
        console.log(`Provider conversation: ${rec.sessionRef ?? "(not captured)"}`);
        console.log(`Provider quota reset (unchanged): ${show(rec.resetAtMs)}`);
        console.log(`Provider-safe wake (unchanged): ${show(rec.nextWakeAtMs)}`);
        console.log(`LOCAL supervision budget: ${show(rec.budgetExpiresAtMs)}`);
        console.log(`Local recovery window: ${config.unattendedRecoveryWindowMs / 60_000} minute(s) after the wake${budget.requiredBudgetDeadlineMs !== undefined ? ` (coverage target ${show(budget.requiredBudgetDeadlineMs)})` : ""}.`);
        console.log(`Budget coverage: ${budget.coverage}${budget.shortfallMs > 0 ? ` — ${Math.ceil(budget.shortfallMs / 60_000)} minute(s) short` : ""}.`);
        console.log("  The provider quota reset and the local supervision budget are separate deadlines. No historical budget is changed without your confirmation.");
        if (cmdOpts.extendHours === undefined && !cmdOpts.coverReset) {
          console.log(`\nTo cover the reset and recovery window: limitless budget ${rec.id.slice(0, 8)} --cover-reset`);
          console.log(`To choose a custom extension: limitless budget ${rec.id.slice(0, 8)} --extend-hours 24`);
          return;
        }
        if (rec.budgetExpiresAtMs === undefined) {
          console.error("NOT extended: this session has no unattended budget to extend.");
          process.exitCode = 1;
          return;
        }
        let extendMs: number;
        if (cmdOpts.coverReset) {
          if (budget.requiredBudgetDeadlineMs === undefined) {
            console.error("NOT extended: no provider-safe wake is scheduled, so there is no reset window to cover.");
            process.exitCode = 1;
            return;
          }
          if (budget.requiredBudgetDeadlineMs <= rec.budgetExpiresAtMs) {
            console.log(`Already covered through ${show(budget.requiredBudgetDeadlineMs)}. Nothing was changed.`);
            return;
          }
          extendMs = Math.max(60_000, Math.ceil((budget.requiredBudgetDeadlineMs - rec.budgetExpiresAtMs) / 60_000) * 60_000);
          if (extendMs > MAX_BUDGET_EXTENSION_MS) {
            console.error(`NOT extended: covering this window needs more than the ${MAX_BUDGET_EXTENSION_MS / 86_400_000}-day per-request maximum; run a smaller explicit extension first and re-check.`);
            process.exitCode = 1;
            return;
          }
          console.log(`Coverage extension: ${Math.ceil(extendMs / 60_000)} minute(s) to include the provider-safe wake and recovery window.`);
        } else {
          const hours = Number(cmdOpts.extendHours);
          extendMs = Math.round(hours * 3_600_000);
          if (!Number.isFinite(hours) || extendMs < 60_000 || extendMs > MAX_BUDGET_EXTENSION_MS) {
            console.error(`NOT extended: use --extend-hours between 0.0167 and ${MAX_BUDGET_EXTENSION_MS / 3_600_000}.`);
            process.exitCode = 1;
            return;
          }
        }
        const proposed = rec.budgetExpiresAtMs + extendMs;
        console.log(`Proposed local budget deadline: ${show(proposed)}`);
        console.log(`  extension: ${Math.ceil(extendMs / 60_000)} minute(s); state, provider reset, wake time, retry counters and conversation id stay unchanged.`);
        if (rec.nextWakeAtMs !== undefined && proposed <= rec.nextWakeAtMs) {
          console.log("  WARNING: the proposed LOCAL deadline is still before the provider-safe wake — that wake will pause, not resume. This is a local cap, not a provider reset. Extend further if recovery should remain eligible.");
        } else if (budget.requiredBudgetDeadlineMs !== undefined && proposed < budget.requiredBudgetDeadlineMs) {
          console.log("  WARNING: the proposed LOCAL deadline covers the wake but not the full configured recovery window. The continuation may start but have little time afterward.");
        }
        if (rec.state === "PAUSED") console.log("  This does NOT resume the session; a paused session remains paused until you run `limitless resume <id>`.");
        if (!cmdOpts.yes) {
          if (!process.stdin.isTTY) {
            console.error("NOT extended: explicit authorization is required; re-run with --yes after reviewing the deadlines above.");
            process.exitCode = 1;
            return;
          }
          const prompter = createPrompter();
          try {
            const answer = await confirmWithEof(prompter, "Extend this session's unattended budget? [y/N] ");
            if (answer === "eof") {
              console.error("NOT extended: the confirmation stream closed without an answer. Re-run with --yes after reviewing the deadlines above, or use an interactive terminal.");
              process.exitCode = 1;
              return;
            }
            if (answer !== "yes") {
              console.log("Not extended. The session and its recovery plan are unchanged.");
              return;
            }
          } finally {
            prompter.close();
          }
        }
        const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
        const out = await mgr.extendBudget(sid, extendMs);
        console.log(out.detail);
        if (!out.ok) process.exitCode = 1;
      } catch (e) {
        console.error(`NOT extended: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      } finally {
        store.close();
      }
    });

  program.command("pause <id>").description("pause supervision (wake timer cancelled; a running agent is stopped and verified)").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    // Control-plane writes MUST open writable: the pause flag
    // plus the effort/result path is persisted before, during and after.
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
    const outcome = await controlSession(store, findSessionId(store, id), "pause", config);
    store.close();
    console.error(`${outcome.ok ? "paused" : "NOT paused"} ${id}${outcome.detail ? ` — ${outcome.detail}` : ""}`);
    if (!outcome.ok) process.exitCode = 1;
  });

  program.command("resume <id>").description("manually resume supervision now (keeps supervising until the task ends)")
    .option("--once", "hand the session to the daemon instead of supervising here")
    .action(async (id: string, opts: { once?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      const stateFile = program.opts().stateFile ?? config.stateFile;
      const store = loadOrCreateStore(stateFile, true);
      const sid = findSessionId(store, id);
      store.close();

      const daemon = daemonStatus(config);
      // --once: a real handoff, not a report of one.
      if (opts.once) {
        const hStore = loadOrCreateStore(stateFile);
        const out = onceHandoff(hStore, sid, { daemonRunning: daemon.running, daemonPid: daemon.running ? daemon.pid : undefined });
        hStore.close();
        console.error(out.detail);
        if (!out.ok) process.exitCode = 1;
        return;
      }
      const wStore = loadOrCreateStore(stateFile, true);
      const rec0 = wStore.getSession(sid);
      if (!rec0) { console.error(`session not found: ${id}`); process.exitCode = 1; wStore.close(); return; }
      wStore.close();

      // A REAL supervised process must own this session until it terminates.
      const sStore = loadOrCreateStore(stateFile);
      const mgr = new SessionManager(config, sStore, new RealClock(), makeLogger(config), { configPath: program.opts().config });
      await mgr.resumeManual(sid);
      console.error(`resumed ${id} — supervising until the session completes (Ctrl+C to stop in the foreground)`);
      const watch = setInterval(() => {
        const rec = sStore.getSession(sid);
        if (!rec || isTerminal(rec.state)) {
          clearInterval(watch);
          void mgr.pause(sid).catch(() => sStore.releaseSession(sid));
          console.error(`\nsession ${sid.slice(0, 8)} reached terminal state ${rec?.state ?? "(unknown)"}; exiting supervisor.`);
          sStore.close();
          process.exit(0);
        }
      }, 2000);
      const cleanupOnSignal = () => {
        console.error("\nforeground supervision stopped (session state is persisted)");
        sStore.close();
        process.exit(0);
      };
      process.on("SIGINT", cleanupOnSignal);
      process.on("SIGTERM", cleanupOnSignal);
    });

  program.command("stop <id>").description("stop/cancel supervision of a session (verified alias of cancel)").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    // Stop must be the same authoritative, verified control
    // operation as cancel — same channel, same tree-kill verification, same
    // real exit code. No direct DB-only shortcut.
    // Control-plane writes MUST open writable: the stop
    // request is a control_requests row + audit trail — read-only is wrong for
    // a verified control operation by definition.
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
    const outcome = await controlSession(store, findSessionId(store, id), "cancel", config);
    store.close();
    console.error(`${outcome.ok ? "stopped (cancelled, verified)" : "NOT stopped"} ${id}${outcome.detail ? ` — ${outcome.detail}` : ""}`);
    if (!outcome.ok) process.exitCode = 1;
  });

  program.command("cancel <id>").description("cancel a session permanently (owned child is tree-terminated and verified)").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    // Control-plane writes MUST open writable.
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
    const outcome = await controlSession(store, findSessionId(store, id), "cancel", config);
    store.close();
    console.error(`${outcome.ok ? "cancelled" : "NOT cancelled"} ${id}${outcome.detail ? ` — ${outcome.detail}` : ""}`);
    if (!outcome.ok) process.exitCode = 1;
  });

  program.command("logs <id>").description("recent structured events of a session").action((id: string) => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const sid = findSessionId(store, id);
    for (const e of store.eventsFor(sid, 50)) {
      console.log(`${new Date(e.atMs).toISOString()}  ${e.kind.padEnd(22)} ${String(e.confidence).padEnd(5)} [${e.source}] ${e.summary}`);
    }
    store.close();
  });

  /* ---------------- prompt enhancer ---------------- */
  program
    .command("enhance [draft...]")
    .description("turn a rough instruction into a work brief from your folder: facts, a start rule, a done check and limits (no model call)")
    .option("-w, --workspace <dir>", "project folder to read (default: cwd, or the session workspace)")
    .option("-f, --file <path>", "read the draft from a file")
    .option("-s, --session <id>", "take the workspace from this session (and its log with --read-chat)")
    .option("--read-chat", "also read the last lines of the session log", false)
    .option("--mode <mode>", "task | continuation | short", "task")
    .option("--json", "machine-readable output")
    .action((draftArgs: string[], cmdOpts: {
      workspace?: string; file?: string; session?: string; readChat?: boolean; mode?: string; json?: boolean;
    }) => {
      const mode = cmdOpts.mode === "continuation" || cmdOpts.mode === "short" ? cmdOpts.mode : "task";
      const { config } = loadConfig(program.opts().config);
      let workspace = cmdOpts.workspace ?? process.cwd();
      let session: SessionRecord | undefined;
      let logPath: string | undefined;
      if (cmdOpts.session) {
        const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
        try {
          session = store.getSession(findSessionId(store, cmdOpts.session));
          if (!cmdOpts.workspace && session?.workspace) workspace = session.workspace;
          logPath = session?.logPath;
        } finally {
          store.close();
        }
      }
      let draft = "";
      if (cmdOpts.file) {
        try {
          draft = readFileSync(cmdOpts.file, "utf8");
        } catch (e) {
          console.error(`error: cannot read ${cmdOpts.file}: ${(e as Error).message}`);
          process.exitCode = 1;
          return;
        }
      } else if (draftArgs.length > 0) {
        draft = draftArgs.join(" ");
      } else if (!process.stdin.isTTY) {
        draft = readFileSync(0, "utf8");
      }
      if (!draft.trim()) {
        console.error("error: no draft. Give the text, use --file <path>, or pipe it on stdin.");
        process.exitCode = 1;
        return;
      }
      if (draft.length > 20_000) {
        console.error("error: draft is too long (20,000 characters max)");
        process.exitCode = 1;
        return;
      }
      const root = resolve(workspace);
      const context = collectProjectContext(root);
      const result = enhancePrompt({
        draft,
        mode,
        context: context.exists ? context : undefined,
        transcript: cmdOpts.readChat ? readTranscriptFacts(logPath) : undefined,
        session: session
          ? {
              provider: session.provider,
              state: session.state,
              taskRef: session.taskRef,
              resumeCount: session.resumeCount,
              resetAtMs: session.resetAtMs,
              lastError: session.lastError,
            }
          : undefined,
      });
      if (cmdOpts.json) {
        console.log(JSON.stringify({
          prompt: result.prompt,
          kind: result.kind,
          kindLabel: DRAFT_KIND_LABEL[result.kind],
          findings: result.findings,
          facts: result.facts,
          files: result.files,
          rules: result.rules,
          transcript: result.transcript,
          workspace: root,
          exists: context.exists,
          fileCount: context.fileCount,
        }, null, 2));
        return;
      }
      // stdout is the brief only, so it can be piped straight into an agent.
      console.log(result.prompt);
      console.error(`${DRAFT_KIND_LABEL[result.kind]} brief · ${context.exists ? `${context.fileCount} file(s) read from ${root}` : `folder not found: ${root}`}`);
      if (cmdOpts.readChat && !result.transcript.read) console.error("note: there is no chat log to read");
      for (const finding of result.findings) console.error(`${finding.level === "warn" ? "warn" : "note"}: ${finding.text}`);
    });

  /* ---------------- background daemon ---------------- */
  const daemonCmd = program.command("daemon").description("background supervisor lifecycle");
  daemonCmd.command("start")
    .description("start the background supervisor (restores orphaned sessions)")
    .action(async () => {
      const { config } = loadConfig(program.opts().config);
      const st = daemonStatus(config);
      if (st.running) { console.log(`daemon already running (pid ${st.pid})`); return; }
      const r = startDaemon(config, { configPath: program.opts().config, stateFile: program.opts().stateFile });
      if ("alreadyRunning" in r) { console.log(r.detail ?? `daemon already running (pid ${r.pid})`); return; }
      if (!r.ready) {
        console.error(`daemon did NOT become ready (pid ${r.pid}): ${r.detail}`);
        process.exitCode = 1;
        return;
      }
      console.log(`daemon started and ready (pid ${r.pid}); logs: ${r.logFile}`);
      if (config.background.loginAutostart) {
        // Re-arm crash protection when the user explicitly opted into login
        // autostart; starting the daemon by hand after a manual stop otherwise
        // leaves it unguarded for the rest of the session.
        const g = startGuardian(config, { configPath: program.opts().config, stateFile: program.opts().stateFile });
        if (g.started) console.log(`crash guardian started (pid ${g.pid}); log: ${g.logFile}`);
        else if (!g.alreadyRunning) console.error(`crash guardian could not start: ${g.detail ?? "unknown"}`);
      }
      console.log("Restoring persisted sessions… use `limitless daemon status` or `limitless sessions` to inspect.");
    });
  daemonCmd.command("stop")
    .description("stop the background supervisor (wake times stay persisted)")
    .action(async () => {
      const { config } = loadConfig(program.opts().config);
      const r = await stopDaemon(config);
      console.log(r.stopped ? `daemon stopped (was pid ${r.pid})` : `daemon is not running${r.detail ? ` — ${r.detail}` : ""}`);
    });
  daemonCmd.command("restart")
    .description("restart the background supervisor")
    .action(async () => {
      const { config } = loadConfig(program.opts().config);
      const stopped = await stopDaemon(config);
      if (!stopped.stopped && stopped.detail && !/not running/i.test(stopped.detail)) {
        console.error(`restart aborted: ${stopped.detail}`);
        process.exitCode = 1;
        return;
      }
      const r = startDaemon(config, { configPath: program.opts().config, stateFile: program.opts().stateFile });
      if ("alreadyRunning" in r) { console.log(r.detail ?? `daemon already running (pid ${r.pid})`); return; }
      if (!r.ready) {
        console.error(`daemon restart did NOT become ready (pid ${r.pid}): ${r.detail}`);
        process.exitCode = 1;
        return;
      }
      console.log(`daemon restarted and ready (pid ${r.pid})`);
    });
  daemonCmd.command("status")
    .description("show whether the background supervisor is running")
    .action(() => {
      const { config } = loadConfig(program.opts().config);
      const st = daemonStatus(config);
      if (st.running) {
        console.log(`daemon: RUNNING (pid ${st.pid}, identity verified by ${st.verifiedBy}${st.ready ? "" : ", still starting"})`);
      } else if (st.blockedPid) {
        console.log(`daemon: NOT RUNNING — unverified live pid ${st.blockedPid}: ${st.detail}`);
      } else {
        console.log(`daemon: not running (start with: limitless daemon start)${st.detail ? ` — ${st.detail}` : ""}`);
      }
      const g = guardianStatus(config);
      console.log(g.running
        ? `guardian: RUNNING (pid ${g.pid})${g.health?.phase ? ` — ${g.health.phase}` : ""}${g.health?.detail ? `: ${g.health.detail}` : ""}`
        : `guardian: not running${g.detail ? ` — ${g.detail}` : ""}${config.background.loginAutostart ? " (login protection is enabled; it should start at the next logon)" : " (enable with: limitless daemon install)"}`);
      const last = readLastExit(resolveHome(config.background.logDir.replace(/\/$/, "")));
      if (last) console.log(`last supervisor exit: ${last.reason}${last.unexpected ? " (unexpected)" : ""} at ${new Date(last.atMs).toLocaleString()}${last.detail ? ` — ${last.detail}` : ""}`);
    });
  daemonCmd.command("install")
    .description("install login autostart and the crash guardian (explicit opt-in)")
    .action(() => {
      const load = loadConfig(program.opts().config);
      const config = load.config;
      const r = installLoginAutostart(program.opts().config, config.background.logDir);
      console.log(r.ok ? `login autostart: ${r.detail}` : `login autostart could not be installed: ${r.detail}`);
      if (r.ok) {
        config.background.loginAutostart = true;
        saveConfig(config, load.path);
        const g = startGuardian(config, { configPath: program.opts().config, stateFile: program.opts().stateFile });
        console.log(g.alreadyRunning
          ? `guardian already running (pid ${g.pid})`
          : g.started ? `guardian started (pid ${g.pid}); it starts one daemon and restarts it only after an unexpected exit` : `guardian could not start: ${g.detail ?? "unknown"}`);
        if (!g.started && !g.alreadyRunning) process.exitCode = 1;
      }
      process.exitCode = r.ok ? (process.exitCode ?? 0) : 1;
    });
  daemonCmd.command("uninstall")
    .description("remove the login autostart and crash guardian")
    .action(async () => {
      const load = loadConfig(program.opts().config);
      const config = load.config;
      const g = await stopGuardian(config);
      const r = uninstallLoginAutostart();
      if (r.ok) {
        config.background.loginAutostart = false;
        saveConfig(config, load.path);
      }
      console.log(`login autostart: ${r.detail}${g.stopped ? `; guardian stopped (pid ${g.pid})` : ""}`);
      process.exitCode = r.ok ? 0 : 1;
    });
  daemonCmd.command("guardian", { hidden: true })
    .description("internal: per-user crash guardian (started by login autostart)")
    .option("--once", "run one observation cycle (test seam)")
    .action(async (opts: { once?: boolean }) => {
      const { config } = loadConfig(program.opts().config);
      await runGuardian(config, {
        configPath: program.opts().config,
        stateFile: program.opts().stateFile,
        once: opts.once === true,
      });
    });
  daemonCmd.command("run-internal") // hidden from normal help usage
    .description("internal: daemon process body")
    .option("--state-file <path>", "state db path override")
    .action(async (opts: { stateFile?: string }) => {
      const { config } = loadConfig(program.opts().config);
      const stateFile = opts.stateFile ?? program.opts().stateFile ?? config.stateFile;
      const log = new StructuredLogger({ level: config.logging.level, file: resolveHome(config.logging.fileDir) + "/daemon.log", quiet: true });
      await runDaemonInternal(config, log, stateFile, { configPath: program.opts().config });
    });

  /* ---------------- first-time setup ---------------- */
  program.command("setup")
    .description("guided first-time setup: detect providers, init config and database, choose preferences")
    .action(async () => {
      const load = loadConfig(program.opts().config);
      let config: AppConfig = load.config;
      const hadFile = existsSync(load.path);
      const prompter = createPrompter();
      // EOF-safe: a piped / closed stdin resolves with an empty answer and
      // setup finishes harmlessly with defaults instead of hanging.
      const question = async (q: string): Promise<string> =>
        (await prompter.ask(q)).text.toLowerCase();

      console.log("LIMITLESS RESUME — setup");
      console.log(`platform: ${process.platform} · node ${process.version}`);
      if (!hadFile) {
        saveConfig(JSON.parse(configTemplate()) as AppConfig, load.path);
        config = loadConfig(program.opts().config).config;
      }
      console.log("");
      console.log("Detected coding agents:");
      for (const a of listAdapters()) {
        const p = await a.probe(config.providers[a.id]?.bin);
        console.log(`  ${p.available ? "[OK]" : "[  ]"} ${a.displayName}${p.version ? ` (${p.version})` : ""}${p.available ? "" : ` — install it, then re-run setup`}`);
      }
      console.log("");
      // Initialize the state database.
      const st = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
      console.log(`state database: ${st.file} (${st.findSessions().length} existing sessions preserved)`);
      st.close();
      console.log("");
      console.log("Unattended limits: max 3 retries, max 5 quota windows, 72h standard local budget (reset-aware when a quota window is scheduled). The local cap is separate from provider quota resets; long-running supervision is explicit opt-in. No provider bypass, no auto-approval.");
      const a1 = await question("Enable automatic resumption after quota resets? [Y/n] ");
      const a2 = await question("Install login autostart for the background supervisor? [Y/n] ");
      prompter.close();
      if (a1 === "" || a1 === "y" || a1 === "yes") {
        config.autoResume = true;
        config.resume = { ...config.resume, allowPtyInjection: true };
        saveConfig(config, load.path);
        console.log("autoResume: true — the same conversation continues at reset, and an open agent window gets the continuation typed into it.");
      } else {
        config.autoResume = false;
        saveConfig(config, load.path);
        console.log("autoResume: false — the supervisor will wait for `limitless resume <id>`.");
      }
      if (a2 === "" || a2 === "y" || a2 === "yes") {
        const r = installLoginAutostart(program.opts().config, config.background.logDir);
        console.log(r.ok ? `login autostart: ${r.detail}` : `login autostart could not be installed: ${r.detail}`);
        if (r.ok) {
          config.background.loginAutostart = true;
          saveConfig(config, load.path);
          const g = startGuardian(config, { configPath: program.opts().config });
          console.log(g.alreadyRunning ? `guardian already running (pid ${g.pid})` : g.started ? `crash guardian started (pid ${g.pid})` : `crash guardian could not start: ${g.detail ?? "unknown"}`);
        }
      } else {
        console.log("login autostart not installed.");
      }
      console.log("");
      console.log("Setup complete. Start a supervised agent with:");
      console.log(`  limitless codex      (or: ${PROVIDER_IDS.filter(id => id !== "codex").join(" / ")})`);
      console.log("Background supervision: limitless daemon start");
      console.log("Status at any time:    limitless sessions / status / dashboard");
    });

  /* ---------------- dashboard / doctor ---------------- */
  program.command("ui")
    .description("open the desktop control center (single-instance; falls back to the browser UI)")
    .option("--web", "force the browser UI even if the desktop shell is installed")
    .option("--minimized", "launch the desktop UI minimized (system tray)")
    .action(async (opts: { web?: boolean; minimized?: boolean }) => {
      const r = await (async () => (await import("./ui.ts")).runUi({ web: opts.web, minimized: opts.minimized, configPath: program.opts().config }))();
      console.log(r.message);
      process.exitCode = r.ok ? 0 : 1;
    });

  program.command("dashboard").description("interactive terminal dashboard").action(async () => {
    const { config } = loadConfig(program.opts().config);
    const stateFile = program.opts().stateFile ?? config.stateFile;
    const store = loadOrCreateStore(stateFile, true);
    const actions = buildDashboardActions(store, config, {
      configPath: program.opts().config as string | undefined,
      stateFile: stateFile as string,
    });
    await runDashboard(() => store.findSessions(), actions);
    store.close();
  });

  program.command("doctor").description("check environment, provider CLIs, state database health and daemon status")
    .option("--json", "machine-readable output")
    .action(async (cmdOpts: { json?: boolean }) => {
    const { config } = loadConfig(program.opts().config);
    let problems = 0;
    const json = Boolean(cmdOpts.json);
    const entries: string[] = [];
    const emit = (msg: string) => { entries.push(msg); if (!json) console.log(msg); };
    const warn = (msg: string) => { problems++; emit(`⚠ ${msg}`); };
    const ok = (msg: string) => emit(`✓ ${msg}`);

    // 1. Node.js compatibility
    const minor = Number(process.versions.node.split(".")[0]);
    if (minor >= 22) ok(`node ${process.versions.node} (>= 22 required)`);
    else warn(`node ${process.versions.node} — the state store needs node >= 22 (node:sqlite); upgrade node`);

    // 2/3. Provider executables + resume capability reporting
    for (const a of listAdapters()) {
      const p = await a.probe(config.providers[a.id]?.bin);
      if (!p.available) {
        // Cursor/Copilot are documented adapters whose absence is expected on
        // most machines; do not make doctor fail merely because an OPTIONAL
        // provider is not installed. They are never advertised as verified.
        if (/not installed|not verified/i.test(a.verifiedAgainstVersion)) {
          emit(`- ${a.displayName.padEnd(22)} not installed (optional; recovery capability NOT VERIFIED)`);
        } else {
          warn(`${a.displayName} NOT FOUND — ${p.detail ?? "install it, then re-run doctor"}`);
        }
        continue;
      }
      const m = capabilityMatrixFor(a.id);
      const exact = m?.capabilities.exactSessionResume ?? (a.capabilities.resumeById === "exec" || a.capabilities.resumeById === "both" ? "SUPPORTED" : "LIMITED");
      const auto = m?.capabilities.autoResumeAfterExit ?? "NOT VERIFIED";
      emit(`✓ ${a.displayName.padEnd(22)} ${p.version ?? "?"} — exact-session resume: ${exact}; auto-resume after exit: ${auto}`);
    }
    for (const t of listTier2()) {
      emit(`- ${t.displayName.padEnd(22)} ${t.status.toUpperCase()} — ${t.reason}`);
    }

    // 4–7. Database accessibility, WAL, concurrent write, stale-owner state
    const st = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    try {
      const activeSessions = st.findSessions();
      const allSessions = st.findSessions({ includeArchived: true });
      ok(`state db: ${st.file} (${allSessions.length} persisted sessions, ${activeSessions.length} active/unarchived; mode: read-only probe)`);
      // 4/5. Data-level sanity reads through the same engine the supervisor uses.
      if (st.tailAudit(1).length === 0) emit("- no audit history yet (fresh install is fine)");
      // 6. Concurrency sanity: two read probes in a row must not block (display commands never take write locks).
      const t0 = Date.now();
      void st.findSessions(); void st.findSessions();
      if (Date.now() - t0 < 2_000) ok(`read probes completed (${Date.now() - t0}ms); no reader ↔ writer blocking on this database`);
      else warn(`read probes slow (${Date.now() - t0}ms); another process may hold long write transactions — check daemon/supervisors`);
    } catch (e) {
      warn(`state db problem: ${(e as Error).message}`);
    } finally { st.close(); }

    // 7. Stale owner records: recoverable actions, not silent deletes.
    const writableProbe = (() => {
      try { return loadOrCreateStore(program.opts().stateFile ?? config.stateFile); }
      catch { return undefined; }
    })();
    if (writableProbe) {
      try {
        const verdicts = writableProbe.ownershipVerdicts();
        const stateById = new Map(writableProbe.findSessions({ includeArchived: true }).map(s => [s.id, s.state]));
        const { actionableDead, historicalDead, actionableLive, historicalLive } = splitOwnershipDiagnostics(verdicts, stateById);
        if (actionableDead.length > 0) {
          warn(`${actionableDead.length} dead-supervisor ownership record(s) on unfinished sessions: ${actionableDead.map(v => v.sessionId.slice(0, 8)).join(", ")}`);
          const deadPids = [...new Set(actionableDead.map(v => v.pid))].join(", ");
          emit(`  owner pid(s): ${deadPids}; repair: ensure no daemon/supervisor is running for these, then run \'limitless daemon start\' (recovery adopts them; nothing is deleted)`);
        }
        if (actionableLive.length > 0) {
          warn(`${actionableLive.length} unfinished session(s) supervised by a STILL-ALIVE but unresponsive supervisor (stale heartbeat): ${actionableLive.map(v => v.sessionId.slice(0, 8)).join(", ")}`);
          for (const v of actionableLive.slice(0, 5)) emit(`  owner pid ${v.pid}; last heartbeat ${Math.round((Date.now() - v.heartbeatAtMs) / 1_000)}s ago`);
          emit("  repair: a live process must NOT be taken over automatically (duplicate-supervisor protection). Exit the hung supervisor (Ctrl+C) or cancel its session with `limitless cancel <id>`; once the owner process has exited, recovery adopts the session. If that pid is actually an UNRELATED process (the owner exited and its pid was reused), the session stays parked until that pid exits — check the pid before acting.");
        }
        const historical = [...historicalDead, ...historicalLive];
        if (historical.length > 0) {
          emit(`- ownership: ${historical.length} historical record(s) on terminal sessions (completed/failed/cancelled: ${historical.map(v => v.sessionId.slice(0, 8)).join(", ")}) — harmless; rows retained, no repair needed`);
        }
        if (actionableDead.length === 0 && actionableLive.length === 0) ok("ownership: no stale supervisor records on unfinished sessions");
      } catch (e) { warn(`ownership probe failed: ${(e as Error).message}`); }
      // 8. Daemon status
      const d = daemonStatus(config);
      emit(`${d.running ? `✓ daemon: RUNNING (pid ${d.pid})` : "- daemon: not running (start with: limitless daemon start)"}`);
      const g = guardianStatus(config);
      if (g.running) emit(`✓ crash guardian: RUNNING (pid ${g.pid}, ${g.health?.phase ?? "active"})`);
      else if (config.background.loginAutostart) warn(`crash guardian: not running (${g.detail ?? "unknown"}) — login protection is enabled but currently inactive`);
      else emit("- crash guardian: not installed (opt in with `limitless daemon install`; no automatic restart after a crash or reboot)");
      const lastExit = readLastExit(resolveHome(config.background.logDir.replace(/\/$/, "")));
      if (lastExit) emit(`${lastExit.unexpected ? "!" : "-"} last supervisor exit: ${lastExit.reason} at ${new Date(lastExit.atMs).toLocaleString()}${lastExit.detail ? ` — ${lastExit.detail}` : ""}`);
      // 9. Duplicate supervisors for the SAME session (two pids claiming one session cannot persist, but report anomalies).
      try {
        for (const s of writableProbe.findSessions({ includeArchived: true })) {
          const owner = writableProbe.ownerInfo(s.id);
          if (owner && owner.pid === process.pid) emit(`⚠ session ${s.id.slice(0, 8)} ownership row points at THIS doctor process (screen artifact from a test run) — harmless`);
        }
      } catch { /* diagnostic best-effort */ }
      // 10. Sessions that a recovery process will pick up
      const pendingRecovery = writableProbe.findOrphanable();
      if (pendingRecovery.length > 0) {
        warn(`${pendingRecovery.length} unfinished session(s) not currently owned by a live supervisor:`);
        for (const s of pendingRecovery.slice(0, 5)) emit(`  ${s.id.slice(0, 8)} ${s.provider} ${s.state} — ${s.stateReason ?? ""}`);
        emit("  repair: `limitless daemon start` adopts and reconciles them safely (live agents are never duplicated)");
      }
      writableProbe.close();
    }

    // 11. Installed package version vs built sources (reads dist marker if present)
    try {
      const fs = await import("node:fs");
      const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
      let builtVersion: string | undefined;
      try {
        const builtSrc = fs.readFileSync(new URL("../../dist/core/version.js", import.meta.url), "utf8");
        builtVersion = /VERSION\s*=\s*"([^"]+)"/.exec(builtSrc)?.[1];
      } catch { /* not built / not installed from source */ }
      const ver = pkg.version ?? "?";
      if (!builtVersion) emit(`- version: ${ver} (no built-bundle marker — dev checkout without a build is fine)`);
      else if (builtVersion === ver) ok(`version: ${ver} matches built bundle`);
      else warn(`version mismatch: package ${ver} vs built ${builtVersion} — re-run npm run build or reinstall`);
    } catch (e) { emit(`- version check unavailable: ${(e as Error).message}`); }

    // 12. Configuration and state-file paths
    const { config: cfg, path: cfgPath } = loadConfig(program.opts().config);
    emit(`- config file: ${cfgPath} (autoResume=${cfg.autoResume ? "true" : "false"})`);
    emit(`- state file:  ${program.opts().stateFile ?? cfg.stateFile}`);
    emit(`- log dir:     ${cfg.logging.fileDir}`);
    // Effective continuation policy: the three switches that decide whether a
    // supervised interactive run can continue by itself. Without this line a
    // default install looks automatic but never resumes anything.
    if (cfg.autoResume) {
      ok(`continuation: auto-resume ON — open-window typing ${cfg.resume.allowPtyInjection ? "ON" : "OFF"} (resume.allowPtyInjection), reopen TUI ${cfg.resume.reopenTui ? "ON" : "OFF"} (resume.reopenTui), idle handoff ${cfg.resume.handoffOpenTui ? "ON" : "OFF"} (resume.handoffOpenTui)`);
    } else {
      warn(`continuation: auto-resume OFF — nothing continues at a quota limit or a session end. Enable it with --auto-resume or set autoResume=true in ${cfgPath}`);
    }

    if (json) {
      const checks = entries.map(text => {
        const level = text.startsWith("⚠") ? "warn" : text.startsWith("✓") ? "ok" : "info";
        return { level, message: text.replace(/^[⚠✓]\s?/, "") };
      });
      console.log(JSON.stringify({
        tool: "limitless-resume",
        version: VERSION,
        generatedAt: new Date().toISOString(),
        node: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        ok: problems === 0,
        problems,
        checks,
      }, null, 2));
    } else {
      console.log(problems === 0 ? "doctor: no problems found" : `doctor: ${problems} problem(s) above — each lists a specific repair action; no data was modified or deleted`);
    }
    if (problems > 0) process.exitCode = 1;
  });

  program.command("diagnostics")
    .description("write a sanitized support bundle (no prompts, argv, workspace paths, logs or credentials)")
    .option("--out <path>", "write the JSON bundle to this file instead of stdout")
    .action(async (opts: { out?: string }) => {
      const { config } = loadConfig(program.opts().config);
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
      try {
        const all = store.findSessions({ includeArchived: true });
        const daemon = daemonStatus(config);
        let db = { ok: true, detail: "sqlite probe completed" };
        try { void store.findSessions(); } catch (e) { db = { ok: false, detail: (e as Error).message }; }
        const sessions = all.map(rec => ({
          ...rec,
          status: deriveSessionStatus(rec, {
            autoResume: config.autoResume,
            manualOnly: config.manualOnly,
            dryRun: config.dryRun,
            noResetAutomatic: config.retry.autoResumeWithoutReset,
            handoffOpenTui: config.resume.handoffOpenTui,
            recoveryWindowMs: config.unattendedRecoveryWindowMs,
          }, rec.detachPid ? isPidAlive(rec.detachPid) : false),
        }));
        const bundle = buildSupportBundle({
          generatedAtMs: Date.now(),
          version: VERSION,
          daemonPid: daemon.running ? daemon.pid : undefined,
          daemonRunning: daemon.running,
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.versions.node,
          uptimeSeconds: process.uptime(),
          profile: "default",
          database: db,
          supervision: { autoResume: config.autoResume, manualOnly: config.manualOnly, dryRun: config.dryRun },
          sessions,
          activity: store.tailAudit(200),
        });
        const jsonText = JSON.stringify(bundle, null, 2) + "\n";
        if (opts.out) {
          const target = resolveHome(opts.out);
          writeFileSync(target, jsonText, { encoding: "utf8", mode: 0o600 });
          console.log(`sanitized diagnostics written to ${target}`);
          console.log(`${bundle.counts.total} session(s), ${bundle.recentActivity.length} audit row(s), schema ${bundle.schema}`);
        } else {
          console.log(jsonText.trimEnd());
        }
      } finally {
        store.close();
      }
    });

  program.command("providers")
    .description("provider capability matrix (never a single blanket 'supported' badge)")
    .option("--json", "machine-readable output")
    .action(async (cmdOpts: { json?: boolean }) => {
      // Probe the binary that is actually on PATH. The capability matrix records a
      // verified BASELINE; printing that baseline as "installed" misreports the
      // machine (e.g. codex 0.170.0 installed while the baseline is 0.163.0).
      const { config: cfg } = loadConfig(program.opts().config);
      if (cmdOpts.json) {
        console.log(JSON.stringify(await providersJson(cfg), null, 2));
        return;
      }
      for (const a of listAdapters()) {
        const m = capabilityMatrixFor(a.id);
        const p = await a.probe(cfg.providers[a.id]?.bin);
        const version = p.available ? `installed ${p.version ?? "unknown version"}` : "not installed here";
        console.log(`${a.displayName} [${a.id}] — ${version} (adapter verified against ${a.verifiedAgainstVersion})`);
        if (!p.available && p.detail) console.log(`  ! ${p.detail}`);
        if (p.available && p.version) {
          const drift = versionDriftNote(p.version, a.verifiedAgainstVersion);
          if (drift) console.log(`  ! ${drift}`);
        }
        if (m) {
          for (const k of CAPABILITY_KEYS) {
            console.log(`  ${CAPABILITY_LABELS[k].padEnd(30)} ${m.capabilities[k]}`);
          }
          for (const limitation of m.limitations) console.log(`  ! ${limitation}`);
        } else {
          console.log(`  capabilities: ${JSON.stringify(a.capabilities)}`);
        }
        console.log("");
      }
      for (const t of listTier2()) {
        console.log(`${t.displayName} [${t.id}] tier2 ${t.status} — ${t.reason}`);
      }
    });

  /* ---------------- config ---------------- */
  const cfgCmd = program.command("config").description("configuration lifecycle");
  cfgCmd.command("init [path]").description("write a default config file").action((path?: string) => {
    const p = saveConfig(JSON.parse(configTemplate()) as AppConfig, path);
    console.error(`wrote ${p} — automatic resume is ON. Set autoResume=false if you want manual control.`);
  });
  cfgCmd.command("show").description("print effective config").action(() => {
    const { config, path } = loadConfig(program.opts().config);
    console.log(`# ${path}`);
    console.log(JSON.stringify(config, null, 2));
  });

  /* ---------------- test ---------------- */
  program.command("test")
    .description("run the built-in mock e2e suite (no real quota used; requires a dev checkout)")
    .option("--mock", "use built-in simulated providers", true)
    .action(() => {
      try { createRequire(import.meta.url).resolve("vitest", { paths: [process.cwd()] }); }
      catch {
        console.error("limitless test runs the development test suite (vitest + in-repo mocks).");
        console.error("Install the repository instead of the npm package to use it:");
        console.error("  git clone <repo> && cd limitless-resume && npm install && npm run build");
        console.error("  npx vitest run tests   # or: npm test");
        process.exitCode = 1;
        return;
      }
      console.error("running mock e2e suite via vitest…");
      const r = spawnSync("npx", ["vitest", "run", "tests"], { stdio: "inherit", shell: process.platform === "win32" });
      process.exitCode = r.status ?? 1;
    });

  return program;
}

/**
 * The dashboard's control actions ride the SAME authoritative, verified paths
 * as the CLI (control channel → owning supervisor → verified outcome). A UI
 * action is never considered successful merely because a DB row changed.
 * Exported for end-to-end tests of dashboard-issued control requests.
 */
export function buildDashboardActions(
  store: Store,
  config: AppConfig,
  handoff: { configPath?: string; stateFile?: string; bin?: string } = {}
): DashboardAction[] {
  const runVerified = async (id: string, action: "pause" | "cancel"): Promise<void> => {
    const out = await controlSession(store, findSessionId(store, id), action, config);
    if (!out.ok) throw new Error(out.detail || `${action} failed`);
  };
  return [
    { key: "p", label: "pause", run: id => runVerified(id, "pause") },
    { key: "r", label: "resume", run: async id => { await resumeSessionExternal(store, findSessionId(store, id), config, handoff); } },
    { key: "c", label: "cancel", run: id => runVerified(id, "cancel") },
    { key: "l", label: "logs", run: id => { for (const e of store.eventsFor(id, 12)) console.log(`${new Date(e.atMs).toISOString()} ${e.kind} ${e.summary}`); } },
    { key: "d", label: "diagnostics", run: id => console.log(JSON.stringify(store.getSession(id), null, 2)) },
  ];
}

/**
 * Stable machine-readable session shape for `sessions --json` and
 * `status --json`. It is a fixed projection on purpose: persisted argv, the
 * task prompt and the continuation message stay out of script output, so a
 * token or private instruction cannot leak through a log capture.
 */
function sessionJson(s: SessionRecord): Record<string, unknown> {
  return {
    id: s.id,
    provider: s.provider,
    displayName: s.displayName,
    state: s.state,
    stateReason: s.stateReason,
    sessionRef: s.sessionRef,
    workspace: s.workspace,
    taskRef: s.taskRef,
    resumeCount: s.resumeCount,
    retryCount: s.retryCount,
    usageWindow: s.usageWindow,
    resetAtMs: s.resetAtMs,
    resetBasis: s.resetBasis,
    nextWakeAtMs: s.nextWakeAtMs,
    wakeReason: s.wakeReason,
    budgetExpiresAtMs: s.budgetExpiresAtMs,
    lastKind: s.lastKind,
    lastError: s.lastError,
    detachPid: s.detachPid,
    archivedAtMs: s.archivedAtMs,
    createdAtMs: s.createdAtMs,
    updatedAtMs: s.updatedAtMs,
  };
}

function findSessionId(store: { findSessions(): Array<{ id: string }> }, prefix: string): string {
  if (prefix.length >= 36) return prefix;
  const hit = store.findSessions().find(s => s.id.startsWith(prefix));
  if (!hit) throw new Error(`session not found for prefix: ${prefix}`);
  return hit.id;
}

/**
 * Cross-process session control: a CLI process must never treat a DB
 * write as "cancelled"/"paused". When a live supervisor in ANOTHER process
 * owns the session, the request rides the control_requests channel and the
 * CLI reports the OWNER's VERIFIED outcome (child tree termination included).
 * No live owner → direct path, with the same verified teardown of any stray
 * supervised child. Never claims success without real effect.
 */
/**
 * One-shot daemon handoff for `resume <id> --once`.
 * The decision function is pure so tests can pin every branch.
 */
export function onceHandoff(
  store: Store,
  id: string,
  opts: { daemonRunning: boolean; daemonPid?: number }
): { ok: boolean; detail: string } {
  if (!opts.daemonRunning) {
    return { ok: false, detail: "no background daemon running — run `limitless daemon start` first, or omit --once to supervise in this terminal" };
  }
  const rec = store.getSession(id);
  if (!rec) return { ok: false, detail: `session not found: ${id}` };
  if (isTerminal(rec.state)) return { ok: false, detail: `session already terminal (${rec.state})` };
  const owner = store.externalOwner(id);
  if (owner) {
    return { ok: false, detail: `session is supervised live by pid ${owner.pid} — the daemon cannot adopt a claimed session; pause it first, or use \`limitless resume ${id.slice(0, 8)}\` in that process` };
  }
  if (rec.state === "PAUSED") {
    return { ok: false, detail: "PAUSED sessions are never auto-adopted by the daemon (user intent wins): resume without --once" };
  }
  // Honest handoff: the resume REQUEST is persisted (one-shot manual wake);
  // the daemon adopts WAITING_FOR_RESET/non-owned sessions on its next scan
  // (≤30s), claims them and consumes the one-shot manualWake intent.
  store.updateSession(id, {
    state: "WAITING_FOR_RESET",
    manualWake: true,
    nextWakeAtMs: Date.now(),
    wakeReason: "manual resume requested (--once)",
    stateReason: "manual resume requested (--once: handed to the daemon)",
  });
  store.audit("resume-once-handoff", `session=${id} handed to daemon pid ${opts.daemonPid ?? "?"}`);
  return { ok: true, detail: `handed to the daemon (pid ${opts.daemonPid ?? "?"}): a manual one-shot resume wakes within ~30s — check with \`limitless sessions\`` };
}

/**
 * Dashboard/CLI resume entry that NEVER hosts supervision in the calling
 * process. Live owner → verified control channel; daemon → handoff; otherwise
 * a detached supervisor process is spawned and the handoff is verified by
 * watching the session actually being claimed.
 */
export async function resumeSessionExternal(
  store: Store,
  id: string,
  config: AppConfig,
  deps: { configPath?: string; stateFile?: string; bin?: string; logger?: import("../core/types.ts").Logger } = {}
): Promise<void> {
  const rec = store.getSession(id);
  if (!rec) throw new Error(`session not found: ${id}`);
  if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
  const owner = store.externalOwner(id);
  if (owner) {
    const req = store.requestControl(id, "resume");
    const done = await store.waitForControl(req.id, 20_000);
    if (!done) throw new Error(`owning supervisor (pid ${owner.pid}) did not answer within 20s; resume NOT verified`);
    if (done.status !== "done") throw new Error(done.detail ?? "resume failed in owning supervisor");
    return;
  }
  const daemon = daemonStatus(config);
  if (daemon.running) {
    const out = onceHandoff(store, id, { daemonRunning: true, daemonPid: daemon.pid });
    if (!out.ok) throw new Error(out.detail);
    await waitForClaim(store, id, 35_000);
    return;
  }
  const mgr = new SessionManager(config, store, new RealClock(), deps.logger ?? makeLogger(config), { configPath: deps.configPath });
  const { pid } = mgr.detachResume(id, { configPath: deps.configPath, stateFile: deps.stateFile, bin: deps.bin });
  void deps.configPath; void deps.stateFile; void deps.bin; void deps.logger;
  await waitForClaim(store, id, 15_000, pid);
}

/** Verify the resume handoff actually took (owner appeared / state left WAITING). */
async function waitForClaim(store: Store, id: string, timeoutMs: number, expectPid?: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = store.getSession(id);
    const o = store.ownerInfo(id);
    const claimed = rec && !isTerminal(rec.state) && rec.state !== "WAITING_FOR_RESET" && rec.state !== "PAUSED";
    const byPid = o && o.pid && (!expectPid || o.pid === expectPid);
    if (rec && expectPid && o && o.pid === expectPid) return;
    if (claimed && !expectPid) return;
    if (expectPid === undefined && rec && (rec.state === "RUNNING" || rec.state === "RESUMING" || rec.state === "CHECKING_AVAILABILITY")) return;
    if (byPid && claimed) return;
    await new Promise(r => setTimeout(r, 250));
  }
  const rec = store.getSession(id);
  void store;
  throw new Error(`resume handoff not verified within ${Math.round(timeoutMs / 1000)}s (state=${rec?.state ?? "unknown"})`);
}

async function controlSession(
  store: Store,
  id: string,
  action: "cancel" | "pause",
  config: AppConfig
): Promise<{ ok: boolean; detail: string }> {
  const rec = store.getSession(id);
  if (!rec) throw new Error(`session not found: ${id}`);
  const owner = store.externalOwner(id);
  if (owner) {
    const req = store.requestControl(id, action);
    const done = await store.waitForControl(req.id, 15_000);
    if (!done) {
      return { ok: false, detail: `owning supervisor (pid ${owner.pid}) did not answer within 15s; it may be hung — result NOT verified` };
    }
    return done.status === "done"
      ? { ok: true, detail: done.detail ?? "" }
      : { ok: false, detail: done.detail ?? `${action} failed in owning supervisor` };
  }
  // No live external owner: tear down any stray child the dead supervisor left
  // behind FIRST (verified), then apply the state through the same manager
  // methods used by the verified paths — their failures propagate.
  if (rec.detachPid && rec.detachPid !== process.pid && isPidAlive(rec.detachPid)) {
    const r = await killTreePid(rec.detachPid, 5_000);
    if (!r.killed) return { ok: false, detail: `previous child pid ${rec.detachPid} survived termination: ${r.detail}` };
    store.updateSession(id, { detachPid: undefined });
  }
  const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
  try {
    if (action === "cancel") await mgr.cancel(id, { source: "CLI cancel/stop command" });
    else await mgr.pause(id);
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
  const after = store.getSession(id);
  const expected = action === "cancel" ? "CANCELLED" : "PAUSED";
  if (after?.state !== expected) return { ok: false, detail: `state is ${after?.state ?? "unknown"}, expected ${expected}` };
  return { ok: true, detail: rec.detachPid ? "state persisted and stray child terminated" : "state persisted" };
}

/**
 * Program-level options (--config, --state-file, --auto-resume, --reopen-tui)
 * must work in ANY position: after a subcommand too (a detached child
 * re-executes with them appended). Hoist them to the front before parsing
 */
export function hoistGlobals(argv: string[]): string[] {
  // The bin entry passes the full process.argv (node + script first); keep
  // those two entries leading so commander's implicit slicing stays valid.
  const isExecPath = (a: string): boolean => /^[A-Za-z]:[\\/]/.test(a) || a === "node" || a === process.execPath;
  const pre = (argv.length >= 2 && isExecPath(argv[0]) && !argv[1].startsWith("-")) ? argv.slice(0, 2) : [];
  const user = argv.slice(pre.length);
  const globals: string[] = [];
  const rest: string[] = [];
  const globalFlags = new Set(["--config", "--state-file", "--auto-resume", "--reopen-tui", "--handoff-open-tui"]);
  const booleanGlobals = new Set(["--auto-resume", "--reopen-tui", "--handoff-open-tui"]);
  const beforeCommandOnly = new Set(["--config", "--state-file"]);
  let commandSeen = false;
  let providerShortcut = false;
  let i = 0;
  while (i < user.length) {
    const a = user[i]!;
    // A provider shortcut forwards everything after the provider name to that
    // provider, including its own `--config` flag. Limitless path globals go
    // before the provider name (e.g. `limitless --config c.json codex ...`).
    // Other commands (daemon run-internal, guardian) still hoist them.
    const keepProviderConfig = providerShortcut && beforeCommandOnly.has(a);
    if (globalFlags.has(a) && !keepProviderConfig) {
      globals.push(a);
      if (!booleanGlobals.has(a) && i + 1 < user.length) { globals.push(user[i + 1]!); i++; }
      i++;
      continue;
    }
    if (a === "--") { rest.push(...user.slice(i)); break; }
    rest.push(a);
    if (!commandSeen && !a.startsWith("-")) {
      commandSeen = true;
      providerShortcut = (PROVIDER_IDS as readonly string[]).includes(a);
    }
    i++;
  }
  return [...pre, ...globals, ...rest];
}

/** Program entrypoint used by bin/limitless.mjs. */
export async function main(argv: string[]): Promise<void> {
  const program = buildProgram();
  argv = hoistGlobals(argv);
  try {
    await program.parseAsync(argv);
  } catch (e) {
    // Friendly top-level errors: correction guidance over stack traces.
    const msg = e instanceof Error ? e.message : String(e);
    if (/option: --workspace/i.test(msg)) { console.error("Error: --workspace needs a directory path, e.g. limitless run --provider codex -w C:\\projects\\my-app"); }
    else if (/unknown command/i.test(msg)) { console.error(`Error: ${msg}\nTry: limitless --help (or limitless setup to get started)`); }
    else { console.error(`Error: ${msg}`); }
    process.exitCode = 1;
  }
}

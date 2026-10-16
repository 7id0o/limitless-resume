import { Command } from "commander";
import { spawnSync } from "node:child_process";
import { loadConfig, saveConfig, configTemplate, resolveHome, type AppConfig } from "../config/config.ts";
import { loadOrCreateStore } from "./bootstrap.ts";
import { SessionManager } from "../supervisor/manager.ts";
import { RealClock } from "../core/clock.ts";
import { StructuredLogger } from "../logging/logger.ts";
import { getAdapter, listAdapters, listTier2 } from "../providers/registry.ts";
import { runDashboard, type DashboardAction } from "../dashboard/dashboard.ts";
import { SessionSupervisor } from "../supervisor/sessionSupervisor.ts";
import { attachInteractiveAsync, type AttachResult } from "../supervisor/terminal.ts";
import type { ProviderId } from "../detect/rules.ts";

const PROVIDER_IDS = ["codex", "claude", "gemini"] as const;

function makeLogger(cfg: AppConfig): StructuredLogger {
  return new StructuredLogger({
    level: cfg.logging.level,
    file: resolveHome(cfg.logging.fileDir) + "/limitless.log",
    quiet: false,
  });
}

/** Await the interactive child's exit through the AttachResult surface. */
function awaitAttachExit(attach: AttachResult): Promise<{ code: number | null; signal: string | null }> {
  return new Promise(resolve => attach.onExit(resolve));
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("limitless")
    .description("Automatically resumes AI coding agents after their usage/rate limits reset — legitimately, safely, locally.")
    .version("0.1.0")
    .option("--state-file <path>", "SQLite state database path (overrides config)")
    .option("--config <path>", "config file to load")
    .option("--auto-resume", "enable automatic resumption for this invocation (explicit opt-in)");

  /* ---------------- run ---------------- */
  program
    .command("run")
    .description("launch a coding agent under supervision: limitless run --provider codex -- claude")
    .requiredOption("--provider <id>", "codex | claude | gemini")
    .option("-w, --workspace <dir>", "working directory (default: cwd)")
    .option("-p, --prompt <text>", "initial task instructions for the agent")
    .option("--headless", "non-interactive execution (default: interactive TUI)")
    .option("--detach", "keep supervising in the background after this terminal closes")
    .option("--budget-ms <n>", "unattended runtime budget in ms", Number)
    .option("--detached-internal", "internal flag used by detach re-exec", false)
    .argument("[agentargs...]", "extra arguments forwarded to the provider CLI")
    .action(async (agentArgs: string[], cmdOpts: Record<string, unknown>) => {
      const load = loadConfig((cmdOpts as { config?: string }).config);
      const config: AppConfig = load.config;
      if (program.opts().autoResume || (cmdOpts as { detachedInternal?: boolean }).detachedInternal) {
        config.autoResume = true;
      }
      const provider = String(cmdOpts.provider) as ProviderId;
      if (!PROVIDER_IDS.includes(provider)) {
        console.error(`unknown provider "${provider}". Supported: ${PROVIDER_IDS.join(", ")}`);
        process.exitCode = 1;
        return;
      }
      const workspace = String(cmdOpts.workspace ?? process.cwd());
      const prompt = cmdOpts.prompt as string | undefined;
      const interactive = !cmdOpts.headless;
      const spec = {
        provider, workspace, prompt,
        interactive,
        adapterArgs: agentArgs ?? [],
        budgetMs: ((cmdOpts.budgetMs as number) || undefined),
      };

      if (cmdOpts.detach && !(cmdOpts as { detachedInternal?: boolean }).detachedInternal) {
        const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
        const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
        const { pid, logFile } = mgr.detachRun(spec);
        store.close();
        console.error(`Detached: supervisor pid ${pid}, logs: ${logFile}`);
        console.error("Inspect: limitless sessions");
        return;
      }

      const log = makeLogger(config);
      const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile);
      const mgr = new SessionManager(config, store, new RealClock(), log);

      if (interactive) {
        const adapter = getAdapter(provider);
        const probe = await adapter.probe(config.providers[provider]?.bin);
        const session = store.createSession({
          provider,
          providerVersion: probe.version,
          displayName: adapter.displayName,
          workspace,
          taskRef: prompt?.slice(0, 80),
          logPath: undefined,
        });
        console.error(`Launching ${adapter.displayName}${probe.version ? ` (${probe.version})` : ""} — supervising session ${session.id.slice(0, 8)}`);
        const specFull = adapter.launch({
          workspace, prompt, mode: "interactive",
          adapterArgs: agentArgs ?? [], binOverride: config.providers[provider]?.bin,
        });
        process.stderr.write(`(command: ${specFull.argv.join(" ")} in ${workspace})\n\n`);
        const attach = await attachInteractiveAsync(specFull, log);
        // ONE child process serves both the user's terminal and the supervisor.
        const sup = new SessionSupervisor(mgr.ctxFor(provider, true), session);
        sup.session = store.getSession(session.id)!;
        sup.session.workspace = workspace;
        await sup.startWithAttach(attach);
        const exit = await awaitAttachExit(attach);
        attach.cleanup();
        console.error(`\nagent exited (code ${exit.code}${exit.signal ? `, signal ${exit.signal}` : ""}); state persisted in ${store.file}`);
        store.close();
        return;
      }

      // Headless run: supervisor manages the child and its wake timers.
      await mgr.run(spec);
      console.error("Headless supervision running. Ctrl+C to stop (state is persisted; sessions recover on restart).");
      await new Promise(() => { /* run until signal */ });
    });

  /* ---------------- control commands ---------------- */
  program.command("sessions").description("list persisted sessions").action(() => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const rows = store.findSessions();
    if (rows.length === 0) { console.log("no sessions"); return; }
    for (const s of rows) {
      console.log(`${s.id.slice(0, 8)}  ${s.provider.padEnd(7)} ${s.state.padEnd(20)} ${s.sessionRef ? `ref=${s.sessionRef.slice(0, 12)} ` : ""}${s.workspace}`);
    }
    store.close();
  });

  program.command("status [id]").description("show status of one or all sessions").action((id?: string) => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const rows = id ? store.findSessions().filter(s => s.id.startsWith(id)) : store.findSessions();
    if (rows.length === 0) { console.log("no matching sessions"); return; }
    for (const s of rows) {
      console.log(`${s.id}
  provider:    ${s.displayName} (${s.provider}${s.providerVersion ? ` ${s.providerVersion}` : ""})
  workspace:   ${s.workspace}
  state:       ${s.state}${s.stateReason ? ` — ${s.stateReason}` : ""}
  session ref: ${s.sessionRef ?? "(none yet)"}
  reset:       ${s.resetAtMs ? new Date(s.resetAtMs).toISOString() : "—"}${s.resetBasis ? ` (${s.resetBasis})` : ""}
  next wake:   ${s.nextWakeAtMs ? new Date(s.nextWakeAtMs).toISOString() : "—"}
  retries:     ${s.retryCount} (windows used: ${s.usageWindow})
  last error:  ${s.lastError ?? "—"}
  resume op:   ${s.resumeOpId ? `${s.resumeOpId} (${s.resumeOpState})` : "—"}`);
    }
    store.close();
  });

  program.command("pause <id>").description("pause supervision (wake timer cancelled)").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
    await mgr.pause(findSessionId(store, id));
    store.close();
    console.error(`paused ${id}`);
  });

  program.command("resume <id>").description("manually resume supervision now").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const sid = findSessionId(store, id);
    const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
    await mgr.resumeManual(sid);
    store.close();
    console.error(`resumed ${id}`);
  });

  program.command("cancel <id>").description("cancel a session permanently").action(async (id: string) => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const mgr = new SessionManager(config, store, new RealClock(), makeLogger(config));
    await mgr.cancel(findSessionId(store, id));
    store.close();
    console.error(`cancelled ${id}`);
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

  /* ---------------- dashboard / doctor ---------------- */
  program.command("dashboard").description("interactive terminal dashboard").action(async () => {
    const { config } = loadConfig(program.opts().config);
    const store = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    const actions: DashboardAction[] = [
      { key: "p", label: "pause", run: async id => { await new SessionManager(config, store, new RealClock(), makeLogger(config)).pause(id); } },
      { key: "r", label: "resume", run: async id => { await new SessionManager(config, store, new RealClock(), makeLogger(config)).resumeManual(id); } },
      { key: "c", label: "cancel", run: async id => { await new SessionManager(config, store, new RealClock(), makeLogger(config)).cancel(id); } },
      { key: "l", label: "logs", run: id => { for (const e of store.eventsFor(id, 12)) console.log(`${new Date(e.atMs).toISOString()} ${e.kind} ${e.summary}`); } },
      { key: "d", label: "diagnostics", run: id => console.log(JSON.stringify(store.getSession(id), null, 2)) },
    ];
    await runDashboard(() => store.findSessions(), actions);
    store.close();
  });

  program.command("doctor").description("check environment, provider CLIs and state database").action(async () => {
    const { config } = loadConfig(program.opts().config);
    for (const a of listAdapters()) {
      const p = await a.probe(config.providers[a.id]?.bin);
      console.log(`${a.displayName.padEnd(22)} ${p.available ? `OK ${p.version ?? "?"}${p.version !== a.verifiedAgainstVersion ? ` (verified against ${a.verifiedAgainstVersion})` : ""}` : `NOT FOUND — ${p.detail ?? ""}`}`);
    }
    for (const t of listTier2()) {
      console.log(`${t.displayName.padEnd(22)} ${t.status.toUpperCase()} — ${t.reason}`);
    }
    const st = loadOrCreateStore(program.opts().stateFile ?? config.stateFile, true);
    console.log(`state db: ${st.file} (${st.findSessions().length} sessions)`);
    st.close();
  });

  program.command("providers").description("supported providers and verified capabilities").action(() => {
    for (const a of listAdapters()) {
      console.log(`${a.displayName} [${a.id}] tier1, verified against ${a.verifiedAgainstVersion}`);
      console.log(`  capabilities: ${JSON.stringify(a.capabilities)}`);
    }
    for (const t of listTier2()) {
      console.log(`${t.displayName} [${t.id}] tier2 ${t.status} — ${t.reason}`);
    }
  });

  /* ---------------- config ---------------- */
  const cfgCmd = program.command("config").description("configuration lifecycle");
  cfgCmd.command("init [path]").description("write a default config file").action((path?: string) => {
    const p = saveConfig(JSON.parse(configTemplate()) as AppConfig, path);
    console.error(`wrote ${p} — set autoResume=true to opt in (or pass --auto-resume)`);
  });
  cfgCmd.command("show").description("print effective config").action(() => {
    const { config, path } = loadConfig(program.opts().config);
    console.log(`# ${path}`);
    console.log(JSON.stringify(config, null, 2));
  });

  /* ---------------- test ---------------- */
  program.command("test")
    .description("run the built-in mock e2e suite (no real quota used)")
    .option("--mock", "use built-in simulated providers", true)
    .action(() => {
      console.error("running mock e2e suite via vitest…");
      const r = spawnSync("npx", ["vitest", "run", "tests"], { stdio: "inherit", shell: process.platform === "win32" });
      process.exitCode = r.status ?? 1;
    });

  return program;
}

function findSessionId(store: { findSessions(): Array<{ id: string }> }, prefix: string): string {
  if (prefix.length >= 36) return prefix;
  const hit = store.findSessions().find(s => s.id.startsWith(prefix));
  if (!hit) throw new Error(`session not found for prefix: ${prefix}`);
  return hit.id;
}

/** Program entrypoint used by bin/limitless.mjs. */
export async function main(argv: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(argv);
}

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/global-setup.ts"],
    include: ["tests/**/*.test.ts"],
    testTimeout: 60_000,
    // Hooks rebuild the compiled bundle. On a busy Windows host that can take
    // longer than 30 s without any product defect.
    hookTimeout: 90_000,
    pool: "forks",
    // The E2E suites each spawn real PTYs, CLI children, daemons and SQLite
    // writers. Running one file per core starves timers and produces timeout
    // flakes unrelated to product behavior; cap concurrency so the gate is
    // reproducible on large workstations and small CI runners alike. Four
    // workers still produced ConPTY hook timeouts on a 12-core Windows host
    // with several terminal windows open; two is the stable bound.
    maxWorkers: 2,
    env: { NODE_SQLITE_WARN: "0" },
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
    env: { NODE_SQLITE_WARN: "0" },
  },
});

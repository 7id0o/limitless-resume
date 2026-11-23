import { ensureDistBuilt } from "./e2e/helpers.ts";

/**
 * E2E workers spawn `bin/limitless.mjs`, which imports `dist`. Building from a
 * worker raced other workers' CLI children and could expose a half-written
 * entry point ("main is not a function"). Finish the build before any test
 * file starts.
 */
export default async function setup(): Promise<void> {
  await ensureDistBuilt();
}

#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

// Prefer compiled output.
const distEntry = join(here, "..", "dist", "cli", "index.js");
if (!existsSync(distEntry) || !statSync(distEntry).isFile()) {
  console.error("limitless: dist not built. Run `npm run build` first.");
  process.exit(1);
}

try {
  const { main } = await import(pathToFileURL(distEntry).href);
  await main(process.argv);
} catch (e) {
  console.error("limitless: fatal error:", e && e.message ? e.message : e);
  if (process.env.DEBUG) console.error(e);
  process.exitCode = 1;
}

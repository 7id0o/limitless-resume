import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * The installed shell used to open `about:blank` (a black window) when the
 * Start Menu launched it without a dashboard URL. It now shows a local page
 * that names the command, and a second launch navigates the open window.
 */
describe("desktop shell fallback", () => {
  const root = new URL("../../", import.meta.url);
  const shell = readFileSync(new URL("ui/shell.html", root), "utf8");
  const mainRs = readFileSync(new URL("desktop/tauri/src-tauri/src/main.rs", root), "utf8");

  it("tells the user to run the launcher command", () => {
    expect(shell).toContain("No dashboard yet");
    expect(shell).toContain("limitless ui");
  });

  it("uses a linked stylesheet, because the CSP blocks inline styles", () => {
    expect(shell).toContain('href="shell.css"');
    expect(shell).not.toMatch(/\sstyle="/);
  });

  it("opens the fallback page instead of about:blank when it has no URL", () => {
    expect(mainRs).toContain('WebviewUrl::App("shell.html".into())');
    expect(mainRs).not.toContain('"about:blank"');
  });

  it("navigates the open window when a second launch passes a URL", () => {
    expect(mainRs).toContain("w.navigate(url)");
  });
});

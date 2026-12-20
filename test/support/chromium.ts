// Finds a Chromium for headless browser tests on Linux and macOS, so a fresh clone needs no setup step.
// Explicit overrides win. On macOS Chrome's updater can keep the test pipes open after Chrome exits.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SYSTEM = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

function playwrightCache(): string | undefined {
  const caches = [join(homedir(), ".cache/ms-playwright"), join(homedir(), "Library/Caches/ms-playwright")];
  for (const cache of caches) {
    if (!existsSync(cache)) continue;
    const shells = readdirSync(cache)
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const dir of shells)
      for (const sub of readdirSync(join(cache, dir))) {
        const bin = join(cache, dir, sub, "chrome-headless-shell");
        if (existsSync(bin)) return bin;
      }
  }
  return undefined;
}

/** An executable path for `chromium.launch`, or undefined to let Playwright use its own download. */
export function chromiumExecutable(env = process.env): string | undefined {
  if (env.CHROMIUM_EXECUTABLE) return env.CHROMIUM_EXECUTABLE;
  const system = SYSTEM.find((p) => existsSync(p));
  return process.platform === "darwin" ? playwrightCache() ?? system : system ?? playwrightCache();
}

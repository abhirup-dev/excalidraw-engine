// Build identity of this engine: package version, git commit and process start time. Reported by /v2/health and
// `excalidraw canvas status` so every client can tell which engine build it talks to.
import { settings } from "./config.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** Short commit sha of the checkout the engine runs from; `AGENT_BOARDS_GIT` overrides (release installs). */
function gitSha(): string {
  if (settings.git) return settings.git;
  try {
    return readFileSync(join(root, "REVISION"), "utf8").trim();
  } catch {
    // A source checkout gets its identity from git.
  }
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: root, stderr: "ignore" });
    const sha = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    if (!sha) return "unknown";
    const dirty = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=no"], {
      cwd: root,
      stderr: "ignore",
    });
    return dirty.exitCode === 0 && dirty.stdout.toString().trim() ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

export interface BuildInfo {
  readonly version: string;
  readonly git: string;
  readonly startedAt: string;
}

export const BUILD: BuildInfo = Object.freeze({
  version: packageVersion(),
  git: gitSha(),
  startedAt: new Date().toISOString(),
});

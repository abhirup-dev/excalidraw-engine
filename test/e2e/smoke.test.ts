// Runs the browser smoke (test/e2e/smoke.ts) in strict restart mode inside `bun test`, so it can't rot. It is
// self-contained (own engine on a free port, temp state, fixture board) and takes about 6 s.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("browser smoke: viewer, live REST edits, restart recovery, no console errors", () => {
  const out = mkdtempSync(join(tmpdir(), "boards-e2e-out-"));
  try {
    const run = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "smoke.ts"), "--restart", "--strict", "--out", out],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = run.stdout.toString() + run.stderr.toString();
    if (run.exitCode !== 0) console.error(output);
    expect(output).toContain("[smoke] ALL PASSED");
    expect(run.exitCode).toBe(0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 90_000);

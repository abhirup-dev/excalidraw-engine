import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");

test("release.sh stamps package.json before archiving and building agent-boards-bridge.js from stage", () => {
  const script = readFileSync(join(repoRoot, "scripts/release.sh"), "utf8");
  const stampIndex = script.indexOf('p.version=process.argv[1]');
  const tarIndex = script.indexOf('tar -C "$stage" -czf "$out/agent-boards-$tag.tar.gz"');
  const buildIndex = script.indexOf(
    '(cd "$stage" && bun build src/excalidrawz/entry.ts --target browser --format iife --outfile "$out/agent-boards-bridge.js")',
  );
  expect(stampIndex).toBeGreaterThan(-1);
  expect(tarIndex).toBeGreaterThan(stampIndex);
  expect(buildIndex).toBeGreaterThan(tarIndex);
});

test("staged bridge build embeds the stamped release version and rebuilds byte-identically", () => {
  const root = mkdtempSync(join(tmpdir(), "release-version-"));
  const releaseVersion = "9.8.7-stamp.1";
  const stageA = join(root, "stage-a");
  const stageB = join(root, "stage-b");
  const outA = join(root, "bridge-a.js");
  const outB = join(root, "bridge-b.js");

  const prepareStage = (dest: string) => {
    cpSync(join(repoRoot, "src"), join(dest, "src"), { recursive: true });
    cpSync(join(repoRoot, "client"), join(dest, "client"), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    manifest.version = releaseVersion;
    writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2));
    symlinkSync(join(repoRoot, "node_modules"), join(dest, "node_modules"));
  };

  try {
    prepareStage(stageA);
    prepareStage(stageB);

    const build = (cwd: string, outfile: string) => {
      const proc = Bun.spawnSync(
        ["bun", "build", "src/excalidrawz/entry.ts", "--target", "browser", "--format", "iife", "--outfile", outfile],
        { cwd, stderr: "pipe", stdout: "pipe" },
      );
      if (proc.exitCode !== 0) {
        throw new Error(`bun build failed: ${proc.stderr.toString()}`);
      }
      return readFileSync(outfile, "utf8");
    };

    const bundleA = build(stageA, outA);
    const bundleB = build(stageB, outB);

    expect(bundleA).toContain(`"${releaseVersion}"`);
    expect(bundleA).not.toContain('"0.2.0-dev"');
    expect(bundleB).toBe(bundleA);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the public comment panel can be imported without a browser", async () => {
  const result = Bun.spawnSync([process.execPath, "-e", 'await import("./client/annotations/comment-panel.ts")'], {
    cwd: repoRoot,
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

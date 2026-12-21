// Tests never touch the user's real state (eng-2xt.3.26): the preload roots everything an engine would default to
// under a temp dir, and every test that spawns an engine does it through test/support/engine-process.ts.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { Glob } from "bun";
import { configPath, loadConfig } from "../src/config.ts";

test("the preload points config, state, store, links, logs and listen away from the user's own", () => {
  const config = loadConfig();
  for (const path of [
    configPath(),
    config.stateDir,
    config.storeDir,
    config.linksDb,
    config.logsDir,
    config.boardsDir,
  ]) {
    expect(path.startsWith(tmpdir())).toBe(true);
  }
  expect(config.listen).toEqual(["127.0.0.1"]);
});

test("every test that spawns an engine uses the shared helper", async () => {
  const offenders: string[] = [];
  for await (const file of new Glob("test/**/*.ts").scan(".")) {
    if (file.endsWith("support/engine-process.ts") || file.endsWith("hermetic.test.ts")) continue;
    const text = await Bun.file(file).text();
    const spawnsEngine = /Bun\.spawn(Sync)?\(\s*\[[^\]]*(sidecar\/main\.ts|cli\/board\.ts",\s*"daemon",\s*"run")/s.test(text);
    if (spawnsEngine && !text.includes("support/engine-process.ts")) offenders.push(file);
  }
  expect(offenders).toEqual([]);
});

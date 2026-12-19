import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import pkg from "../package.json";

test("the public engine entry points resolve and private storage does not", async () => {
  for (const [key, path] of Object.entries(pkg.exports)) {
    const spec = pkg.name + key.slice(1);
    expect(existsSync(resolve(path))).toBe(true);
    expect(Bun.resolveSync(spec, import.meta.dir)).toBe(resolve(path));
  }
  expect(() => Bun.resolveSync(pkg.name + "/core/store.ts", import.meta.dir)).toThrow();
  expect((await import("@abhirup-dev/excalidraw-engine")).PROTOCOL_VERSION).toBe(2);
  expect((await import("@abhirup-dev/excalidraw-engine/cli")).runBoard).toBeFunction();
  expect((await import("@abhirup-dev/excalidraw-engine/session")).Session).toBeFunction();
  expect((await import("@abhirup-dev/excalidraw-engine/board/media.ts")).attachment).toBeFunction();
});

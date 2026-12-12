import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchFile, target } from "../cli/excalidraw.ts";

test("board selection is explicit outside Herdr and never falls back to a shared default", () => {
  const env = { HC_TERMINAL_ID: "t34", CANVAS_SIDECAR_PORT: "3313" };
  expect(target(["canvas", "open", "--board", "my-board"], env)).toEqual({
    argv: ["open"],
    board: "my-board",
    port: 3313,
  });
  expect(target(["describe"], env).board).toBe("t34");
  expect(target(["describe"], {}).board).toBeUndefined();
  for (const name of ["../oops", "x/y", "--board", "", "bad name"])
    expect(() => target(["open", "--board", name], env)).toThrow();
  expect(() => target(["open", "--board=x", "--board=y"], env)).toThrow();
});
test("launch references are empty and never overwrite an edited file", () => {
  const root = mkdtempSync(join(tmpdir(), "board-link-"));
  const path = launchFile(root, 3077, "t34");
  expect(launchFile(root, 3077, "t34")).toBe(path);
  expect(JSON.parse(readFileSync(path, "utf8")).elements).toEqual([]);
  writeFileSync(path, "changed");
  expect(() => launchFile(root, 3077, "t34")).toThrow();
  expect(readFileSync(path, "utf8")).toBe("changed");
});

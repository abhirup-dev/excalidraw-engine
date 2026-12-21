// The canonical core and the protocol stand alone (eng-2xt.3.27): nothing src/core or src/protocol imports, directly
// or through another module, comes from the board model, the sidecar, the clients or any
// other HTTP code, and no module they reach handles HTTP requests itself.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Glob } from "bun";

const ROOT = resolve(import.meta.dir, "..");
const FORBIDDEN = ["src/board/", "src/sidecar/", "src/canvas/", "src/daemon/", "src/sharing/", "client/"];
const HTTP = /\bnew Response\(|\bResponse\.json\(|\bBun\.serve\(|\(req: Request\)/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;

/** The repo files `file` imports by relative path (type-only imports included). */
function imports(file: string, text: string): string[] {
  const out: string[] = [];
  for (const [, spec] of text.matchAll(SPECIFIER)) {
    if (!spec?.startsWith(".")) continue;
    const target = resolve(dirname(file), spec);
    out.push(existsSync(target) ? target : target.replace(/\.js$/, ".ts"));
  }
  return out;
}

test("src/core and src/protocol reach nothing from the board model, sidecar or HTTP code", async () => {
  const queue: string[] = [];
  for (const dir of ["src/core", "src/protocol"])
    for await (const f of new Glob("**/*.{ts,mjs}").scan(join(ROOT, dir))) queue.push(join(ROOT, dir, f));
  const seen = new Map<string, string>(queue.map((f) => [f, "(root)"]));
  const offenders: string[] = [];
  while (queue.length) {
    const file = queue.shift() as string;
    const rel = relative(ROOT, file);
    const text = await Bun.file(file).text();
    if (FORBIDDEN.some((p) => rel.startsWith(p))) offenders.push(`${rel} (imported by ${seen.get(file)})`);
    else if (HTTP.test(text)) offenders.push(`${rel} handles HTTP (imported by ${seen.get(file)})`);
    for (const target of imports(file, text)) {
      if (seen.has(target)) continue;
      seen.set(target, rel);
      queue.push(target);
    }
  }
  expect(offenders).toEqual([]);
  // The walk did follow imports out of core (log, config), so an empty list means something.
  expect([...seen.keys()].some((f) => relative(ROOT, f) === "src/config.ts")).toBe(true);
});

test("the shared browser SDK bundles without the viewer or a second editor", async () => {
  const { name } = await Bun.file(join(ROOT, "package.json")).json();
  const entries = ["web-board", "navigation", "fit", "discussion", "native-bridge", "snapshot-cache", "unknown-elements"];
  const build = await Bun.build({
    entrypoints: entries.map((key) => Bun.resolveSync(name + "/" + key, ROOT)),
    target: "browser",
    metafile: true,
    splitting: true,
  });
  if (!build.metafile) throw new Error("Missing SDK bundle metadata");
  const inputs = Object.keys(build.metafile.inputs).map((path) => path.replaceAll("\\", "/"));
  expect(inputs.some((path) => path.endsWith("session.ts"))).toBe(true);
  expect(inputs.filter((path) => /(^|\/)(mobile|react|react-dom|@capacitor|@excalidraw)\//.test(path))).toEqual([]);
});

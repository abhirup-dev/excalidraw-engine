import { cp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";

process.chdir(import.meta.dir);
const outdir = process.env.BOARDS_BUILD_DIR || "dist";
const native = process.argv.includes("--native");
const CHUNK = /^chunk-[0-9a-z]{8}\.js$/;
const STALE = /^(?:viewer\.(?:js|css)\.gz(?:\.tmp)?|chunk-[0-9a-z]{8}\.js(?:\.gz(?:\.tmp)?)?)$/;

await mkdir(outdir, { recursive: true });
// Never leave stale chunks or a previous build's compressed copies alongside a new bundle.
for (const entry of await readdir(outdir)) {
  if (STALE.test(entry)) await rm(join(outdir, entry), { force: true });
}

const result = await Bun.build({
  entrypoints: ["viewer.tsx"],
  outdir,
  target: "browser",
  ...(native
    ? {}
    : {
        format: "esm",
        splitting: true,
        naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]", asset: "[name].[ext]" },
      }),
  conditions: ["production"],
  define: {
    __ANDROID_HTTP_HOSTS__: JSON.stringify(native ? [
      process.env.BOARDS_ANDROID_PUBLIC === "1" ? "ts.net" : process.env.BOARDS_ANDROID_TAILNET_SUFFIX,
      process.env.BOARDS_ANDROID_EMULATOR_ALIAS === "1" && "10.0.2.2",
    ].filter(Boolean) : null),
    "process.env.AGENT_BOARDS_RELEASE_VERSION": JSON.stringify(process.env.AGENT_BOARDS_RELEASE_VERSION ?? ""),
    "process.env.NODE_ENV": '"production"',
  },
  minify: true,
});
if (!result.success) throw new AggregateError(result.logs);
if (!native) {
  const assets = ["viewer.js", "viewer.css"];
  for (const output of result.outputs) {
    if (output.kind !== "chunk") continue;
    const name = basename(output.path);
    if (!CHUNK.test(name) || output.hash !== name.slice(6, -3)) {
      throw new Error(`Unexpected chunk filename: ${name}`);
    }
    assets.push(name);
  }
  for (const asset of assets) {
    const path = join(outdir, asset);
    await Bun.write(path + ".gz.tmp", Bun.gzipSync(await Bun.file(path).bytes(), { level: 9 }));
    await rename(path + ".gz.tmp", path + ".gz");
  }
}
await cp("index.html", join(outdir, "index.html"));
await cp("node_modules/@excalidraw/excalidraw/dist/prod/fonts", join(outdir, "fonts"), { recursive: true });

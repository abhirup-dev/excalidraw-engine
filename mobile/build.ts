import { cp, mkdir, rename, rm } from "node:fs/promises";
process.chdir(import.meta.dir);
const outdir = process.env.BOARDS_BUILD_DIR || "dist";
await mkdir(outdir, { recursive: true });

const assets = ["viewer.js", "viewer.css"];
// Never leave a previous build's compressed copy alongside a new bundle.
for (const asset of assets) await rm(outdir + "/" + asset + ".gz", { force: true });

const result = await Bun.build({
  entrypoints: ["viewer.tsx"],
  outdir,
  target: "browser",
  conditions: ["production"],
  define: { "process.env.AGENT_BOARDS_RELEASE_VERSION": JSON.stringify(process.env.AGENT_BOARDS_RELEASE_VERSION??""), "process.env.NODE_ENV": '"production"' },
  minify: true,
});
if (!result.success) throw new AggregateError(result.logs);
if (!process.argv.includes("--native")) {
  for (const asset of assets) {
    const path = outdir + "/" + asset;
    await Bun.write(path + ".gz.tmp", Bun.gzipSync(await Bun.file(path).bytes(), { level: 9 }));
    await rename(path + ".gz.tmp", path + ".gz");
  }
}
await cp("index.html", outdir + "/index.html");
await cp("node_modules/@excalidraw/excalidraw/dist/prod/fonts", outdir + "/fonts", { recursive: true });

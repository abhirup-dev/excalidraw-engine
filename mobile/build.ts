import { cp, mkdir } from "node:fs/promises";
process.chdir(import.meta.dir);
const outdir = process.env.BOARDS_BUILD_DIR || "dist";
await mkdir(outdir, { recursive: true });

const result = await Bun.build({
  entrypoints: ["viewer.tsx"],
  outdir,
  target: "browser",
  conditions: ["production"],
  define: { "process.env.AGENT_BOARDS_RELEASE_VERSION": JSON.stringify(process.env.AGENT_BOARDS_RELEASE_VERSION??""), "process.env.NODE_ENV": '"production"' },
  minify: true,
});
if (!result.success) throw new AggregateError(result.logs);
await cp("index.html", outdir + "/index.html");
await cp("node_modules/@excalidraw/excalidraw/dist/prod/fonts", outdir + "/fonts", { recursive: true });

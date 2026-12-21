import { isBoardId } from "../src/protocol/elements.ts";

// T3 renders attachments in an opaque sandbox. Pack the editor and scene together
// so edits don't require a network origin, cookies or browser storage.
export async function editableBoard(name: string, scene: { elements: unknown[]; files?: object }, live?: { socketUrl: string; key: string }) {
  if (!isBoardId(name) || !Array.isArray(scene.elements)) throw new Error("Expected a board ID and scene");
  const socket = live && new URL(live.socketUrl);
  if (socket && (!["ws:", "wss:"].includes(socket.protocol) || !/^[a-zA-Z0-9.-]+$/.test(socket.hostname)))
    throw new Error("Expected a WebSocket engine URL");
  const connect = socket ? socket.origin + " " + socket.origin.replace(/^ws/, "http") : "'none'";
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + "/inline.tsx"],
    target: "browser",
    format: "iife",
    conditions: ["production"],
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!bundle.success) throw new AggregateError(bundle.logs);
  const source = (ext: string) => bundle.outputs.find(f => f.path.endsWith(ext))!.text();
  const js = await source(".js");
  const fonts: Record<string, string> = {};
  for (const path of ["Virgil/Virgil-Regular", "Cascadia/CascadiaCode-Regular"]) {
    const font = "fonts/" + path + ".woff2";
    const bytes = await Bun.file(import.meta.dir + "/node_modules/@excalidraw/excalidraw/dist/prod/" + font).bytes();
    fonts[path.split("/")[0]] = "data:font/woff2;base64," + Buffer.from(bytes).toString("base64");
  }
  const css = (await source(".css")).replace(/(?<![a-zA-Z0-9+/])([0-9.]+)[sld]?vh\b/g, (_, v) => Math.round(Number(v) * 5.7) + "px");
  const data = JSON.stringify({ elements: scene.elements, files: scene.files, live: live && { ...live, board: name } }).replaceAll("<", "\\u003c");
  const packed = Buffer.from(Bun.gzipSync("window.inlineBoardFonts=" + JSON.stringify(fonts) + ";"+ js, {level: 9})).toString("base64");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src ${connect}; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src blob:">
<title>${name}</title><style>${css}
body{margin:0;color:var(--foreground,CanvasText)}
#mount .excalidraw{--island-bg-color:var(--card,Canvas);--color-surface-low:var(--secondary,ButtonFace);--text-primary-color:var(--foreground,CanvasText)}
#mount{position:relative;height:570px;overflow:hidden;isolation:isolate;touch-action:none;border-radius:var(--radius,10px)}
#tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;font:13px var(--font-sans,system-ui)}
#tools span{flex:1 1 80px;color:var(--muted-foreground,inherit)}
#tools button{cursor:pointer;border:1px solid var(--border,#8887);border-radius:7px;background:var(--secondary,transparent);color:inherit;padding:6px 11px;font:inherit}
#tools button:hover{background:var(--accent,#9993)}
</style></head><body>
<div id="tools"><span id="state">${live ? "Connecting…" : "Local copy · save before closing"}</span>
<button id="local" ${live ? "" : "hidden"}>Work locally</button><button id="fit">Fit</button><button id="save">Save copy</button><button id="lock" disabled>Unlock to edit</button></div>
<div id="mount">Loading editor…</div><script type="application/json" id="scene">${data}</script>
<script type="module">
const bytes=Uint8Array.from(atob("${packed}"),c=>c.charCodeAt(0));
const code=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
const script=document.createElement("script");
script.type="module";script.textContent=code;
document.body.appendChild(script);
</script></body></html>`;
}

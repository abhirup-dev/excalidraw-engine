import { parseBoardPath } from "./board-address.ts";

/** Standalone HTML for hosts that may block frames or have no route to the engine. */
export function boardEmbed(boardUrl: string, poster: string, mode: "view" | "edit" = "view") {
  const link = parseBoardPath(boardUrl);
  if (!link || !/^data:image\/(?:png|webp|jpeg);base64,[a-zA-Z0-9+/]+=*$/.test(poster))
    throw new Error("Expected a board link and a base64 PNG, WebP or JPEG capture");
  const origin = new URL(link.url).origin;
  const frameUrl = origin + "/embed/" + link.board + (mode === "edit" ? "?mode=edit" : "");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${link.board}</title>
<style>
body{margin:0;color-scheme:light dark;font:13px system-ui,sans-serif}
main{height:clamp(360px,72vw,720px);position:relative}
section{height:100%;display:flex;flex-direction:column}
nav{display:flex;align-items:center;gap:12px;padding:6px 0}
strong{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button,a{font:inherit;color:inherit;cursor:pointer}
div{overflow:auto;flex:1;text-align:center;overscroll-behavior:contain}
img{height:100%;vertical-align:top;cursor:zoom-in}
img.zoom{width:max(100%,1000px);height:auto;cursor:zoom-out}
iframe{border:0;width:100%;height:100%;position:absolute;inset:0;visibility:hidden}
.live section{display:none}.live iframe{visibility:visible}
</style></head><body>
<main><section>
<nav><strong>${link.board}</strong>Snapshot<button type="button">Zoom in</button>
<a href="${link.url}" target="_blank" rel="noopener noreferrer">Open board ↗</a></nav>
<div><img alt="Board capture of ${link.board}" src="${poster}"></div></section>
<iframe title="Live board ${link.board}" referrerpolicy="no-referrer"></iframe></main>
<script>
const image=document.querySelector("img"), button=document.querySelector("button");
button.onclick=image.onclick=()=>{button.textContent=image.classList.toggle("zoom")?"Fit":"Zoom in"};
const frame=document.querySelector("iframe");
window.addEventListener("message",event=>{
  if(event.source===frame.contentWindow && event.origin==="${origin}" && event.data?.type==="agent-board-ready")
    document.querySelector("main").classList.add("live");
});
frame.src="${frameUrl}";
</script></body></html>`;
}

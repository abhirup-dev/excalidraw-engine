import {boardLink} from "./board-link";
const result=await Bun.build({entrypoints:['atlas.tsx'],target:'browser',format:'iife',conditions:['production'],minify:true,define:{'process.env.TEST_READER':process.env.TEST_READER?'true':'false','process.env.NODE_ENV':'"production"'}});
if(!result.success)throw result.logs[0];
const content=async ext=>await result.outputs.find(f=>f.path.endsWith(ext)).text();
let js=await content('.js');
const font=Buffer.from(await Bun.file('node_modules/@excalidraw/excalidraw/dist/prod/fonts/Virgil/Virgil-Regular.woff2').arrayBuffer()).toString("base64");
js=js.replaceAll('./fonts/Virgil/Virgil-Regular.woff2','data:font/woff2;base64,'+font);
const css=(await content(".css")).replace(/([0-9.]+)[sld]?vh/g,(_,v)=>Math.round(v*6.12)+"px");
const data=JSON.stringify((await boardLink()).url).replaceAll('<','\\u003c');
const packed=Buffer.from(Bun.gzipSync(js,{level:9})).toString("base64");
const html=`<!doctype html><html><head><meta charset=utf-8><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
${await Bun.file("embed.css").text()}
</style></head><body>
<div id="stage">
  <div id="mount" inert></div><div id="wait"></div>
  <div id="tools">
    <label><span id="dot"></span><select id="jump" aria-label="Jump to diagram"><option value="0">01   Seven layers</option><option value="1">02   Encapsulation</option><option value="2">03   HTTPS sequence</option><option value="3">04   Routing</option><option value="4">05   Request timing</option><option value="5">06   Image gallery</option><option value="6">07   IPv4 and TCP bits</option><option value="7">08   256-device network</option><option value="8">09   Traffic heatmap</option><option value="9">10   TCP recovery</option><option value="10">11   Troubleshooting</option><option value="11">12   Overhead</option><option value="-1">Whole board</option></select><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></label>
    <button id="mode" hidden>Edit</button>
    <details><summary aria-label="Board options"><svg viewBox="0 0 24 24" style="stroke-width:4"><path d="M4 12h.01M12 12h.01M20 12h.01"/></svg></summary>
      <div id="options"><span role="status" id="state">Connecting…</span><button id="fit">Fit whole board</button><button id="compact" aria-pressed="false">Compact height</button><button id="save">Export drawing</button></div>
    </details>
  </div>
</div><script type="application/json" id="scene">${data}</script><script>
(async()=>{const binary=Uint8Array.from(atob("${packed}"),c=>c.charCodeAt(0));const text=await new Response(new Blob([binary]).stream().pipeThrough(new DecompressionStream('gzip'))).text();const script=document.createElement('script');script.type="module";script.textContent=text;document.body.appendChild(script)})().catch(console.error);
</script></body></html>`;
await Bun.write("atlas.html",html);
if(false)await Bun.write('test.html',html.replace('<body>','<body><div id="verify"></div>'));
console.log(html.length);

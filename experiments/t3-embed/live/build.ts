import {boardLink} from "./board-link";
const result=await Bun.build({entrypoints:['scene.tsx'],target:'browser',format:'iife',conditions:['production'],minify:true,define:{'process.env.NODE_ENV':'"production"'}});
if(!result.success)throw result.logs[0];
const content=async ext=>await result.outputs.find(f=>f.path.endsWith(ext)).text();
let js=await content('.js');
const font=Buffer.from(await Bun.file('node_modules/@excalidraw/excalidraw/dist/prod/fonts/Virgil/Virgil-Regular.woff2').arrayBuffer()).toString("base64");
js=js.replaceAll('./fonts/Virgil/Virgil-Regular.woff2','data:font/woff2;base64,'+font);
const css=(await content(".css")).replace(/([0-9.]+)[sld]?vh/g,(_,v)=>Math.round(v*4.94)+"px");
const data=JSON.stringify((await boardLink()).url).replaceAll('<','\\u003c');
const packed=Buffer.from(Bun.gzipSync(js,{level:9})).toString("base64");
const html=`<!doctype html><html><head><meta charset=utf-8><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
#mount{height:494px;position:relative;border-radius:var(--radius,14px);overflow:hidden;border:1px solid var(--border,#8886)}
#tools{display:flex;gap:6px;align-items:center;margin:0 0 10px;font:500 13px var(--font-sans,system-ui);color:var(--foreground,inherit)}
#tools span{margin-right:auto}#tools button{border:1px solid var(--border,#8887);color:inherit;border-radius:18px;padding:7px 14px;background:var(--secondary,transparent);cursor:pointer;font:inherit}#tools button:hover{background:var(--accent,#9992)}
#tools small{color:var(--muted-foreground,#898794);font:inherit}
</style></head><body><div id="tools"><span>Board <small id="state">· Starting…</small></span><button id="fit">Fit</button><button id="save">Export</button></div><div style="position:relative"><div id="mount" inert></div><div id="wait" style="position:absolute;z-index:99999;inset:0;background:var(--card,Canvas);color:var(--foreground,CanvasText);display:grid;place-content:center;text-align:center;border-radius:var(--radius);font:14px/1.6 var(--font-sans,system-ui)"><strong id="hint">Connecting to the board…</strong><a target="_blank" rel="noopener noreferrer" href="${JSON.parse(data)}" style="padding:10px 16px;color:var(--foreground,inherit)">Open in browser ↗</a></div></div><script type="application/json" id="scene">${data}</script><script>
(async()=>{const binary=Uint8Array.from(atob("${packed}"),c=>c.charCodeAt(0));const text=await new Response(new Blob([binary]).stream().pipeThrough(new DecompressionStream('gzip'))).text();const script=document.createElement('script');script.type="module";script.textContent=text;document.body.appendChild(script)})().catch(console.error);
</script></body></html>`;
await Bun.write("board.html",html);
await Bun.write('test.html',html.replace('<body>','<body><div id="verify"></div>'));
console.log(html.length);

s=open('demo-build.ts').read().replace('demo.tsx','atlas.tsx').replace('demo.html','atlas.html')
s=s.replace('</style></head>',"""#jump{border:1px solid var(--border,#aaa);border-radius:12px;padding:8px;font:500 14px var(--font-sans,system-ui);color:var(--foreground);background:var(--card);max-width:100%;width:100%;margin-bottom:8px}#wait .App-menu,#wait .layer-ui__wrapper{display:none!important}
</style></head>""").replace('<div style="position:relative"><div id="mount"', '<select id="jump" aria-label="Jump to diagram">'+''.join(f'<option value="{i}">{i+1:02}   {t}</option>' for i,t in enumerate(['Seven layers','Encapsulation','HTTPS sequence','Routing','Request timing','Image gallery','IPv4 and TCP bits','256-device network','Traffic heatmap','TCP recovery','Troubleshooting','Overhead']))+'<option value="-1">Whole board</option></select><div style="position:relative"><div id="mount"')
open('atlas-build.ts','w').write(s)
s=open('demo.tsx').read()
s=s[:s.index('function ready')] + """
let reader;
const jump=document.querySelector('#jump');
function camera(el){
 const n=Number(jump.value),w=el.clientWidth,h=el.clientHeight;
 const x=n<0?2220:1085+(n%3)*1340,y=n<0?1810:616+Math.floor(n/3)*920;
 const z=Math.max(.1,Math.min((w-24)/(n<0?4500:1270),(h-(fallback?30:125))/(n<0?3800:835)));
 return {zoom:{value:z},scrollX:w/(2*z)-x,scrollY:(h/2-(fallback?0:14))/z-y};
}
function go(){
 const api=fallback?reader:window.reviewEditor;
 if(api)api.updateScene({appState:camera(document.querySelector('#mount')),captureUpdate:'NEVER'});
}
jump.onchange=go;
""" + s[s.index('function ready'):]
s=s.replace('zoomToFit:fit','zoomToFit:go').replace('document.querySelector("#fit").onclick=fit;', 'document.querySelector("#fit").onclick=()=>{jump.value="-1";fit()};')
s=s.replace('const buttons=document.querySelectorAll("#tools button");','const buttons=[document.querySelector("#save")];').replace('buttons.forEach(b=>b.disabled=true);','buttons.forEach(b=>b.disabled=true);').replace('zoomToFit:go','zoomToFit:go')
s=s[:s.index('fallback.render')] + """
const files=Object.fromEntries(snapshot.filter(e=>e.customData?.agentFile).map(e=>[e.fileId,e.customData.agentFile]));
fallback.render(<Excalidraw initialData={{elements:snapshot,files,appState:camera(document.querySelector('#wait')),scrollToContent:false}} theme={theme} viewModeEnabled autoFocus={false} handleKeyboardGlobally={false} onInitialize={api=>{reader=api;requestAnimationFrame(()=>requestAnimationFrame(go))}}/>);
""" +s[s.index('createRoot(document.querySelector("#mount"))'):]
s=s.replace('jump.value="-1";fit()','jump.value="-1";go()')
open('atlas.tsx','w').write(s)

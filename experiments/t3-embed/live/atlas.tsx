import {sizeEmbed} from "./embed-size";
sizeEmbed(document.querySelector("#stage")!,document.querySelector("#compact")!);
import {containTouches,bindPan} from "./canvas-touch";
const mode=document.querySelector<HTMLButtonElement>('#mode')!;
containTouches(document.querySelector('#mount')!);
containTouches(document.querySelector('#wait')!);
import snapshot from "./snapshot.json";
import {connect} from "./connect";
import React from "react";
import {createRoot} from "react-dom/client";
import {Excalidraw,serializeAsJSON} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
const initial=JSON.parse(document.querySelector("#scene").textContent);

let fallback;
const theme=matchMedia('(prefers-color-scheme:dark)').matches?"dark":"light";

let reader;
const menu=document.querySelector('details')!;
document.addEventListener('pointerdown',e=>{if(!menu.contains(e.target as Node))menu.open=false},true);
menu.addEventListener('click',e=>{if(e.target instanceof HTMLButtonElement)menu.open=false});
document.addEventListener('keydown',e=>{if(e.key==='Escape')menu.open=false});
const jump=document.querySelector('#jump');
function camera(el){
 const n=Number(jump.value),w=el.clientWidth,h=el.clientHeight;
 const x=n<0?2220:1085+(n%3)*1340,y=n<0?1810:616+Math.floor(n/3)*920;
 const editing=!fallback && !el.classList.contains("pan");
 const z=Math.max(.1,Math.min((w-16)/(n<0?4500:1270),(h-(editing?156:88))/(n<0?3800:835)));
 const cy=n<0?h/2:Math.min(h/2+(editing?-14:21), (editing?76:68)+410*z);
 return {zoom:{value:z},scrollX:w/(2*z)-x,scrollY:cy/z-y};
}
function go(){
 const api=fallback?reader:window.reviewEditor;
 if(api)api.updateScene({appState:camera(document.querySelector('#mount')),captureUpdate:'NEVER'});
}
jump.onchange=go;
function ready(api){
  const fit=()=>api.setViewport({target:api.getSceneElements(),fit:"scale-down",animation:false,offsets:{ui:true,top:28,bottom:76,left:10,right:10}});
  const buttons=[document.querySelector("#save")];
  
  document.querySelector("#fit").onclick=()=>{jump.value="-1";go()};
  document.querySelector("#save").onclick=()=>{
    const editor=fallback?reader:api;if(!editor)return;const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([serializeAsJSON(editor.getSceneElements(),editor.getAppState(),editor.getFiles(),"local")],{type:"application/json"}));
    link.download="OSI-network-lab.excalidraw";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };


  const mount=document.querySelector('#mount'), state=document.querySelector('#state');
  window.reviewEditor=api;
  bindPan(api,mode);
  let previousView;
  connect(initial, api, () => previousView ? api.updateScene({appState:previousView,captureUpdate:"NEVER"}) : go(), s => {
      const live=s.state==='live';
      if(live){ buttons.forEach(b=>b.disabled=false); if(fallback){
        if(reader){const {scrollX,scrollY,zoom}=reader.getAppState();previousView={scrollX,scrollY,zoom}}
        fallback.unmount();fallback=null;} mount.inert=false; mode.hidden=false; document.querySelector('#wait')?.remove(); }
      const hint=document.querySelector('#hint');
      if(hint && s.state==='offline')hint.textContent='Waiting for a Tailscale connection';
      state.textContent=''+(s.pending?s.pending+' unsaved':live?'Live rev '+s.rev:s.state==='offline'?fallback?'Snapshot retrying':'Offline retrying':s.state);
      state.style.color=live&&!s.pending?'var(--success,green)':'';
      document.querySelector('#dot').style.background=live&&!s.pending?'var(--success,#36b68a)':'var(--warning,#df9f32)';
      window.lastStatus=s;
  });
}
fallback=createRoot(document.querySelector('#wait'));

const files=Object.fromEntries(snapshot.filter(e=>e.customData?.agentFile).map(e=>[e.fileId,e.customData.agentFile]));
fallback.render(<Excalidraw initialData={{elements:snapshot,files,appState:camera(document.querySelector('#wait')),scrollToContent:false}} theme={theme} viewModeEnabled autoFocus={false} handleKeyboardGlobally={false} onInitialize={api=>{reader=api;if(process.env.TEST_READER)window.testReader=api;requestAnimationFrame(()=>requestAnimationFrame(go))}}/>);
createRoot(document.querySelector("#mount")).render(<Excalidraw initialData={{elements:[],appState:{currentItemFontFamily:1},scrollToContent:false}} onInitialize={ready} theme={theme} autoFocus={false} handleKeyboardGlobally={false} UIOptions={{canvasActions:{loadScene:false,saveToActiveFile:false}}}/>);

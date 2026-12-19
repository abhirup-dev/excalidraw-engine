import {startSync} from "../../../client/sync.js";
import React from "react";
import {createRoot} from "react-dom/client";
import {Excalidraw,serializeAsJSON,restoreElements} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
const initial=JSON.parse(document.querySelector("#scene").textContent);

const theme=matchMedia('(prefers-color-scheme:dark)').matches?"dark":"light";
function ready(api){
  const fit=()=>api.setViewport({target:api.getSceneElements(),fit:"scale-down",animation:false,offsets:{ui:true,top:28,bottom:76,left:10,right:10}});
  document.querySelector("#fit").onclick=fit;
  document.querySelector("#save").onclick=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([serializeAsJSON(api.getSceneElements(),api.getAppState(),api.getFiles(),"local")],{type:"application/json"}));
    link.download="vps-copy.excalidraw";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };

  const link=new URL(initial),board=link.pathname.split('/').pop();
  const mount=document.querySelector('#mount'), state=document.querySelector('#state');
  window.reviewEditor=api;
  const journal=new Map();
  const until=Date.parse('2026-12-13T13:14:00Z');
  function expire(){
    window.agentBoardSync?.stop();
    state.textContent='· Session ended';
    const wait=document.querySelector('#wait');
    if(wait)wait.textContent='This temporary board has expired.';
    mount.inert=true;
  }
  if(Date.now()>=until)return expire();
  setTimeout(expire,until-Date.now());
  startSync({viewer:'mobile',board,allowedBoards:[board],badge:false,
    storage:{getItem:k=>journal.get(k)??null,setItem:(k,v)=>journal.set(k,v),removeItem:k=>journal.delete(k)},
    url:'wss://'+link.host+'/socket/'+board,
    authenticate(ws){ws.send(JSON.stringify({token:link.hash.slice(1)}))},
    getEditor:()=>({_api:api,getElementsIncludingDeleted:()=>api.getSceneElementsIncludingDeleted(),
      replaceAllElements:(elements,options)=>api.updateScene({elements:restoreElements(elements,null,{repairBindings:true}),...options}),
      zoomToFit:fit}),
    onControl(){},
    onStatus(s){
      const live=s.connected && s.phase==='synced';
      if(live){ mount.inert=false; document.querySelector('#wait')?.remove(); }
      const hint=document.querySelector('#hint');
      if(hint && s.phase==='reconnecting')hint.textContent='Waiting for a Tailscale connection';
      state.textContent='· '+(s.pending?s.pending+' unsaved':live?'Live · rev '+s.rev:s.phase==='reconnecting'?'Offline · retrying':s.phase);
      state.style.color=live&&!s.pending?'var(--success,green)':'';
      window.lastStatus=s;
    }
  });
}
createRoot(document.querySelector("#mount")).render(<Excalidraw initialData={{elements:[],appState:{currentItemFontFamily:1},scrollToContent:false}} onInitialize={ready} theme={theme} autoFocus={false} handleKeyboardGlobally={false} UIOptions={{canvasActions:{loadScene:false,saveToActiveFile:false}}}/>);

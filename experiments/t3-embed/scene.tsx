import React from "react";
import {createRoot} from "react-dom/client";
import {Excalidraw,serializeAsJSON} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
const initial=JSON.parse(document.querySelector("#scene").textContent);

const theme=matchMedia('(prefers-color-scheme:dark)').matches?"dark":"light";
function ready(api){
  const fit=()=>api.setViewport({target:api.getSceneElements(),fit:"scale-down",animation:false,offsets:{ui:true,top:28,bottom:76,left:10,right:10}});
  document.querySelector("#fit").onclick=fit;
  document.querySelector("#save").onclick=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([serializeAsJSON(api.getSceneElements(),api.getAppState(),api.getFiles(),"local")],{type:"application/json"}));
    link.download="phone-sync-copy.excalidraw";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  };
  requestAnimationFrame(()=>requestAnimationFrame(fit));
  if (document.querySelector("#verify")) {
    const before=api.getSceneElements().find(e=>e.id==="phone");
    const x=before.x+24;
    api.mutateElement(before,{x});
    const saved=JSON.parse(serializeAsJSON(api.getSceneElements(),api.getAppState(),api.getFiles(),"local"));
    console.log("Export round trip",saved.elements.length,saved.elements.find(e=>e.id==="phone").x===x,saved.elements.find(e=>e.id==="sync").endBinding?.elementId);
  }
}
createRoot(document.querySelector("#mount")).render(<Excalidraw initialData={{...initial,appState:{...initial.appState,currentItemFontFamily:1},scrollToContent:false}} onInitialize={ready} theme={theme} autoFocus={false} handleKeyboardGlobally={false} UIOptions={{canvasActions:{loadScene:false,saveToActiveFile:false}}}/>);

const s=await Bun.file('snapshot.json').json(),files={};
for(const e of s){
 delete e.paints;
 if(e.customData?.agentFile){files[e.fileId]=e.customData.agentFile;delete e.customData.agentFile}
}
const out={type:"excalidraw",version:2,source:"Agent Boards",elements:s,appState:{viewBackgroundColor:"#ffffff"},files};
console.log(s.length,Object.keys(files).length,JSON.stringify(s).length);
await Bun.write("OSI-network-lab.excalidraw",JSON.stringify(out));

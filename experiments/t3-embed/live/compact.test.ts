import {test,expect} from "bun:test";
const root=process.env.HOME+"/Codes/Personal/excalidraw-engine/src/sharing/";
const {gateway}=await import(root+"gateway.ts");
const {openStore}=await import(root+"store.ts");
test("compact transport on OSI scene",async()=>{
const store=openStore(':memory:'),board='lab',source=await Bun.file('snapshot.json').json();
const frame=JSON.stringify({kind:'board',board,msg:{type:'scene',rev:1,elements:source}});
const engine=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req,s){s.upgrade(req)},websocket:{message(ws){ws.send(frame)}}});
const gw=gateway(store,0,'ws://127.0.0.1:'+engine.port+'/');
try{
 const base='http://127.0.0.1:'+gw.port,token=store.grant(board,base).split('#')[1];
 const ws=new WebSocket(base.replace('http','ws')+'/socket/lab',{headers:{Origin:base}});
 const result=await new Promise((resolve,reject)=>{ws.onopen=()=>ws.send(JSON.stringify({token}));ws.onmessage=e=>{if(JSON.parse(e.data).msg?.type==='scene')resolve(e.data)};ws.onclose=()=>reject(Error("closed"))});
 ws.close();console.log(Buffer.byteLength(frame),Buffer.byteLength(result));
 const out=JSON.parse(result).msg.elements;
 expect(out.length).toBe(source.length);
 expect(out.filter(e=>e.customData?.agentFile).length).toBe(7);
 expect(out.some(e=>e.paints)).toBe(false);
}finally{await gw.stop(true);await engine.stop(true);store.close()}
},12000);

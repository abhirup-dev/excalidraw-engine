import {test,expect} from "bun:test";
import {chromium} from "playwright";
const executablePath=process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell";
for(const live of [false,true])test(live?'live':'snapshot',async()=>{
const b=await chromium.launch({executablePath});try{
const page=await b.newPage({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
page.on('pageerror',e=>console.log(e.message.slice(0,100)));
await page.routeWebSocket(/.*/,async ws=>{
 const elements=await Bun.file('snapshot.json').json();
 ws.onMessage(d=>{if(live&&JSON.parse(d).token)ws.send(JSON.stringify({kind:'board',board:'t3-lab-gp3tf96j',msg:{type:'scene',rev:61,elements}}))})
});
await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0;height:3000px"><div style="height:650px"></div><iframe style="border:0" sandbox="allow-scripts allow-forms allow-popups allow-downloads" width="390" height="612"></iframe></body>');
await page.evaluate(html=>{scrollTo(0,600);document.querySelector('iframe').srcdoc=html},(await Bun.file(process.env.BASE?'original.html':'atlas.html').text()).replace('reader=api;', 'window.testReader=reader=api;'));
const f=page.frames()[1];
await f.waitForFunction(live=>live?window.lastStatus?.phase==='synced':document.querySelector('#wait canvas.interactive'),live,{timeout:5500});
await page.waitForTimeout(600);
const c=await page.context().newCDPSession(page);
const read=async()=>({...await f.evaluate(live=>{const a=(live?window.reviewEditor:window.testReader)?.getAppState();const el=document.elementFromPoint(185,360);return {x:a?.scrollX,y:a?.scrollY,z:a?.zoom.value,tool:a?.activeTool.type,touch:getComputedStyle(el).touchAction,el:el.className,ops:window.lastStatus?.sentOps}},live),outer:await page.evaluate(()=>scrollY)});
async function stroke(kind:string){
 for(let i=0;i<=14;i++){
 let touchPoints=kind==='pinch'?[{x:145-5*i,y:455,id:1},{x:225+5*i,y:455,id:2}]:[{x:185,y:(kind==='outer'?835:495)-i*(kind==="outer"?6:9),id:1}];
 await c.send('Input.dispatchTouchEvent',{type:i?'touchMove':'touchStart',touchPoints});
 await page.waitForTimeout(14)}
 await c.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(350)
}
if(live){
 await f.locator('#mode').tap(); await page.waitForTimeout(300);
 expect((await read()).tool).toBe('selection');
 await page.screenshot({path:'edit-floating.png'});
 await f.locator('#mode').tap(); await page.waitForTimeout(300);
 expect((await read()).tool).toBe('hand');
 await page.screenshot({path:'pan-floating.png'});
}
const before=await read();await stroke('swipe');const pan=await read();await stroke('pinch');const pinch=await read();await stroke('outer');const outer=await read();console.log({before,pan,pinch,outer:outer.outer});
expect(pan.outer).toBe(before.outer);expect(Math.abs(pan.y-before.y)*pan.z).toBeGreaterThan(60);expect(pinch.z).toBeGreaterThan(pan.z*1.3);expect(pinch.outer).toBe(before.outer);expect(outer.outer).toBeGreaterThan(630);expect(pinch.ops).toBe(0)
}finally{await b.close()}
},20000)

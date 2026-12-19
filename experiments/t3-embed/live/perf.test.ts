import {test,expect} from "bun:test";
import {chromium} from "playwright";
test('private VPS editor',async()=>{
const browser=await chromium.launch({executablePath:process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"});
try{
const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
await page.context().grantPermissions(["local-network-access"],{origin:"https://localhost"});
await page.addInitScript(()=>{
 window.androidBridge={};
 window.Capacitor={PluginHeaders:[{name:"App",methods:[{name:"addListener"},{name:"getLaunchUrl",rtype:"promise"}]}],nativeCallback:()=>1,nativePromise:async()=>({})};
});
await page.route('https://localhost/**',route=>{
 const path=new URL(route.request().url()).pathname;
 return route.fulfill({path:process.env.HOME+'/Codes/Personal/excalidraw-engine/mobile/dist'+(path==='/'?'/index.html':path)});
});
page.on('pageerror',e=>console.log(e.message.slice(0,95)));
page.on("websocket",w=>{console.log(w.url());w.on("socketerror",console.log)});page.on("console",m=>{if(m.type()==="error")console.log(m.text().slice(0,230))});
await page.goto('https://localhost/');
await page.getByLabel('Board link').fill((await Bun.file('invite').text()).trim());

const t=performance.now();
await page.getByText('Open board').click();
await page.waitForFunction(()=>window.agentBoardSync?.status.phase==='synced' && window.reviewEditor?.getSceneElements().length>2000,null,{timeout:90000});
console.log('time to sync',Math.round(performance.now()-t));
await page.evaluate(async()=>{
 await Promise.all(Object.values(window.reviewEditor.getFiles()).map(async f=>{const im=new Image();im.src=f.dataURL;await im.decode()}));
 await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
});
console.log('two frames and decode',Math.round(performance.now()-t),await page.evaluate(()=>[window.agentBoardSync.status.rev,window.reviewEditor.getSceneElements().length,Object.keys(window.reviewEditor.getFiles()).length]));
await page.waitForTimeout(1500);
console.log('status',await page.evaluate(()=>window.agentBoardSync.status));
await page.screenshot({path:'phone-osi.png'});
const patch=performance.now();
const proc=Bun.spawn(['bash','push.sh','finish.json'],{stdout:'pipe'});
expect(await proc.exited).toBe(0);
console.log('ssh return',Math.round(performance.now()-patch));
await page.waitForFunction(()=>window.reviewEditor.getSceneElements().some(e=>e.id==='osi-finish'),null,{timeout:30000});
console.log('edit confirmed',Math.round(performance.now()-patch),await page.evaluate(()=>window.agentBoardSync.status));
}finally{await browser.close()}
},135000)

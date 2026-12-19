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
await page.getByText('Open board').click();
await page.waitForTimeout(1700);console.log(await page.evaluate(()=>[document.querySelector("#status")?.textContent,window.agentBoardSync?.status,document.body.innerText.slice(0,90)]));
await page.waitForFunction(()=>document.querySelector('#status')?.textContent==="Live",null,{timeout:6500});
console.log(await page.evaluate(()=>[window.agentBoardSync.status.rev,window.reviewEditor.getSceneElements().length]));
expect(await page.evaluate(()=>window.reviewEditor.getSceneElements().length)).toBeGreaterThan(0);
}finally{await browser.close()}
},15000)

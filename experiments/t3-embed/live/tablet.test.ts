import {test,expect} from "bun:test";
import {chromium} from "playwright";
test('private VPS editor',async()=>{
const browser=await chromium.launch({executablePath:process.env.HOME+"/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell"});
try{
const page=await browser.newPage({viewport:{width:820,height:1180,colorScheme:'dark'},isMobile:true,hasTouch:true});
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
const items=await Bun.file("snapshot.json").json();
let sent=0;
await page.routeWebSocket(/.*/,ws=>ws.onMessage(d=>{
 if(JSON.parse(d).token)ws.send(JSON.stringify({kind:"board",board:"demo",msg:{type:"scene",rev:1,elements:items}}));
 else sent++;
}));
await page.goto('https://localhost/');
await page.getByLabel('Board link').fill("https://example.org/boards/demo#"+"a".repeat(43));
await page.getByText('Open board').click();
const toc=page.getByLabel('Table of contents');
await toc.waitFor({timeout:5000});
console.log(await toc.locator('option').allTextContents());
expect(await toc.locator('option').count()).toBe(13);
await toc.selectOption({index:8});await page.waitForTimeout(650);
await page.screenshot({path:'tablet-toc.png'});
console.log(await page.evaluate(()=>{let {scrollX,scrollY,zoom,width,height}=window.reviewEditor.getAppState();return {scrollX,scrollY,zoom,width,height}}));
await toc.selectOption({index:9});await page.waitForTimeout(450);
expect(await toc.inputValue()).toBe("osi-8-0");
await page.getByRole("button",{name:'Back',exact:true}).click();await page.waitForTimeout(450);
expect(await toc.inputValue()).toBe("osi-7-0");
expect(sent).toBe(0);
}finally{await browser.close()}
},15000)
